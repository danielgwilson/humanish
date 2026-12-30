import { cp, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command, CommanderError } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createProgram } from "../../src/cli/program.js";
import {
  findLatestQuickRun,
  prepareQuickRunCacheDir,
  pruneRetainedQuickRuns,
} from "../../src/cli/quick-run-cache.js";
import { RUN_BUNDLE_SCHEMA } from "../../src/run/bundle.js";
import { runDryRun } from "../../src/run/dry-run.js";

const cleanup: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanup.length > 0) {
    await rm(cleanup.pop()!, { recursive: true, force: true });
  }
});

async function runCli(
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let exitCode = 0;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = createProgram({
    writeOut: (text) => stdout.push(text),
    writeErr: (text) => stderr.push(text),
    setExitCode: (code) => {
      exitCode = code;
    },
  });
  const override = (command: Command): void => {
    command.exitOverride();
    command.commands.forEach(override);
  };
  override(program);
  try {
    await program.parseAsync(["node", "humanish", ...args], { from: "node" });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    exitCode = error.exitCode;
  }
  return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
}

describe("humanish observe --latest-quick", () => {
  it("returns null from findLatestQuickRun when the cache directory is missing or empty", async () => {
    const empty = await makeTempDir("humanish-quick-empty-");
    expect(
      await findLatestQuickRun({ HUMANISH_QUICK_RUN_DIR: path.join(empty, "missing") }),
    ).toBeNull();
    expect(await findLatestQuickRun({ HUMANISH_QUICK_RUN_DIR: empty })).toBeNull();
  });

  it("resolves the newest quick-run and ignores symlinks and non-quick study folders", async () => {
    const cacheRoot = await makeTempDir("humanish-quick-latest-");
    const olderDir = path.join(cacheRoot, "quick-2026-12-30T01-00-00Z-aaaaaa");
    const newerDir = path.join(cacheRoot, "quick-2026-12-30T02-00-00Z-bbbbbb");
    const regularStudyDir = path.join(cacheRoot, "not-a-quick-run");
    const nestedSymlinkEntry = path.join(cacheRoot, "quick-2026-12-30T08-00-00Z-dddddd");
    await mkdir(olderDir, { recursive: true });
    await mkdir(newerDir, { recursive: true });
    await mkdir(regularStudyDir, { recursive: true });
    await mkdir(nestedSymlinkEntry, { recursive: true });

    await cp(path.resolve("fixtures/minimal-app"), olderDir, { recursive: true });
    await cp(path.resolve("fixtures/minimal-app"), newerDir, { recursive: true });
    await cp(path.resolve("fixtures/minimal-app"), regularStudyDir, { recursive: true });
    await runDryRun({ cwd: olderDir, dryRun: true, runId: "quick-2026-12-30T01-00-00Z-aaaaaa" });
    await runDryRun({ cwd: newerDir, dryRun: true, runId: "quick-2026-12-30T02-00-00Z-bbbbbb" });
    await runDryRun({ cwd: regularStudyDir, dryRun: true, runId: "regular-study-run" });

    // Symlinked `.humanish` directory inside a valid-looking quick-run entry must be skipped.
    await symlink(path.join(newerDir, ".humanish"), path.join(nestedSymlinkEntry, ".humanish"));
    // Symlinked top-level entry must also be skipped.
    await symlink(olderDir, path.join(cacheRoot, "quick-2026-12-30T09-00-00Z-ffffff"));

    const oldTime = new Date("2026-12-30T01:00:00Z");
    const newTime = new Date("2026-12-30T02:00:00Z");
    const futureTime = new Date("2026-12-30T10:00:00Z");
    await utimes(
      path.join(olderDir, ".humanish/runs/quick-2026-12-30T01-00-00Z-aaaaaa/run.json"),
      oldTime,
      oldTime,
    );
    await utimes(
      path.join(newerDir, ".humanish/runs/quick-2026-12-30T02-00-00Z-bbbbbb/run.json"),
      newTime,
      newTime,
    );
    await utimes(
      path.join(regularStudyDir, ".humanish/runs/regular-study-run/run.json"),
      futureTime,
      futureTime,
    );

    const latest = await findLatestQuickRun({ HUMANISH_QUICK_RUN_DIR: cacheRoot });
    expect(latest).toEqual({
      cacheDir: newerDir,
      runId: "quick-2026-12-30T02-00-00Z-bbbbbb",
    });

    vi.stubEnv("HUMANISH_QUICK_RUN_DIR", cacheRoot);
    const { exitCode, stdout } = await runCli(["observe", "--latest-quick", "--no-open", "--json"]);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout) as { ok: boolean; run: string; observerPath?: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.run).toBe("quick-2026-12-30T02-00-00Z-bbbbbb");
    expect(parsed.observerPath).toContain("quick-2026-12-30T02-00-00Z-bbbbbb");
  });

  it("reports HUMANISH_RUN_NOT_FOUND cleanly when no quick-runs exist yet", async () => {
    const empty = await makeTempDir("humanish-quick-none-");
    vi.stubEnv("HUMANISH_QUICK_RUN_DIR", empty);
    const { exitCode, stdout } = await runCli(["observe", "--latest-quick", "--no-open", "--json"]);
    expect(exitCode).toBe(2);
    const parsed = JSON.parse(stdout) as { ok: boolean; error: { code: string } };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe("HUMANISH_RUN_NOT_FOUND");
  });

  it("refuses conflicting --latest-quick combinations with --all, --run, --cwd, or in-project cache", async () => {
    for (const flags of [
      ["observe", "--latest-quick", "--all", "--json"],
      ["observe", "--latest-quick", "--run", "some-id", "--json"],
      ["observe", "--latest-quick", "--cwd", "/tmp", "--json"],
    ]) {
      const { exitCode, stdout } = await runCli(flags);
      expect(exitCode).toBe(2);
      const parsed = JSON.parse(stdout) as { ok: boolean; error: { code: string } };
      expect(parsed.ok).toBe(false);
      expect(parsed.error.code).toBe("HUMANISH_OBSERVE_OPTION_CONFLICT");
    }

    vi.stubEnv("HUMANISH_QUICK_RUN_DIR", process.cwd());
    const inRepo = await runCli(["observe", "--latest-quick", "--no-open", "--json"]);
    expect(inRepo.exitCode).toBe(2);
    expect(JSON.parse(inRepo.stdout)).toMatchObject({
      ok: false,
      error: { code: "HUMANISH_INVALID_CWD" },
    });
  });
});

