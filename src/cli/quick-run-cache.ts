// Cache path resolution for zero-config quick-runs, shared by `quick` and `observe --latest-quick`.
// Writes stay under `$XDG_CACHE_HOME/humanish/quick-runs` (or `~/.cache/humanish/quick-runs`),
// honoring `HUMANISH_QUICK_RUN_DIR`, so quick-runs never touch the current working directory.

import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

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

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await lstat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function resolveRunInCacheEntry(
  cacheDir: string,
  entryName: string,
): Promise<{ readonly runId: string; readonly mtimeMs: number } | null> {
  const directBundle = path.join(cacheDir, ".humanish", "runs", entryName, "run.json");
  if (await isRegularFile(directBundle)) {
    const stat = await lstat(directBundle).catch(() => null);
    if (stat) return { runId: entryName, mtimeMs: stat.mtimeMs };
  }
  const runsDir = path.join(cacheDir, ".humanish", "runs");
  const subEntries = await readdir(runsDir).catch(() => [] as string[]);
  let newest: { readonly runId: string; readonly mtimeMs: number } | null = null;
  for (const name of subEntries) {
    const bundlePath = path.join(runsDir, name, "run.json");
    if (!(await isRegularFile(bundlePath))) continue;
    const stat = await lstat(bundlePath).catch(() => null);
    if (!stat) continue;
    if (
      newest === null ||
      stat.mtimeMs > newest.mtimeMs ||
      (stat.mtimeMs === newest.mtimeMs && name > newest.runId)
    ) {
      newest = { runId: name, mtimeMs: stat.mtimeMs };
    }
  }
  return newest;
}

/** Locate the most recent completed or in-progress quick-run stored in the quick-runs cache dir. */
export async function findLatestQuickRun(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
): Promise<LatestQuickRun | null> {
  const root = quickRunsCacheRoot(env, home);
  const rootStat = await lstat(root).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) return null;

  const entries = await readdir(root).catch(() => [] as string[]);
  let best: { cacheDir: string; runId: string; mtimeMs: number } | null = null;

  for (const name of entries) {
    const candidateDir = path.join(root, name);
    const dirStat = await lstat(candidateDir).catch(() => null);
    if (!dirStat || !dirStat.isDirectory()) continue;
    const found = await resolveRunInCacheEntry(candidateDir, name);
    if (!found) continue;
    if (
      best === null ||
      found.mtimeMs > best.mtimeMs ||
      (found.mtimeMs === best.mtimeMs && found.runId > best.runId)
    ) {
      best = { cacheDir: candidateDir, runId: found.runId, mtimeMs: found.mtimeMs };
    }
  }

  return best === null ? null : { cacheDir: best.cacheDir, runId: best.runId };
}
