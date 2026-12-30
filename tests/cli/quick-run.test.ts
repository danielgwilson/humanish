import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command, CommanderError } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CuaProvider } from "../../src/actors/computer-use/loop.js";
import { API_COMPUTER_USE_CAPABILITIES } from "../../src/actors/computer-use/provider-http.js";
import {
  executeQuickRun,
  isQuickRunUrlArg,
  normalizeQuickRunUrl,
  type QuickRunOptions,
} from "../../src/cli/commands/quick-run.js";
import {
  QUICK_RUN_SCHEMA,
  formatQuickRunHuman,
  type QuickRunResult,
} from "../../src/cli/quick-run-format.js";
import { formatOrientationHuman, readOrientation } from "../../src/cli/orientation.js";
import { createProgram, ROOT_HELP_EXAMPLES } from "../../src/cli/program.js";
import { quickRunsCacheRoot } from "../../src/cli/quick-run-cache.js";
import { findLocalBrowser } from "../../src/substrates/local-cdp/browser.js";

const cleanup: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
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

describe("quick-run URL detection, normalization, and cache paths", () => {
  it("recognizes http, https, localhost, loopback and port shorthand targets", () => {
    expect(isQuickRunUrlArg("http://127.0.0.1:3099")).toBe(true);
    expect(isQuickRunUrlArg("https://example.com/app")).toBe(true);
    expect(isQuickRunUrlArg("localhost:3000")).toBe(true);
    expect(isQuickRunUrlArg("127.0.0.1:5173/login")).toBe(true);
    expect(isQuickRunUrlArg("[::1]:8080/health")).toBe(true);
    expect(isQuickRunUrlArg(":3099")).toBe(true);
    expect(isQuickRunUrlArg("verify")).toBe(false);
    expect(isQuickRunUrlArg("verfy")).toBe(false);
    expect(isQuickRunUrlArg("nope")).toBe(false);
  });

  it("normalizes shorthand targets and rejects unsupported schemes or embedded credentials", () => {
    expect(normalizeQuickRunUrl(":3099")).toBe("http://127.0.0.1:3099/");
    expect(normalizeQuickRunUrl("localhost:5173/app")).toBe("http://localhost:5173/app");
    expect(normalizeQuickRunUrl("http://127.0.0.1:3099")).toBe("http://127.0.0.1:3099/");
    expect(normalizeQuickRunUrl("ftp://example.com")).toBeNull();
    expect(normalizeQuickRunUrl("http://user:pass@localhost:3000/")).toBeNull();
  });

  it("honors HUMANISH_QUICK_RUN_DIR, then absolute XDG_CACHE_HOME, else ~/.cache", () => {
    expect(
      quickRunsCacheRoot(
        { HUMANISH_QUICK_RUN_DIR: "/tmp/override-runs", XDG_CACHE_HOME: "/tmp/xdg" },
        "/home/dev",
      ),
    ).toBe(path.resolve("/tmp/override-runs"));
    expect(quickRunsCacheRoot({ XDG_CACHE_HOME: "/tmp/custom-cache" }, "/home/dev")).toBe(
      path.join("/tmp/custom-cache", "humanish", "quick-runs"),
    );
    expect(quickRunsCacheRoot({ XDG_CACHE_HOME: "relative/cache" }, "/home/dev")).toBe(
      path.join("/home/dev", ".cache", "humanish", "quick-runs"),
    );
    expect(quickRunsCacheRoot({}, "/home/dev")).toBe(
      path.join("/home/dev", ".cache", "humanish", "quick-runs"),
    );
  });
});

