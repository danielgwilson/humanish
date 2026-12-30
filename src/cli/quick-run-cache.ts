// Cache path validation, lookup, and retention pruning for zero-config quick-runs, shared by
// `quick` and `observe --latest-quick`. Writes stay under `$XDG_CACHE_HOME/humanish/quick-runs`
// (or `~/.cache/humanish/quick-runs`), honoring `HUMANISH_QUICK_RUN_DIR`, keep the newest 20
// runs, and refuse symlinked roots or project/repo-internal overrides so quick-runs write zero
// repo files.

import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { isPathInside, resolveExistingRunDirectory, resolvePhysicalCwd } from "../run/paths.js";
import { isNodeError } from "../run/type-guards.js";

/** Naming contract for minted quick-run IDs and their cache subdirectories. */
const QUICK_RUN_ID_PATTERN = /^quick-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-[0-9a-f]{6}$/;

/** Maximum number of quick-run bundles retained in the user cache before pruning older runs. */
export const DEFAULT_MAX_RETAINED_QUICK_RUNS = 20;

interface QuickRunsRootInfo {
  readonly root: string;
  readonly source: "override" | "xdg" | "default";
}

function resolveQuickRunsRootInfo(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
): QuickRunsRootInfo {
  const override = env.HUMANISH_QUICK_RUN_DIR?.trim();
  if (override !== undefined && override !== "") {
    return { root: path.resolve(override), source: "override" };
  }
  const declared = env.XDG_CACHE_HOME?.trim();
  if (declared !== undefined && declared !== "" && path.isAbsolute(declared)) {
    return { root: path.join(declared, "humanish", "quick-runs"), source: "xdg" };
  }
  return { root: path.join(home, ".cache", "humanish", "quick-runs"), source: "default" };
}

/** Cache root for ephemeral quick-runs (`HUMANISH_QUICK_RUN_DIR`, `$XDG_CACHE_HOME/humanish/quick-runs`, or `~/.cache/...`). */
export function quickRunsCacheRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
): string {
  return resolveQuickRunsRootInfo(env, home).root;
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

/** Walk upward from `startDir` to locate the enclosing git repository root, if any. */
async function findContainingRepoRoot(startDir: string): Promise<string | null> {
  let cursor = path.resolve(startDir);
  while (true) {
    const gitEntry = path.join(cursor, ".git");
    const stat = await lstat(gitEntry).catch(() => null);
    if (stat !== null && (stat.isDirectory() || stat.isFile())) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

/**
 * Enforce that the quick-runs cache root cannot write into a project or git repository.
 * When the root is the default home-derived `~/.cache/humanish/quick-runs` and `cwd` is not
 * inside a git repository (for example running from `~` or `/`), allow it so home-directory
 * invocations work cleanly. Any override (`HUMANISH_QUICK_RUN_DIR` or `XDG_CACHE_HOME`) inside
 * `cwd` or inside the containing git repository is refused.
 */
async function assertQuickRunsRootOutsideProject(
  info: QuickRunsRootInfo,
  cwd: string,
): Promise<void> {
  const logicalCwd = path.resolve(cwd);
  const [physicalCwd, physicalRoot] = await Promise.all([
    resolvePhysicalCwd(logicalCwd),
    resolvePhysicalTargetPath(info.root),
  ]);
  const [logicalRepoRoot, physicalRepoRoot] = await Promise.all([
    findContainingRepoRoot(logicalCwd),
    findContainingRepoRoot(physicalCwd),
  ]);

  if (
    (logicalRepoRoot !== null && isPathInside(logicalRepoRoot, info.root)) ||
    (physicalRepoRoot !== null && isPathInside(physicalRepoRoot, physicalRoot))
  ) {
    throw new Error(
      `Quick-run cache directory "${info.root}" is inside the repository. Set HUMANISH_QUICK_RUN_DIR outside the repository (or unset it) so quick-runs write zero repo files.`,
    );
  }

  if (
    info.source !== "default" &&
    (isPathInside(logicalCwd, info.root) || isPathInside(physicalCwd, physicalRoot))
  ) {
    throw new Error(
      `Quick-run cache directory "${info.root}" is inside the current working directory. Set HUMANISH_QUICK_RUN_DIR outside the project (or unset it) so quick-runs write zero repo files.`,
    );
  }
}

/** Prune older quick-run bundles beyond `maxRetained`, ignoring symlinks and non-quick entries. */
async function pruneOldQuickRuns(
  root: string,
  maxRetained = DEFAULT_MAX_RETAINED_QUICK_RUNS,
): Promise<void> {
  const entries = await readdir(root).catch(() => [] as string[]);
  const candidates: Array<{
    readonly dir: string;
    readonly name: string;
    readonly mtimeMs: number;
  }> = [];
  for (const name of entries) {
    if (!QUICK_RUN_ID_PATTERN.test(name)) continue;
    const dir = path.join(root, name);
    const stat = await lstat(dir).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    candidates.push({ dir, name, mtimeMs: stat.mtimeMs });
  }
  if (candidates.length <= maxRetained) return;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || (b.name > a.name ? 1 : -1));
  for (const old of candidates.slice(maxRetained)) {
    await rm(old.dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Create and validate the cache root and `<root>/<runId>` directory for a new quick-run.
 * Refuses symlinked roots, non-directory paths, and project/repo-internal destinations, then
 * prunes bundles beyond the retention limit.
 */
export async function prepareQuickRunCacheDir(
  runId: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
  maxRetained = DEFAULT_MAX_RETAINED_QUICK_RUNS,
): Promise<{ readonly root: string; readonly cacheDir: string }> {
  if (!QUICK_RUN_ID_PATTERN.test(runId)) {
    throw new Error(`Invalid quick-run id "${runId}".`);
  }
  const info = resolveQuickRunsRootInfo(env, home);
  await assertQuickRunsRootOutsideProject(info, cwd);

  let rootStat;
  try {
    rootStat = await lstat(info.root);
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") {
      throw error;
    }
    await mkdir(info.root, { recursive: true });
    rootStat = await lstat(info.root);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(
      `Quick-run cache root "${info.root}" must be a non-symlink directory, not a symlink or file.`,
    );
  }

  const cacheDir = path.join(info.root, runId);
  await mkdir(cacheDir);
  const dirStat = await lstat(cacheDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Quick-run cache entry "${cacheDir}" must be a non-symlink directory.`);
  }
  await pruneOldQuickRuns(info.root, maxRetained);
  return { root: info.root, cacheDir };
}

/** Locate the most recent quick-run bundle stored under the validated quick-runs cache root. */
export async function findLatestQuickRun(
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd = process.cwd(),
  home = homedir(),
): Promise<LatestQuickRun | null> {
  const info = resolveQuickRunsRootInfo(env, home);
  await assertQuickRunsRootOutsideProject(info, cwd);

  const rootStat = await lstat(info.root).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;

  const entries = await readdir(info.root).catch(() => [] as string[]);
  let best: { cacheDir: string; runId: string; mtimeMs: number } | null = null;

  for (const name of entries) {
    if (!QUICK_RUN_ID_PATTERN.test(name)) continue;
    const candidateDir = path.join(info.root, name);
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
