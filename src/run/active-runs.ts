// The runs this process has started and not yet closed, for the CLI's signal handler
// (src/cli/commands/run-signals.ts). Internal: src/index.ts does not export it, so a library
// caller never gets process signal handling it did not ask for.
import type { PreparedRunArtifactPaths } from "./paths.js";
import type { RunStatusHandle } from "./status.js";

export interface ActiveRun {
  cwd: string;
  runId: string;
  /** The run's own directory, so reclaim never resolves the id as an alias. */
  paths: PreparedRunArtifactPaths;
  status: Pick<RunStatusHandle, "interrupt">;
}

const active = new Set<ActiveRun>();
const shutdownCleanups = new Set<() => Promise<void>>();

/** Register a started run; the returned function removes it. */
export function registerActiveRun(run: ActiveRun): () => void {
  active.add(run);
  return () => {
    active.delete(run);
  };
}

/** The runs started in this process that have not closed, oldest first. */
export function activeRuns(): ActiveRun[] {
  return [...active];
}

/**
 * Register async teardown work that the CLI's signal handler runs within its interrupt deadline
 * before exiting. The returned function removes it.
 */
export function registerRunShutdownCleanup(cleanup: () => Promise<void>): () => void {
  shutdownCleanups.add(cleanup);
  return () => {
    shutdownCleanups.delete(cleanup);
  };
}

/** All registered shutdown cleanups, in registration order. */
export function registeredRunShutdownCleanups(): Array<() => Promise<void>> {
  return [...shutdownCleanups];
}