describe("quick-run CLI routing, validation, and human formatting", () => {
  it("leads root --help examples and command list with the zero-config quick-run front door", async () => {
    expect(ROOT_HELP_EXAMPLES[0]).toContain("http://localhost:3000");
    const { exitCode, stdout } = await runCli(["--help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('humanish http://localhost:3000 "Sign up and save a task"');
    expect(stdout.indexOf("quick")).toBeGreaterThan(-1);
    expect(stdout.indexOf("quick")).toBeLessThan(stdout.indexOf("init"));
  });

  it("preserves option values when direct URL quick-runs pass flags after the URL", async () => {
    vi.stubEnv("HUMANISH_STRICT_KEYS", "1");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");

    const { exitCode, stdout } = await runCli([
      "http://127.0.0.1:1",
      "Add a task",
      "--turns",
      "0",
      "--provider",
      "openai",
      "--json",
    ]);
    expect(exitCode).toBe(2);
    const parsed = JSON.parse(stdout) as QuickRunResult;
    expect(parsed.schema).toBe(QUICK_RUN_SCHEMA);
    expect(parsed.ok).toBe(false);
    expect(parsed.error?.code).toBe("HUMANISH_QUICK_INVALID_OPTION");
    expect(parsed.error?.message).toContain("--turns");
  });

  it("refuses private or link-local metadata targets before writing any cache files", async () => {
    const cacheRoot = await makeTempDir("humanish-quick-refuse-");
    vi.stubEnv("HUMANISH_QUICK_RUN_DIR", cacheRoot);
    vi.stubEnv("HUMANISH_STRICT_KEYS", "1");

    const { exitCode, stdout } = await runCli([
      "http://169.254.169.254/latest/meta-data/",
      "Inspect page",
      "--json",
    ]);
    expect(exitCode).toBe(2);
    const parsed = JSON.parse(stdout) as QuickRunResult;
    expect(parsed.error?.code).toBe("HUMANISH_QUICK_TARGET_REFUSED");
    expect(await readdir(cacheRoot)).toEqual([]);
  });

  it("clarifies local_only verify status with unredacted screenshots and prints observe --latest-quick", () => {
    const base: QuickRunResult = {
      schema: QUICK_RUN_SCHEMA,
      ok: true,
      runId: "quick-2026-12-30T00-00-00Z-abc123",
      url: "http://localhost:3000/",
      mission: "Save a task",
      brain: {
        vendor: "openai",
        model: "gpt-6.1-terra",
        effort: "low",
        keyName: "OPENAI_API_KEY",
        keySource: "process env",
      },
      inputMode: "paced",
      wallTimeSec: 12.4,
      estimatedCostUsd: 0.0123,
      steps: 4,
      outcome: "passed",
      findings: ["Save button did nothing until Enter was pressed."],
      detours: [],
      cacheDir: "/tmp/cache/quick-1",
      bundleDir: "/tmp/cache/quick-1/.humanish/runs/quick-1",
      observerPath: "/tmp/cache/quick-1/.humanish/runs/quick-1/observer/index.html",
      verify: { ok: true, shareSafety: "local_only", reasons: ["RAW_SCREENSHOTS"] },
    };

    const localText = formatQuickRunHuman(base);
    expect(localText).toContain("verify:   passed (local_only) (unredacted screenshots)");
    expect(localText).toContain("reopen:   humanish observe --latest-quick");
    expect(localText).toContain("(0 repo files written)");

    const shareReadyText = formatQuickRunHuman({
      ...base,
      verify: { ok: true, shareSafety: "share_ready" },
    });
    expect(shareReadyText).toContain("verify:   passed (share_ready)");
    expect(shareReadyText).not.toContain("(unredacted screenshots)");
  });

  it("leads bare orientation with a direct URL quick-run command when a dev server is detected", async () => {
    const projectDir = await makeTempDir("humanish-orient-dev-");
    const detectedServers = [{ port: 3099, url: "http://localhost:3099", title: "Tiny Tasks" }];
    const state = await readOrientation(projectDir, process, { detectedServers });

    expect(state.detectedServers).toEqual(detectedServers);
    expect(state.nextCommands[0]?.command).toContain("http://localhost:3099");
    expect(state.nextCommands.map((next) => next.command).join(" ")).not.toContain("first-run");

    const text = formatOrientationHuman(state);
    expect(text).toContain("Detected app on http://localhost:3099 (Tiny Tasks)");
    expect(text).toContain('humanish http://localhost:3099 "<goal>"');
  });
});

describe("quick-run execution over local-cdp with zero repo writes", () => {
  it("runs against a loopback app, enforces --turns, resolves personas, and writes 0 files to cwd", async () => {
    const browser = await findLocalBrowser(process.env);
    if (!browser) {
      if (process.env.CI) {
        throw new Error("Local Chromium binary required in CI for local-cdp quick-run test.");
      }
      return;
    }

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><head><title>Quick Fixture</title></head><body><button id='save'>Save</button></body></html>",
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const repoDir = await makeTempDir("humanish-quick-repo-");
    const cacheRoot = await makeTempDir("humanish-quick-cache-");
    await mkdir(path.join(repoDir, "humanish", "personas"), { recursive: true });
    await writeFile(
      path.join(repoDir, "humanish", "personas", "skeptic.yaml"),
      [
        "schema: humanish.persona.v1",
        "id: skeptic",
        "name: Skeptical Buyer",
        "background: Checks whether every Save button actually commits.",
      ].join("\n"),
      "utf8",
    );
    const beforeFiles = await readdir(repoDir);

    vi.stubEnv("HUMANISH_QUICK_RUN_DIR", cacheRoot);
    vi.stubEnv("HUMANISH_STRICT_KEYS", "1");
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-key");

    const seenInstructions: string[] = [];
    let providerCalls = 0;
    const fakeProvider: CuaProvider = {
      id: "synthetic-quick",
      version: "gpt-6.1-terra",
      capabilities: API_COMPUTER_USE_CAPABILITIES,
      async nextTurn(req) {
        providerCalls += 1;
        seenInstructions.push(req.instructions);
        return {
          actions: [{ kind: "click", x: 40, y: 20 }],
          pendingSafetyChecks: [],
          done: false,
          usage: { input: 200, output: 30 },
        };
      },
    };

    const originalCwd = process.cwd();
    const stdout: string[] = [];
    const stderr: string[] = [];
    let exitCode = 0;
    const cmd = new Command("quick").option("--json");
    cmd.setOptionValue("json", true);

    process.chdir(repoDir);
    try {
      const options: QuickRunOptions = {
        persona: "skeptic",
        turns: "1",
        timeout: "30",
        json: true,
      };
      await executeQuickRun(
        {
          writeOut: (text) => stdout.push(text),
          writeErr: (text) => stderr.push(text),
          setExitCode: (code) => {
            exitCode = code;
          },
        },
        `http://127.0.0.1:${port}`,
        "Try clicking Save",
        options,
        cmd,
        { createProvider: () => fakeProvider },
      );
    } finally {
      process.chdir(originalCwd);
    }

    expect(exitCode, stderr.join("")).toBe(0);
    // --turns 1 stops after 1 model turn without issuing a second provider request.
    expect(providerCalls).toBe(1);
    expect(seenInstructions[0]).toContain("Skeptical Buyer");
    expect(seenInstructions[0]).toContain("Checks whether every Save button actually commits.");

    const afterFiles = await readdir(repoDir);
    expect(afterFiles).toEqual(beforeFiles);

    const parsed = JSON.parse(stdout.join("")) as QuickRunResult;
    expect(parsed.ok).toBe(true);
    expect(parsed.persona).toBe("skeptic");
    expect(parsed.cacheDir?.startsWith(cacheRoot)).toBe(true);
    expect(parsed.verify?.ok).toBe(true);
    expect(parsed.verify?.shareSafety).toBe("local_only");
    expect(parsed.verify?.reasons).toContain("RAW_SCREENSHOTS");
  }, 45_000);
});
