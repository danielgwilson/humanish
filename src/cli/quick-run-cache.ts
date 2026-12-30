// Cache path validation and lookup for zero-config quick-runs, shared by `quick` and
// `observe --latest-quick`. Writes stay under `$XDG_CACHE_HOME/humanish/quick-runs` (or
// `~/.cache/humanish/quick-runs`), honoring `HUMANISH_QUICK_RUN_DIR`, and refuse symlinked
// roots or destinations inside the current working project so quick-runs never touch cwd.

import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { isPathInside, resolveExistingRunDirectory, resolvePhysicalCwd } from "../run/paths.js";
import { isNodeError } from "../run/type-guards.js";

/** Naming contract for minted quick-run IDs and their cache subdirectories. */
const QUICK_RUN_ID_PATTERN = /^quick-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-[0-9a-f]{6}$/;

/** Cache root for ephemeral quick-runs (`HUMANISH_QUICK_RUN_DIR`, `$XDG_CACHE_HOME/humanish/quick-runs`, or `~/.cache/...`). */
export function quickRunsCacheRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
): string {
  const override = env.HUMANISH_QUICK_RUN_DIR?.trim();
  if (override !== undefined && override !== "") {
    return path.resolve(override);
  }
  const declared = env.XDG_CACHE_HOME?.trim();
  const base =
    declared !== undefined && declared !== "" && path.isAbsolute(declared)
      ? declared
      : path.join(home, ".cache");
  return path.join(base, "humanish", "quick-runs");
}

export interface LatestQuickRun {
  readonly cacheDir: string;
  readonly runId: string;
}

/** Resolve the physical destination of `targetPath` by resolving its nearest existing ancestor. */
async function resolvePhysicalTargetPath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  const missing: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const physical = await realpath(cursor);
      return missing.length === 0 ? physical : path.join(physical, ...missing.reverse());
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") {
        throw error;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Create and validate the cache root and `<root>/<runId>` directory for a new quick-run.
 * Refuses symlinked roots, non-directory paths, and destinations inside `cwd` so the
 * zero-repo-writes boundary holds even when `HUMANISH_QUICK_RUN_DIR` is overridden.
 */
export async function prepareQuickRunCacheDir(
  runId: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
): Promise<{ readonly root: string; readonly cacheDir: string }> {
  if (!QUICK_RUN_ID_PATTERN.test(runId)) {
    throw new Error(`Invalid quick-run id "${runId}".`);
  }
  const root = quickRunsCacheRoot(env, home);
  const [physicalCwd, physicalRoot] = await Promise.all([
    resolvePhysicalCwd(cwd),
    resolvePhysicalTargetPath(root),
  ]);
  if (isPathInside(path.resolve(cwd), root) || isPathInside(physicalCwd, physicalRoot)) {
    throw new Error(
      `Quick-run cache directory "${root}" is inside the current working directory. Set HUMANISH_QUICK_RUN_DIR outside the project (or unset it) so quick-runs write zero repo files.`,
    );
  }

  let rootStat;
  try {
    rootStat = await lstat(root);
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") {
      throw error;
    }
    await mkdir(root, { recursive: true });
    rootStat = await lstat(root);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(
      `Quick-run cache root "${root}" must be a non-symlink directory, not a symlink or file.`,
    );
  }

  const cacheDir = path.join(root, runId);
  await mkdir(cacheDir);
  const dirStat = await lstat(cacheDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Quick-run cache entry "${cacheDir}" must be a non-symlink directory.`);
  }
  return { root, cacheDir };
}

/** Locate the most recent quick-run bundle stored under the validated quick-runs cache root. */
export async function findLatestQuickRun(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
): Promise<LatestQuickRun | null> {
  const root = quickRunsCacheRoot(env, home);
  const rootStat = await lstat(root).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;

  const entries = await readdir(root).catch(() => [] as string[]);
  let best: { cacheDir: string; runId: string; mtimeMs: number } | null = null;

  for (const name of entries) {
    if (!QUICK_RUN_ID_PATTERN.test(name)) continue;
    const candidateDir = path.join(root, name);
    const dirStat = await lstat(candidateDir).catch(() => null);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;

    // Validate the full `.humanish/runs/<name>` chain with no intervening directory symlinks.
    const runDir = await resolveExistingRunDirectory(candidateDir, name).catch(() => null);
    if (runDir === null) continue;
    const bundlePath = path.join(runDir, "run.json");
    const bundleStat = await lstat(bundlePath).catch(() => null);
    if (
      !bundleStat ||
      bundleStat.isSymbolicLink() ||
      !bundleStat.isFile() ||
      bundleStat.nlink > 1
    ) {
      continue;
    }

    if (
      best === null ||
      bundleStat.mtimeMs > best.mtimeMs ||
      (bundleStat.mtimeMs === best.mtimeMs && name > best.runId)
    ) {
      best = { cacheDir: candidateDir, runId: name, mtimeMs: bundleStat.mtimeMs };
    }
  }

  return best === null ? null : { cacheDir: best.cacheDir, runId: best.runId };
}
