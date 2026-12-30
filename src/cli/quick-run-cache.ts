// Cache path validation, lookup, and retention pruning for zero-config quick-runs, shared by
// `quick` and `observe --latest-quick`. Writes stay under `$XDG_CACHE_HOME/humanish/quick-runs`
// (or `~/.cache/humanish/quick-runs`), honoring `HUMANISH_QUICK_RUN_DIR`, keep the newest 20
// finalized runs (never pruning active sessions, locked analyses, or unowned folders), and refuse
// symlinked roots or repository/project-internal destinations so quick-runs write zero repo files.

import { lstat, mkdir, readdir, readFile, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { withAnalysisLock } from "../analysis/analysis-lock.js";
import { RUN_BUNDLE_SCHEMA } from "../run/bundle.js";
import {
  bindExistingRunArtifactPaths,
  isPathInside,
  resolveExistingRunDirectory,
  resolvePhysicalCwd,
  validatePreparedRunRootIdentity,
} from "../run/paths.js";
import { runIsLive } from "../run/prune.js";
import { RUN_STATUS_FILE } from "../run/status.js";
import { isNodeError, isRecord } from "../run/type-guards.js";
import { missingFfmpegAudioHint } from "../substrates/local-cdp/media.js";

/** Naming contract for minted quick-run IDs and their cache subdirectories. */
const QUICK_RUN_ID_PATTERN = /^quick-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-[0-9a-f]{6}$/;

/** Maximum number of quick-run bundles retained in the user cache before pruning older runs. */
export const DEFAULT_MAX_RETAINED_QUICK_RUNS = 20;

const MAX_QUICK_RUN_JSON_BYTES = 16 * 1024 * 1024;
const MAX_QUICK_STATUS_BYTES = 64 * 1024;
/** Grace window before an incomplete quick-run directory without `run.json` may be reclaimed. */
const ORPHAN_QUICK_DIR_GRACE_MS = 5 * 60_000;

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
    if (stat !== null && (stat.isDirectory() || stat.isFile() || stat.isSymbolicLink())) {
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
 * Enforce that the quick-runs cache root cannot write into a project or any git repository
 * (checking both the invocation cwd and the cache destination's own enclosing ancestors).
 * When `cwd` is the home directory or an ancestor of it (`~` or `/`) and the destination is not
 * inside a git repository, allow the default or XDG cache root under home.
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
  const [logicalRepoRoot, physicalRepoRoot, destLogicalRepo, destPhysicalRepo] = await Promise.all([
    findContainingRepoRoot(logicalCwd),
    findContainingRepoRoot(physicalCwd),
    findContainingRepoRoot(info.root),
    findContainingRepoRoot(physicalRoot),
  ]);
  const varName = sourceVariableLabel(info.source);

  if (
    destLogicalRepo !== null ||
    destPhysicalRepo !== null ||
    (logicalRepoRoot !== null && isPathInside(logicalRepoRoot, info.root)) ||
    (physicalRepoRoot !== null && isPathInside(physicalRepoRoot, physicalRoot))
  ) {
    throw new Error(
      `Quick-run cache directory "${info.root}" is inside a git repository. Set ${varName} outside any repository (or unset it) so quick-runs write zero repo files.`,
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

/** True when `status.json` is unreadable, non-regular, or marks the run live under `runIsLive`. */
async function isRunStatusLiveOrUnresolved(runDir: string, nowMs: number): Promise<boolean> {
  const statusPath = path.join(runDir, RUN_STATUS_FILE);
  let stat;
  try {
    stat = await lstat(statusPath);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return false;
    return true;
  }
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.nlink > 1 ||
    stat.size > MAX_QUICK_STATUS_BYTES
  ) {
    return true;
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(statusPath, "utf8"));
    return !isRecord(parsed) || runIsLive(parsed, nowMs);
  } catch {
    return true;
  }
}

/**
 * Inspect a single quick-run cache entry and confirm it holds a regular, non-symlink humanish
 * `run.json` matching `RUN_BUNDLE_SCHEMA` and `runId === name`. Unconfirmed or malformed folders
 * return null so neither lookup nor pruning mistakes them for owned quick-run bundles.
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
  if (
    !bundleStat ||
    bundleStat.isSymbolicLink() ||
    !bundleStat.isFile() ||
    bundleStat.nlink > 1 ||
    bundleStat.size > MAX_QUICK_RUN_JSON_BYTES
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(bundlePath, "utf8"));
    if (!isRecord(parsed) || parsed.schema !== RUN_BUNDLE_SCHEMA || parsed.runId !== name) {
      return null;
    }
  } catch {
    return null;
  }
  return { cacheDir: candidateDir, runDir, runId: name, mtimeMs: bundleStat.mtimeMs };
}

/** Classify `dirPath` without following symlinks: real directory, missing, or unsafe/symlink. */
async function checkNonSymlinkDir(dirPath: string): Promise<"dir" | "missing" | "unsafe"> {
  try {
    const info = await lstat(dirPath);
    return !info.isSymbolicLink() && info.isDirectory() ? "dir" : "unsafe";
  } catch (error) {
    return isNodeError(error) && error.code === "ENOENT" ? "missing" : "unsafe";
  }
}

/**
 * Remove the empty `.humanish/runs`, `.humanish`, and `<cacheDir>` wrapper directories around a
 * removed or never-started quick-run. Validates every directory in the chain as a non-symlink
 * before reading or unlinking `latest.json` (only when it is the sole entry matching `runId`),
 * and uses non-recursive `rmdir` so sibling runs or unrelated files are never deleted.
 */
export async function cleanupEmptyQuickRunWrapper(cacheDir: string, runId: string): Promise<void> {
  if ((await checkNonSymlinkDir(cacheDir)) !== "dir") return;
  const humanishDir = path.join(cacheDir, ".humanish");
  const humanishState = await checkNonSymlinkDir(humanishDir);
  if (humanishState === "unsafe") return;
  if (humanishState === "missing") {
    await rmdir(cacheDir).catch(() => undefined);
    return;
  }

  const runsDir = path.join(humanishDir, "runs");
  const runsState = await checkNonSymlinkDir(runsDir);
  if (runsState === "unsafe") return;
  if (runsState === "dir") {
    const runEntries = await readdir(runsDir).catch(() => null);
    if (runEntries !== null && runEntries.length === 1 && runEntries[0] === "latest.json") {
      const latestPath = path.join(runsDir, "latest.json");
      const latestStat = await lstat(latestPath).catch(() => null);
      if (
        latestStat !== null &&
        !latestStat.isSymbolicLink() &&
        latestStat.isFile() &&
        latestStat.nlink === 1 &&
        latestStat.size <= MAX_QUICK_STATUS_BYTES
      ) {
        try {
          const parsed: unknown = JSON.parse(await readFile(latestPath, "utf8"));
          if (isRecord(parsed) && parsed.runId === runId) {
            await unlink(latestPath).catch(() => undefined);
          }
        } catch {
          // Leave unreadable latest.json alone.
        }
      }
    }
    await rmdir(runsDir).catch(() => undefined);
  }
  await rmdir(humanishDir).catch(() => undefined);
  await rmdir(cacheDir).catch(() => undefined);
}

/**
 * Reclaim an abandoned quick-run directory that never produced `run.json` (for example after an
 * early crash or signal) once past the grace window. Validates the full wrapper chain as
 * non-symlinks, removes `status.json` only when the incomplete run directory holds no unrecognized
 * files, and uses non-recursive `rmdir` so foreign files or diagnostics are never deleted.
 */
async function reclaimOrphanQuickDir(root: string, name: string, nowMs: number): Promise<void> {
  if (!QUICK_RUN_ID_PATTERN.test(name)) return;
  const candidateDir = path.join(root, name);
  const dirStat = await lstat(candidateDir).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  if (nowMs - dirStat.mtimeMs < ORPHAN_QUICK_DIR_GRACE_MS) return;

  const humanishDir = path.join(candidateDir, ".humanish");
  const humanishState = await checkNonSymlinkDir(humanishDir);
  if (humanishState === "unsafe") return;
  if (humanishState === "dir") {
    const runsDir = path.join(humanishDir, "runs");
    const runsState = await checkNonSymlinkDir(runsDir);
    if (runsState === "unsafe") return;
    if (runsState === "dir") {
      const candidateRunDir = path.join(runsDir, name);
      const runDirState = await checkNonSymlinkDir(candidateRunDir);
      if (runDirState === "unsafe") return;
      if (runDirState === "dir") {
        const orphanRunDir = await resolveExistingRunDirectory(candidateDir, name).catch(
          () => null,
        );
        if (orphanRunDir === null) return;
        const bundleExists =
          (await lstat(path.join(orphanRunDir, "run.json")).catch(() => null)) !== null;
        if (bundleExists) return;
        const statusPath = path.join(orphanRunDir, RUN_STATUS_FILE);
        const statusStat = await lstat(statusPath).catch(() => null);
        if (statusStat !== null) {
          if (
            statusStat.isSymbolicLink() ||
            !statusStat.isFile() ||
            statusStat.nlink > 1 ||
            statusStat.size > MAX_QUICK_STATUS_BYTES
          ) {
            return;
          }
          try {
            const parsed: unknown = JSON.parse(await readFile(statusPath, "utf8"));
            if (!isRecord(parsed) || parsed.runId !== name || runIsLive(parsed, nowMs)) return;
          } catch {
            return;
          }
          const prepared = await bindExistingRunArtifactPaths(candidateDir, name).catch(() => null);
          if (prepared === null) return;
          const cleanedRunDir = await withAnalysisLock(prepared, async () => {
            await validatePreparedRunRootIdentity(prepared);
            if (await isRunStatusLiveOrUnresolved(prepared.physicalRunRoot, nowMs)) return false;
            const entries = await readdir(prepared.physicalRunRoot);
            if (
              !entries.every((entry) => entry === RUN_STATUS_FILE || entry === ".analysis-lock")
            ) {
              return false;
            }
            await unlink(path.join(prepared.physicalRunRoot, RUN_STATUS_FILE));
            return true;
          }).catch(() => false);
          if (!cleanedRunDir) return;
          await rmdir(prepared.physicalRunRoot).catch(() => undefined);
        } else {
          await rmdir(orphanRunDir).catch(() => undefined);
        }
      }
    }
  }
  await cleanupEmptyQuickRunWrapper(candidateDir, name);
}

/**
 * Prune finalized older quick-run bundles beyond `maxRetained` (preserving `currentRunId`).
 * Counts all validated bundles toward the retention limit separately from liveness checks,
 * coordinates each deletion under `withAnalysisLock`, removes only the verified run directory
 * (never sibling runs or unrelated files) plus empty enclosing wrappers, and reclaims stale
 * incomplete quick-run directories without `run.json`.
 */
export async function pruneRetainedQuickRuns(
  root: string,
  currentRunId: string,
  maxRetained = DEFAULT_MAX_RETAINED_QUICK_RUNS,
  nowMs = Date.now(),
): Promise<string[]> {
  const rootStat = await lstat(root).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];

  const entries = await readdir(root).catch(() => [] as string[]);
  const validated: Array<{
    readonly cacheDir: string;
    readonly runDir: string;
    readonly runId: string;
    readonly mtimeMs: number;
  }> = [];

  for (const name of entries) {
    if (name === currentRunId) continue;
    const inspected = await inspectValidatedQuickRun(root, name);
    if (inspected !== null) {
      validated.push(inspected);
    } else {
      await reclaimOrphanQuickDir(root, name, nowMs);
    }
  }

  const maxOlderToKeep = Math.max(0, maxRetained - 1);
  if (validated.length <= maxOlderToKeep) return [];
  validated.sort((a, b) => b.mtimeMs - a.mtimeMs || (b.runId > a.runId ? 1 : -1));

  const warnings: string[] = [];
  for (const old of validated.slice(maxOlderToKeep)) {
    if (await isRunStatusLiveOrUnresolved(old.runDir, nowMs)) continue;
    let prepared;
    try {
      prepared = await bindExistingRunArtifactPaths(old.cacheDir, old.runId);
    } catch {
      continue;
    }
    try {
      let removed = false;
      await withAnalysisLock(prepared, async () => {
        await validatePreparedRunRootIdentity(prepared);
        if (await isRunStatusLiveOrUnresolved(prepared.physicalRunRoot, nowMs)) return;
        await rm(prepared.physicalRunRoot, { recursive: true, force: true });
        removed = true;
      });
      if (removed) {
        await cleanupEmptyQuickRunWrapper(old.cacheDir, old.runId);
      }
    } catch (error) {
      if (error instanceof Error && error.message === "ANALYSIS_BUSY") continue;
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
 * Refuses symlinked roots, non-directory paths, and project/repo-internal destinations.
 * Retention pruning runs after finalization via `pruneRetainedQuickRuns`.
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
  return { root: info.root, cacheDir };
}

/** Locate the most recent validated quick-run bundle stored under the quick-runs cache root. */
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

export interface QuickRunMediaArtifacts {
  readonly recordingPath?: string;
  readonly audioPath?: string;
  readonly ffmpegMissing?: boolean;
  readonly audioHint?: string;
}

/** Resolve any published MP4 recording or preserved WAV audio fallback inside a quick-run bundle. */
export async function resolveQuickRunMediaArtifacts(args: {
  readonly bundleDir: string;
  readonly participantId: string;
  readonly recordingRelPath?: string;
  readonly warnings: readonly string[];
}): Promise<QuickRunMediaArtifacts> {
  const { bundleDir, participantId, recordingRelPath, warnings } = args;
  const recordingsDir = path.join(bundleDir, "recordings");
  const participantDir = path.join(recordingsDir, participantId);
  if (recordingRelPath) {
    const abs = path.resolve(bundleDir, recordingRelPath);
    if (
      isPathInside(bundleDir, abs) &&
      (await checkNonSymlinkDir(recordingsDir)) === "dir" &&
      (await checkNonSymlinkDir(path.dirname(abs))) === "dir"
    ) {
      const info = await lstat(abs).catch(() => null);
      if (info && !info.isSymbolicLink() && info.isFile()) {
        return { recordingPath: abs };
      }
    }
  }
  const wavAbs = path.resolve(participantDir, "think-aloud.wav");
  if (
    !isPathInside(bundleDir, wavAbs) ||
    (await checkNonSymlinkDir(recordingsDir)) !== "dir" ||
    (await checkNonSymlinkDir(participantDir)) !== "dir"
  ) {
    return {};
  }
  const wavInfo = await lstat(wavAbs).catch(() => null);
  if (!wavInfo || wavInfo.isSymbolicLink() || !wavInfo.isFile()) return {};
  const ffmpegMissing = warnings.some((w) =>
    w.includes("install ffmpeg to mux video+audio into MP4"),
  );
  const muxFailed = warnings.some(
    (w) => w.includes("video mux failed") || w.includes("MP4 publication failed"),
  );
  return {
    audioPath: wavAbs,
    ...(ffmpegMissing ? { ffmpegMissing: true } : {}),
    audioHint: ffmpegMissing
      ? missingFfmpegAudioHint(wavAbs)
      : muxFailed
        ? `Saved spoken audio to ${wavAbs}; video mux failed.`
        : `Saved spoken audio to ${wavAbs}.`,
  };
}
