import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command, CommanderError } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isComputerUseAdmissionLimitError } from "../../src/actors/computer-use/admission-limit.js";
import type { CuaProvider } from "../../src/actors/computer-use/loop.js";
import { API_COMPUTER_USE_CAPABILITIES } from "../../src/actors/computer-use/provider-http.js";
import { executeQuickRun, type QuickRunOptions } from "../../src/cli/commands/quick-run.js";
import { isQuickRunUrlArg, normalizeQuickRunUrl } from "../../src/cli/quick-run-url.js";
import {
  QUICK_RUN_SCHEMA,
  extractClosingSummary,
  formatQuickRunHuman,
  resolveQuickRunError,
  runQuickPostAnalysis,
  scrubQuickRunText,
  wrapQuickProvider,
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

describe("quick-run URL detection, normalization, and cache boundary", () => {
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

  it("normalizes shorthand targets to localhost and rejects unsupported schemes or credentials", () => {
    expect(normalizeQuickRunUrl(":3099")).toBe("http://localhost:3099/");
    expect(normalizeQuickRunUrl("localhost:5173/app")).toBe("http://localhost:5173/app");
    expect(normalizeQuickRunUrl("http://127.0.0.1:3099")).toBe("http://127.0.0.1:3099/");
    expect(normalizeQuickRunUrl("ftp://example.com")).toBeNull();
    expect(normalizeQuickRunUrl("http://user:pass@localhost:3000/")).toBeNull();
    expect(normalizeQuickRunUrl("https://alice:1234/part@example.com/app")).toBeNull();
    expect(normalizeQuickRunUrl("https://alice:443/part@example.com/app")).toBeNull();
    expect(normalizeQuickRunUrl("http://localhost:3000/@profile")).toBe(
      "http://localhost:3000/@profile",
    );
    expect(normalizeQuickRunUrl("http://localhost:3000/user@example.com")).toBe(
      "http://localhost:3000/user@example.com",
    );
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

describe("quick-run CLI routing and validation", () => {
  it("leads root --help examples and command list with the zero-config quick-run front door", async () => {
    expect(ROOT_HELP_EXAMPLES[0]).toContain("http://localhost:3000");
    const { exitCode, stdout } = await runCli(["--help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('humanish http://localhost:3000 "Sign up and save a task"');
    expect(stdout.indexOf("quick")).toBeGreaterThan(-1);
    expect(stdout.indexOf("quick")).toBeLessThan(stdout.indexOf("init"));
  });

  it("preserves option values, rejects malformed numeric tokens, and respects the argument terminator with root --json", async () => {
    vi.stubEnv("HUMANISH_STRICT_KEYS", "1");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");

    const badTurns = await runCli(["http://127.0.0.1:1", "Add a task", "--turns", "0", "--json"]);
    expect(badTurns.exitCode).toBe(2);
    expect(JSON.parse(badTurns.stdout)).toMatchObject({
      schema: QUICK_RUN_SCHEMA,
      ok: false,
      error: { code: "HUMANISH_QUICK_INVALID_OPTION" },
    });

    const badUsd = await runCli(["http://127.0.0.1:1", "--max-usd", "1oops", "--json"]);
    expect(badUsd.exitCode).toBe(2);
    expect(JSON.parse(badUsd.stdout)).toMatchObject({
      ok: false,
      error: { code: "HUMANISH_QUICK_INVALID_OPTION" },
    });

    const badTimeout = await runCli(["http://127.0.0.1:1", "--timeout", "10.9", "--json"]);
    expect(badTimeout.exitCode).toBe(2);
    expect(JSON.parse(badTimeout.stdout)).toMatchObject({
      ok: false,
      error: { code: "HUMANISH_QUICK_INVALID_OPTION" },
    });

    // Root --json stays parsed ahead of the argument terminator so "-test" becomes the mission.
    const withTerminator = await runCli(["--json", ":3000", "--", "-test"]);
    expect(withTerminator.exitCode).toBe(2);
    const parsed = JSON.parse(withTerminator.stdout) as QuickRunResult;
    expect(parsed.schema).toBe(QUICK_RUN_SCHEMA);
    expect(parsed.mission).toBe("-test");
    expect(parsed.error?.code).toBe("HUMANISH_QUICK_KEYS_MISSING");
  });
});

describe("quick-run URL redaction", () => {
  it("redacts credentials (including scheme-less, default-port, /, ?, #) and strips query strings from URL output", async () => {
    for (const [args, secretTokens] of [
      [
        [
          "https://alice:super/secretpassword@example.com/app?magic=onetime123",
          "Check login",
          "--json",
        ],
        ["alice", "secretpassword", "onetime123"],
      ],
      [
        ["http://admin:p#ssw0rd@localhost:3000/", "Check login", "--json"],
        ["admin", "p#ssw0rd", "ssw0rd"],
      ],
      [
        ["https://alice:hunter2?x@example.com/app", "Check login", "--json"],
        ["alice", "hunter2"],
      ],
      [
        ["https://alice:1234/part@example.com/app", "Check login", "--json"],
        ["alice", "1234", "part"],
      ],
      [
        ["https://alice:443/part@example.com/app", "Check login", "--json"],
        ["alice", "443", "part"],
      ],
      [
        ["https://user:pass@example.com/?next=a@example.org/abc123", "Check login", "--json"],
        ["user", "pass", "example.org", "abc123"],
      ],
      [
        ["quick", "admin:hunter2@localhost:3000/path?x=1", "Check login", "--json"],
        ["admin", "hunter2", "x=1"],
      ],
      [
        ["quick", "//user:pass@example.com/app", "Check login", "--json"],
        ["user", "pass", "example.com"],
      ],
    ] as const) {
      const jsonRes = await runCli([...args]);
      expect(jsonRes.exitCode).toBe(2);
      for (const token of secretTokens) {
        expect(jsonRes.stdout).not.toContain(token);
        expect(jsonRes.stderr).not.toContain(token);
      }
      expect(JSON.parse(jsonRes.stdout)).toMatchObject({
        error: { code: "HUMANISH_QUICK_INVALID_URL" },
      });
    }

    // Valid URL with sensitive query params still strips query/fragment in error output and mission.
    const validWithQuery = await runCli([
      "http://127.0.0.1:1/login?token=secretqueryvalue123456#frag",
      "Visit http://127.0.0.1:1/login?token=secretqueryvalue123456#frag and sign in",
      "--turns",
      "0",
      "--json",
    ]);
    expect(validWithQuery.exitCode).toBe(2);
    expect(validWithQuery.stdout).not.toContain("secretqueryvalue123456");
    expect(validWithQuery.stdout).not.toContain("#frag");
    expect(JSON.parse(validWithQuery.stdout)).toMatchObject({
      url: "http://127.0.0.1:1/login",
      mission: "Visit http://127.0.0.1:1/login and sign in",
      error: { code: "HUMANISH_QUICK_INVALID_OPTION" },
    });

    // Shorthand URLs with query/fragment repeated in mission are scrubbed on downstream errors too.
    vi.stubEnv("HUMANISH_STRICT_KEYS", "1");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const shorthandLeak = await runCli([
      ":3000/login?k=shortsecret77#top",
      "Open :3000/login?k=shortsecret77#top and verify",
      "--json",
    ]);
    expect(shorthandLeak.exitCode).toBe(2);
    expect(shorthandLeak.stdout).not.toContain("shortsecret77");
    expect(shorthandLeak.stdout).not.toContain("#top");
    expect(JSON.parse(shorthandLeak.stdout)).toMatchObject({
      url: "http://localhost:3000/login",
      mission: "Open http://localhost:3000/login and verify",
      error: { code: "HUMANISH_QUICK_KEYS_MISSING" },
    });

    // Navigation errors carrying short query tokens are scrubbed down to origin + path.
    const scrubbedErr = resolveQuickRunError({
      runOk: false,
      interrupted: false,
      verifyOk: true,
      analysisOk: true,
      outcomeError: {
        code: "HUMANISH_COMPUTER_USE_FAILED",
        message: "page.goto: net::ERR_SSL_PROTOCOL_ERROR at https://127.0.0.1:3000/cb?k=abc123#top",
      },
      navigationUrl: "https://127.0.0.1:3000/cb?k=abc123#top",
      displayUrl: "https://127.0.0.1:3000/cb",
    });
    expect(scrubbedErr?.message).not.toContain("abc123");
    expect(scrubbedErr?.message).not.toContain("#top");
    expect(scrubbedErr?.message).toContain("https://127.0.0.1:3000/cb");
    expect(
      scrubQuickRunText(
        "navigating to https://127.0.0.1:3000/cb?s=xyz9",
        "https://127.0.0.1:3000/cb?k=abc123",
        "https://127.0.0.1:3000/cb",
      ),
    ).not.toContain("xyz9");

    // Confirmed signal interruption takes precedence over secondary shutdown outcome errors.
    expect(
      resolveQuickRunError({
        runOk: false,
        interrupted: true,
        signalInterrupted: true,
        outcomeError: {
          code: "HUMANISH_COMPUTER_USE_FAILED",
          message: "browser target closed at https://127.0.0.1:3000/cb?k=abc123",
        },
        verifyOk: true,
        analysisOk: true,
        navigationUrl: "https://127.0.0.1:3000/cb?k=abc123",
        displayUrl: "https://127.0.0.1:3000/cb",
      }),
    ).toEqual({
      code: "HUMANISH_RUN_INTERRUPTED",
      message:
        "Quick-run was interrupted before finishing (browser target closed at https://127.0.0.1:3000/cb).",
    });
  });
});

describe("quick-run target safety", () => {
  it("validates brain options before contacting a loopback server and distinguishes INVALID_OPTION", async () => {
    let hitCount = 0;
    const server = http.createServer((_req, res) => {
      hitCount += 1;
      res.writeHead(200);
      res.end("ok");
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const { exitCode, stdout } = await runCli([
      `http://127.0.0.1:${port}/one-time-token`,
      "Test",
      "--provider",
      "not-a-vendor",
      "--json",
    ]);
    expect(exitCode).toBe(2);
    expect(hitCount).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      error: { code: "HUMANISH_QUICK_INVALID_OPTION" },
    });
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
});

describe("quick-run formatting, provider proxy, and orientation", () => {
  it("clarifies local_only verify status, prints observe --latest-quick, and keeps evidence on failed runs", () => {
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

    const failedWithBundle = formatQuickRunHuman({
      ...base,
      ok: false,
      outcome: "incomplete",
      analysis: {
        ok: true,
        status: "partial",
        provider: "anthropic",
        model: "claude-sonnet-5-6",
        findingsCount: 1,
        estimatedCostUsd: 0.04,
        dispatched: true,
        headlines: ["Save button gave no feedback"],
      },
      error: { code: "HUMANISH_QUICK_RUN_FAILED", message: "Stopped at turn cap." },
    });
    expect(failedWithBundle).toContain("humanish quick-run failed: Stopped at turn cap.");
    expect(failedWithBundle).toContain("partial coverage");
    expect(failedWithBundle).toContain("reopen:   humanish observe --latest-quick");
    expect(failedWithBundle).toContain("verify:   passed (local_only) (unredacted screenshots)");
  });

  it("extracts only structured findings and never guesses findings from ordinary summary prose", () => {
    const clean = extractClosingSummary({
      reason: "Completed.",
      items: [
        {
          id: "msg-1",
          kind: "message",
          lifecycle: "completed",
          title: "Closing summary",
          text: "I did not see any error and pressed enter to finish.",
        },
      ],
    });
    expect(clean.findings).toEqual([]);
    expect(clean.summary).toContain("I did not see any error");
  });
});

describe("quick-run provider proxy, orientation, and post-run analysis limits", () => {
  it("forwards all inner provider properties through Proxy and throws admission limit on --turns", async () => {
    const inner: CuaProvider = {
      id: "synthetic-anthropic",
      version: "claude-sonnet-5-6",
      capabilities: API_COMPUTER_USE_CAPABILITIES,
      requireReportedUsageForSpendCap: true,
      requestPolicy: "fail_closed",
      async nextTurn() {
        return {
          actions: [{ kind: "click", x: 10, y: 10 }],
          pendingSafetyChecks: [],
          done: false,
          usage: { input: 10, output: 5 },
        };
      },
      async debrief() {
        return { actions: [], pendingSafetyChecks: [], done: true, usage: { input: 5, output: 5 } };
      },
      async requestImpressions() {
        return { actions: [], pendingSafetyChecks: [], done: true, usage: { input: 5, output: 5 } };
      },
    };
    const wrapped = wrapQuickProvider(inner, { maxTurns: 1, onStep: () => {} });
    expect(wrapped.provider.requireReportedUsageForSpendCap).toBe(true);
    expect(wrapped.provider.requestPolicy).toBe("fail_closed");

    const req = {} as Parameters<CuaProvider["nextTurn"]>[0];
    const sig = new AbortController().signal;
    await wrapped.provider.nextTurn(req, sig);
    expect(wrapped.isUsageComplete()).toBe(true);
    // All three provider methods respect maxTurns without marking usage incomplete.
    for (const call of [
      () => wrapped.provider.nextTurn(req, sig),
      () => wrapped.provider.debrief!(req, sig),
      () => wrapped.provider.requestImpressions!(req, sig),
    ]) {
      let thrown: unknown;
      try {
        await call();
      } catch (error) {
        thrown = error;
      }
      expect(isComputerUseAdmissionLimitError(thrown)).toBe(true);
    }
    expect(wrapped.isUsageComplete()).toBe(true);

    // Rejected provider calls mark usage incomplete so partial spend is never billed as total.
    let rejectCount = 0;
    const failingWrapped = wrapQuickProvider(
      {
        ...inner,
        async nextTurn() {
          rejectCount += 1;
          if (rejectCount === 1) {
            return {
              actions: [],
              pendingSafetyChecks: [],
              done: false,
              usage: { input: 10, output: 5 },
            };
          }
          throw new Error("provider socket closed mid-request");
        },
      },
      { onStep: () => {} },
    );
    await failingWrapped.provider.nextTurn(req, sig);
    expect(failingWrapped.isUsageComplete()).toBe(true);
    await expect(failingWrapped.provider.nextTurn(req, sig)).rejects.toThrow(/socket closed/);
    expect(failingWrapped.isUsageComplete()).toBe(false);

    // Partial token usage (input without output) marks usage incomplete.
    const partialInner: CuaProvider = {
      ...inner,
      async nextTurn() {
        return {
          actions: [],
          pendingSafetyChecks: [],
          done: true,
          usage: { input: 50 },
        };
      },
    };
    const partialWrapped = wrapQuickProvider(partialInner, { onStep: () => {} });
    await partialWrapped.provider.nextTurn(req, sig);
    expect(partialWrapped.isUsageComplete()).toBe(false);
  });

  it("preserves project status alongside detected dev server in bare orientation", async () => {
    const projectDir = await makeTempDir("humanish-orient-dev-");
    const detectedServers = [{ port: 3099, url: "http://localhost:3099", title: "Tiny Tasks" }];
    const state = await readOrientation(projectDir, process, { detectedServers });

    expect(state.detectedServers).toEqual(detectedServers);
    expect(state.nextCommands[0]?.command).toContain("http://localhost:3099");

    const text = formatOrientationHuman(state);
    expect(text).toContain("This project is not set up yet.");
    expect(text).toContain("Detected app on http://localhost:3099 (Tiny Tasks)");
    expect(text).toContain('humanish http://localhost:3099 "<goal>"');
  });

  it("enforces remaining --max-usd budget and cancellation in runQuickPostAnalysis", async () => {
    const brain = {
      vendor: "openai" as const,
      model: "gpt-6.1-terra",
      effort: "low" as const,
      apiKey: "synthetic-key",
      keyName: "OPENAI_API_KEY",
      keySource: "process env",
    };

    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await runQuickPostAnalysis({
      cacheDir: "/tmp/unused",
      runId: "quick-2026-12-30T00-00-00Z-abc123",
      brain,
      maxUsd: 0.5,
      participantCostUsd: 0.02,
      signal: aborted.signal,
      log: () => {},
    });
    expect(cancelled).toMatchObject({ ok: false, dispatched: false, estimatedCostUsd: 0 });
    expect(cancelled.error).toContain("cancelled");

    const unknownCost = await runQuickPostAnalysis({
      cacheDir: "/tmp/unused",
      runId: "quick-2026-12-30T00-00-00Z-abc123",
      brain,
      maxUsd: 0.1,
      participantCostUsd: null,
      log: () => {},
    });
    expect(unknownCost).toMatchObject({ ok: false, dispatched: false, estimatedCostUsd: null });
    expect(unknownCost.error).toContain("participant cost is unknown");

    const exhausted = await runQuickPostAnalysis({
      cacheDir: "/tmp/unused",
      runId: "quick-2026-12-30T00-00-00Z-abc123",
      brain,
      maxUsd: 0.1,
      participantCostUsd: 0.12,
      log: () => {},
    });
    expect(exhausted).toMatchObject({ ok: false, dispatched: false, estimatedCostUsd: 0 });
    expect(exhausted.error).toContain("--max-usd limit was already reached");
  });
});

describe("quick-run execution over local-cdp with zero repo writes", () => {
  it("runs a passing session and a --turns-capped session with 0 files written to cwd", async () => {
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

    const runWithFakeProvider = async (
      provider: CuaProvider,
      options: QuickRunOptions,
    ): Promise<{ exitCode: number; parsed: QuickRunResult; stderr: string }> => {
      const originalCwd = process.cwd();
      const stdout: string[] = [];
      const stderr: string[] = [];
      let exitCode = 0;
      const cmd = new Command("quick").option("--json");
      cmd.setOptionValue("json", true);
      process.chdir(repoDir);
      try {
        await executeQuickRun(
          {
            writeOut: (text) => stdout.push(text),
            writeErr: (text) => stderr.push(text),
            setExitCode: (code) => {
              exitCode = code;
            },
          },
          `http://127.0.0.1:${port}/?one_time_secret=neverinprompt999`,
          `Open http://127.0.0.1:${port}/?one_time_secret=neverinprompt999 and try clicking Save`,
          options,
          cmd,
          { createProvider: () => provider },
        );
      } finally {
        process.chdir(originalCwd);
      }
      return {
        exitCode,
        parsed: JSON.parse(stdout.join("")) as QuickRunResult,
        stderr: stderr.join(""),
      };
    };

    // Case 1: Participant finishes its mission cleanly -> ok: true, exitCode 0, 0 repo writes.
    const seenInstructions: string[] = [];
    let passCalls = 0;
    const passingProvider: CuaProvider = {
      id: "synthetic-quick-pass",
      version: "gpt-6.1-terra",
      capabilities: API_COMPUTER_USE_CAPABILITIES,
      async nextTurn(req) {
        passCalls += 1;
        seenInstructions.push(req.instructions);
        if (passCalls === 1) {
          return {
            actions: [{ kind: "click", x: 40, y: 20 }],
            pendingSafetyChecks: [],
            done: false,
            usage: { input: 200, output: 30 },
          };
        }
        return {
          actions: [],
          pendingSafetyChecks: [],
          done: true,
          message: "Clicked Save and verified the page.",
          usage: { input: 200, output: 20 },
        };
      },
    };
    const passRun = await runWithFakeProvider(passingProvider, {
      persona: "skeptic",
      turns: "4",
      timeout: "30",
      json: true,
    });
    expect(passRun.exitCode, passRun.stderr).toBe(0);
    expect(seenInstructions[0]).toContain("Skeptical Buyer");
    expect(seenInstructions[0]).not.toContain("neverinprompt999");
    expect(passRun.parsed.url).not.toContain("neverinprompt999");
    expect(passRun.parsed.mission).not.toContain("neverinprompt999");
    expect(passRun.parsed.warnings).toBeUndefined();
    expect(passRun.parsed).toMatchObject({
      ok: true,
      persona: "skeptic",
      outcome: "passed",
      verify: { ok: true, shareSafety: "local_only" },
    });
    expect(passRun.parsed.verify?.reasons).toContain("RAW_SCREENSHOTS");

    // Case 2: --turns 1 stops before turn 2 via ComputerUseAdmissionLimitError and records incomplete.
    let cappedCalls = 0;
    const cappedProvider: CuaProvider = {
      id: "synthetic-quick-capped",
      version: "gpt-6.1-terra",
      capabilities: API_COMPUTER_USE_CAPABILITIES,
      async nextTurn() {
        cappedCalls += 1;
        return {
          actions: [{ kind: "click", x: 40, y: 20 }],
          pendingSafetyChecks: [],
          done: false,
          usage: { input: 200, output: 30 },
        };
      },
    };
    const cappedRun = await runWithFakeProvider(cappedProvider, {
      turns: "1",
      timeout: "30",
      json: true,
    });
    expect(cappedCalls).toBe(1);
    expect(cappedRun.exitCode).toBe(2);
    expect(cappedRun.parsed.ok).toBe(false);
    expect(cappedRun.parsed.outcome).toBe("incomplete");
    expect(cappedRun.parsed.verify?.ok).toBe(true);

    // Zero files written to the project working directory across both runs.
    expect(await readdir(repoDir)).toEqual(beforeFiles);
  }, 60_000);
});