describe("quick-run cache boundary and safe pruning", () => {
  it("refuses repo-internal destinations (even from ~) and symlinked roots, while allowing default and XDG cache from ~ or /", async () => {
    const fakeHome = await makeTempDir("humanish-quick-home-");
    const repoDir = await makeTempDir("humanish-quick-cwd-");
    const subDir = path.join(repoDir, "app");
    const nestedHomeRepo = path.join(fakeHome, "project");
    await mkdir(path.join(repoDir, ".git"), { recursive: true });
    await mkdir(subDir, { recursive: true });
    await mkdir(path.join(nestedHomeRepo, ".git"), { recursive: true });
    const outsideDir = await makeTempDir("humanish-quick-outside-");
    const symlinkRoot = path.join(outsideDir, "link-root");
    await symlink(outsideDir, symlinkRoot);

    const runId = "quick-2026-12-30T01-02-03Z-abcdef";
    await expect(
      prepareQuickRunCacheDir(runId, repoDir, { HUMANISH_QUICK_RUN_DIR: repoDir }),
    ).rejects.toThrow(/inside a git repository/);
    await expect(
      prepareQuickRunCacheDir(runId, subDir, {
        HUMANISH_QUICK_RUN_DIR: path.join(repoDir, "sibling-cache"),
      }),
    ).rejects.toThrow(/inside a git repository/);
    // Even invoked from ~, XDG_CACHE_HOME pointing into a git checkout is refused.
    await expect(
      prepareQuickRunCacheDir(
        runId,
        fakeHome,
        { XDG_CACHE_HOME: path.join(nestedHomeRepo, ".cache") },
        fakeHome,
      ),
    ).rejects.toThrow(/inside a git repository/);
    // Symlinked .git marker is also recognized as a repository boundary.
    const symlinkGitRepo = await makeTempDir("humanish-quick-symgit-");
    const externalGitDir = await makeTempDir("humanish-quick-gitdir-");
    await symlink(externalGitDir, path.join(symlinkGitRepo, ".git"));
    const symSubDir = path.join(symlinkGitRepo, "pkg");
    await mkdir(symSubDir, { recursive: true });
    await expect(
      prepareQuickRunCacheDir(runId, symSubDir, {
        HUMANISH_QUICK_RUN_DIR: path.join(symlinkGitRepo, "sibling-cache"),
      }),
    ).rejects.toThrow(/inside a git repository/);

    await expect(
      prepareQuickRunCacheDir(runId, repoDir, { HUMANISH_QUICK_RUN_DIR: symlinkRoot }),
    ).rejects.toThrow(/non-symlink directory/);

    const fromHome = await prepareQuickRunCacheDir(runId, fakeHome, {}, fakeHome);
    expect(fromHome.cacheDir).toBe(path.join(fakeHome, ".cache", "humanish", "quick-runs", runId));
    const xdgHome = { XDG_CACHE_HOME: path.join(fakeHome, ".cache") };
    const xdgFromHome = await prepareQuickRunCacheDir(
      "quick-2026-12-30T01-02-04Z-abcde1",
      fakeHome,
      xdgHome,
      fakeHome,
    );
    expect(xdgFromHome.root).toBe(path.join(fakeHome, ".cache", "humanish", "quick-runs"));
    const xdgFromRoot = await prepareQuickRunCacheDir(
      "quick-2026-12-30T01-02-05Z-abcde2",
      path.parse(fakeHome).root,
      xdgHome,
      fakeHome,
    );
    expect(xdgFromRoot.root).toBe(path.join(fakeHome, ".cache", "humanish", "quick-runs"));
    expect(await findLatestQuickRun(xdgHome, fakeHome, fakeHome)).toBeNull();
    expect(await findLatestQuickRun(xdgHome, path.parse(fakeHome).root, fakeHome)).toBeNull();
  });

  it("prunes finalized quick-runs (including state: finished and stale running), keeps live/unowned/malformed ones", async () => {
    const pruneRoot = await makeTempDir("humanish-quick-prune-");
    const nowMs = Date.parse("2026-12-30T12:00:00Z");
    const oldStamp = "2026-12-30T10:00:00Z";
    const freshStamp = "2026-12-30T11:59:00Z";

    const makeBundle = async (id: string, status?: Record<string, unknown>, validSchema = true) => {
      const dir = path.join(pruneRoot, id, ".humanish", "runs", id);
      await mkdir(dir, { recursive: true });
      const bundle = validSchema ? { schema: RUN_BUNDLE_SCHEMA, runId: id } : { wrong: true };
      await writeFile(path.join(dir, "run.json"), `${JSON.stringify(bundle)}\n`, "utf8");
      if (status !== undefined) {
        await writeFile(path.join(dir, "status.json"), `${JSON.stringify(status)}\n`, "utf8");
      }
    };

    // Older finished run (state: "finished", older than 5 min) -> pruned.
    await makeBundle("quick-2026-12-30T01-00-00Z-000001", {
      state: "finished",
      updatedAt: oldStamp,
    });
    // Stale running run (dead pid, older than 5 min) -> pruned.
    await makeBundle("quick-2026-12-30T02-00-00Z-000002", {
      state: "running",
      pid: 999_999_999,
      updatedAt: oldStamp,
    });
    // Live running run (fresh heartbeat + current pid) -> kept.
    await makeBundle("quick-2026-12-30T03-00-00Z-000003", {
      state: "running",
      pid: process.pid,
      updatedAt: freshStamp,
    });
    // Newest finalized run -> kept within maxRetained=2 alongside currentRunId.
    await makeBundle("quick-2026-12-30T04-00-00Z-000004", {
      state: "finished",
      updatedAt: oldStamp,
    });
    // Malformed bundle (invalid schema) -> untouched by pruning and skipped by lookup.
    await makeBundle("quick-2026-12-30T05-00-00Z-000005", undefined, false);
    // Unowned folder -> untouched.
    await mkdir(path.join(pruneRoot, "unowned-folder"), { recursive: true });

    const currentRunId = "quick-2026-12-30T06-00-00Z-000006";
    await mkdir(path.join(pruneRoot, currentRunId), { recursive: true });

    const warnings = await pruneRetainedQuickRuns(pruneRoot, currentRunId, 2, nowMs);
    expect(warnings).toEqual([]);
    const remaining = (await readdir(pruneRoot)).sort();
    expect(remaining).toEqual([
      "quick-2026-12-30T03-00-00Z-000003",
      "quick-2026-12-30T04-00-00Z-000004",
      "quick-2026-12-30T05-00-00Z-000005",
      "quick-2026-12-30T06-00-00Z-000006",
      "unowned-folder",
    ]);
  });
});

