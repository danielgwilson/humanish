import { cp, mkdir, mkdtemp, rm, symlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command, CommanderError } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createProgram } from "../../src/cli/program.js";
import { findLatestQuickRun } from "../../src/cli/quick-run-cache.js";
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
