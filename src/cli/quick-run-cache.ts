// Cache path validation, lookup, and retention pruning for zero-config quick-runs, shared by
// `quick` and `observe --latest-quick`. Writes stay under `$XDG_CACHE_HOME/humanish/quick-runs`
// (or `~/.cache/humanish/quick-runs`), honoring `HUMANISH_QUICK_RUN_DIR`, keep the newest 20
// finalized runs (never pruning active sessions or unowned folders), and refuse symlinked roots
// or project/repo-internal overrides so quick-runs write zero repo files.

import { lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { isPathInside, resolveExistingRunDirectory, resolvePhysicalCwd } from "../run/paths.js";
import { isNodeError } from "../run/type-guards.js";

/** Naming contract for minted quick-run IDs and their cache subdirectories. */
const QUICK_RUN_ID_PATTERN = /^quick-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-[0-9a-f]{6}$/;

/** Maximum number of quick-run bundles retained in the user cache before pruning older runs. */
export const DEFAULT_MAX_RETAINED_QUICK_RUNS = 20;

const TERMINAL_RUN_STATES = new Set(["completed", "failed", "interrupted", "cancelled"]);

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

function sourceVariableLabel(source: QuickRunsRootInfo["source"]): string {
  if (source === "xdg") return "XDG_CACHE_HOME";
  return "HUMANISH_QUICK_RUN_DIR";
}

/**
 * Enforce that the quick-runs cache root cannot write into a project or git repository.
 * When `cwd` is the home directory or an ancestor of it (for example `~` or `/`) and not inside a
 * git repository, allow the default or XDG cache root under home. Explicit overrides or any root
 * inside a repository or project directory are refused.
 */
async function assertQuickRunsRootOutsideProject(
  info: QuickRunsRootInfo,
  cwd: string,
  home: string,
): Promise<void> {
  const logicalCwd = path.resolve(cwd);
  const logicalHome = path.resolve(home);
  const [physicalCwd, physicalHome, physicalRoot] = await Promise.all([
    resolvePhysicalCwd(logicalCwd),
    resolvePhysicalCwd(logicalHome),
    resolvePhysicalTargetPath(info.root),
  ]);
  const [logicalRepoRoot, physicalRepoRoot] = await Promise.all([
    findContainingRepoRoot(logicalCwd),
    findContainingRepoRoot(physicalCwd),
  ]);
  const varName = sourceVariableLabel(info.source);

  if (
    (logicalRepoRoot !== null && isPathInside(logicalRepoRoot, info.root)) ||
    (physicalRepoRoot !== null && isPathInside(physicalRepoRoot, physicalRoot))
  ) {
    throw new Error(
      `Quick-run cache directory "${info.root}" is inside the repository. Set ${varName} outside the repository (or unset it) so quick-runs write zero repo files.`,
    );
  }

  const cwdIsHomeOrAncestor =
    isPathInside(logicalCwd, logicalHome) || isPathInside(physicalCwd, physicalHome);
  const allowHomeCacheFromHome = info.source !== "override" && cwdIsHomeOrAncestor;
  if (
    !allowHomeCacheFromHome &&
    (isPathInside(logicalCwd, info.root) || isPathInside(physicalCwd, physicalRoot))
  ) {
    throw new Error(
      `Quick-run cache directory "${info.root}" is inside the current working directory. Set ${varName} outside the project (or unset it) so quick-runs write zero repo files.`,
    );
  }
}

/** True when `runDir` has an active status record or an active analysis lock. */
async function isQuickRunActive(runDir: string): Promise<boolean> {
  const lockStat = await lstat(path.join(runDir, ".analysis-lock")).catch(() => null);
  if (lockStat !== null) return true;

  const statusPath = path.join(runDir, "status.json");
  const statusStat = await lstat(statusPath).catch(() => null);
  if (statusStat === null) return false;
  if (statusStat.isSymbolicLink() || !statusStat.isFile()) return true;
  try {
    const parsed = JSON.parse(await readFile(statusPath, "utf8")) as { state?: unknown };
    return typeof parsed.state !== "string" || !TERMINAL_RUN_STATES.has(parsed.state);
  } catch {
    return true;
  }
}

/**
 * Inspect a single quick-run cache entry and return its validated `run.json` timestamp and runDir
 * when it is a well-formed non-symlink quick-run bundle owned by humanish.
 */
async function inspectValidatedQuickRun(
  root: string,
  name: string,
): Promise<{
  readonly cacheDir: string;
  readonly runDir: string;
  readonly runId: string;
  readonly mtimeMs: number;
} | null> {
  if (!QUICK_RUN_ID_PATTERN.test(name)) return null;
  const candidateDir = path.join(root, name);
  const dirStat = await lstat(candidateDir).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;

  // Validate the full `.humanish/runs/<name>` chain with no intervening directory symlinks.
  const runDir = await resolveExistingRunDirectory(candidateDir, name).catch(() => null);
  if (runDir === null) return null;
  const bundlePath = path.join(runDir, "run.json");
  const bundleStat = await lstat(bundlePath).catch(() => null);
  if (!bundleStat || bundleStat.isSymbolicLink() || !bundleStat.isFile() || bundleStat.nlink > 1) {
    return null;
  }
  return { cacheDir: candidateDir, runDir, runId: name, mtimeMs: bundleStat.mtimeMs };
}

/**
 * Prune finalized older quick-run bundles beyond `maxRetained` (accounting for `currentRunId`),
 * never touching active sessions, analysis-locked bundles, symlinks, or unowned directories.
 * Returns warnings for any bundle that could not be removed.
 */
async function pruneOldQuickRuns(
  root: string,
  currentRunId: string,
  maxRetained = DEFAULT_MAX_RETAINED_QUICK_RUNS,
): Promise<string[]> {
  const entries = await readdir(root).catch(() => [] as string[]);
  const finalized: Array<{
    readonly cacheDir: string;
    readonly runId: string;
    readonly mtimeMs: number;
  }> = [];

  for (const name of entries) {
    if (name === currentRunId) continue;
    const inspected = await inspectValidatedQuickRun(root, name);
    if (inspected === null) continue;
    if (await isQuickRunActive(inspected.runDir)) continue;
    finalized.push({
      cacheDir: inspected.cacheDir,
      runId: inspected.runId,
      mtimeMs: inspected.mtimeMs,
    });
  }

  const maxOlderToKeep = Math.max(0, maxRetained - 1);
  if (finalized.length <= maxOlderToKeep) return [];
  finalized.sort((a, b) => b.mtimeMs - a.mtimeMs || (b.runId > a.runId ? 1 : -1));

  const warnings: string[] = [];
  for (const old of finalized.slice(maxOlderToKeep)) {
    try {
      await rm(old.cacheDir, { recursive: true, force: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warnings.push(
        `Could not prune old quick-run bundle ${old.runId} beyond the ${maxRetained}-run cache limit: ${detail}`,
      );
    }
  }
  return warnings;
}

/**
 * Create and validate the cache root and `<root>/<runId>` directory for a new quick-run.
 * Refuses symlinked roots, non-directory paths, and project/repo-internal destinations, then
 * prunes finalized bundles beyond the retention limit and reports any cleanup failures.
 */
export async function prepareQuickRunCacheDir(
  runId: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
  maxRetained = DEFAULT_MAX_RETAINED_QUICK_RUNS,
): Promise<{ readonly root: string; readonly cacheDir: string; readonly warnings: string[] }> {
  if (!QUICK_RUN_ID_PATTERN.test(runId)) {
    throw new Error(`Invalid quick-run id "${runId}".`);
  }
  const info = resolveQuickRunsRootInfo(env, home);
  await assertQuickRunsRootOutsideProject(info, cwd, home);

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
  const warnings = await pruneOldQuickRuns(info.root, runId, maxRetained);
  return { root: info.root, cacheDir, warnings };
}

/** Locate the most recent quick-run bundle stored under the validated quick-runs cache root. */
export async function findLatestQuickRun(
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd = process.cwd(),
  home = homedir(),
): Promise<LatestQuickRun | null> {
  const info = resolveQuickRunsRootInfo(env, home);
  await assertQuickRunsRootOutsideProject(info, cwd, home);

  const rootStat = await lstat(info.root).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;

  const entries = await readdir(info.root).catch(() => [] as string[]);
  let best: { cacheDir: string; runId: string; mtimeMs: number } | null = null;

  for (const name of entries) {
    const inspected = await inspectValidatedQuickRun(info.root, name);
    if (inspected === null) continue;
    if (
      best === null ||
      inspected.mtimeMs > best.mtimeMs ||
      (inspected.mtimeMs === best.mtimeMs && inspected.runId > best.runId)
    ) {
      best = { cacheDir: inspected.cacheDir, runId: inspected.runId, mtimeMs: inspected.mtimeMs };
    }
  }

  return best === null ? null : { cacheDir: best.cacheDir, runId: best.runId };
}