describe("quick-run safe deletion and orphan reclamation", () => {
  it("removes only the verified run directory (preserving sibling runs/files), counts recent finished runs, and reclaims stale orphans", async () => {
    const pruneRoot = await makeTempDir("humanish-quick-prune-safe-");
    const nowMs = Date.parse("2026-12-30T12:00:00Z");
    const oldDate = new Date("2026-12-30T10:00:00Z");
    const freshStamp = "2026-12-30T11:59:30Z";
    const oldStamp = "2026-12-30T10:00:00Z";

    const makeBundle = async (id: string, status: Record<string, unknown>, mtime: Date) => {
      const runDir = path.join(pruneRoot, id, ".humanish", "runs", id);
      await mkdir(runDir, { recursive: true });
      const bundlePath = path.join(runDir, "run.json");
      await writeFile(
        bundlePath,
        `${JSON.stringify({ schema: RUN_BUNDLE_SCHEMA, runId: id })}\n`,
        "utf8",
      );
      await writeFile(path.join(runDir, "status.json"), `${JSON.stringify(status)}\n`, "utf8");
      await utimes(bundlePath, mtime, mtime);
      return path.join(pruneRoot, id);
    };

    // Old finalized bundle whose enclosing dir also has a sibling run + foreign file: only the
    // verified run directory is removed; sibling run and foreign file stay intact.
    const sharedCache = await makeBundle(
      "quick-2026-12-30T01-00-00Z-111111",
      { state: "finished", updatedAt: oldStamp },
      oldDate,
    );
    const siblingDir = path.join(sharedCache, ".humanish", "runs", "sibling-other-run");
    await mkdir(siblingDir, { recursive: true });
    await writeFile(path.join(siblingDir, "run.json"), '{"keep":true}\n', "utf8");
    await writeFile(path.join(sharedCache, "keep-me.txt"), "foreign\n", "utf8");

    // Recently finished run (fresh heartbeat) counts toward maxRetained=2 so the older run
    // above is pushed past the retention quota and pruned.
    await makeBundle(
      "quick-2026-12-30T11-59-00Z-222222",
      { state: "finished", updatedAt: freshStamp },
      new Date("2026-12-30T11:59:30Z"),
    );

    // Stale empty orphan quick-run dir (>5 min old, no run.json) -> reclaimed.
    const staleOrphan = path.join(pruneRoot, "quick-2026-12-30T02-00-00Z-333333");
    await mkdir(staleOrphan, { recursive: true });
    await utimes(staleOrphan, oldDate, oldDate);

    // Stale orphan with symlinked .humanish must never delete external workspace runs/latest.json.
    const externalWorkspace = await makeTempDir("humanish-quick-ext-ws-");
    const externalRuns = path.join(externalWorkspace, "runs");
    await mkdir(externalRuns, { recursive: true });
    const symlinkOrphanId = "quick-2026-12-30T02-30-00Z-666666";
    await writeFile(
      path.join(externalRuns, "latest.json"),
      `${JSON.stringify({ runId: symlinkOrphanId })}\n`,
      "utf8",
    );
    const symlinkOrphan = path.join(pruneRoot, symlinkOrphanId);
    await mkdir(symlinkOrphan, { recursive: true });
    await symlink(externalWorkspace, path.join(symlinkOrphan, ".humanish"));
    await utimes(symlinkOrphan, oldDate, oldDate);

    // Stale incomplete orphan with an unrecognized file beside status.json must stay intact.
    const diagOrphanId = "quick-2026-12-30T02-40-00Z-777777";
    const diagRunDir = path.join(pruneRoot, diagOrphanId, ".humanish", "runs", diagOrphanId);
    await mkdir(diagRunDir, { recursive: true });
    await writeFile(
      path.join(diagRunDir, "status.json"),
      `${JSON.stringify({ runId: diagOrphanId, state: "interrupted", updatedAt: oldStamp })}\n`,
      "utf8",
    );
    await writeFile(path.join(diagRunDir, "keep-note.txt"), "diagnostic\n", "utf8");
    await utimes(path.join(pruneRoot, diagOrphanId), oldDate, oldDate);

    // Fresh empty orphan (<5 min old) -> kept while startup may still be in progress.
    const freshOrphan = path.join(pruneRoot, "quick-2026-12-30T11-59-30Z-444444");
    await mkdir(freshOrphan, { recursive: true });
    const freshDate = new Date("2026-12-30T11:59:30Z");
    await utimes(freshOrphan, freshDate, freshDate);

    const currentRunId = "quick-2026-12-30T12-00-00Z-555555";
    await mkdir(path.join(pruneRoot, currentRunId), { recursive: true });

    const warnings = await pruneRetainedQuickRuns(pruneRoot, currentRunId, 2, nowMs);
    expect(warnings).toEqual([]);

    // Verified run was removed, but sibling run and foreign file in sharedCache survived.
    expect(await readdir(path.join(sharedCache, ".humanish", "runs"))).toEqual([
      "sibling-other-run",
    ]);
    expect(await readdir(sharedCache)).toContain("keep-me.txt");

    // External workspace behind symlinked .humanish and diagnostic file inside orphan survived.
    expect(await readdir(externalRuns)).toEqual(["latest.json"]);
    expect(await readdir(diagRunDir)).toContain("keep-note.txt");

    // Stale empty orphan was reclaimed; fresh orphan, recent finished run, and currentRunId remain.
    const topEntries = (await readdir(pruneRoot)).sort();
    expect(topEntries).not.toContain("quick-2026-12-30T02-00-00Z-333333");
    expect(topEntries).toContain("quick-2026-12-30T11-59-00Z-222222");
    expect(topEntries).toContain("quick-2026-12-30T11-59-30Z-444444");
    expect(topEntries).toContain(currentRunId);
  });
});
