import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({
  calls: [] as Array<{
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }>,
}));

vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  fetch: async (url: string, init: { headers: Record<string, string>; body: string }) => {
    sent.calls.push({
      url,
      headers: init.headers,
      body: JSON.parse(init.body) as Record<string, unknown>,
    });
    return { ok: false, status: 401, body: null };
  },
}));

import { autoSelectAnalysisProvider } from "../../src/analysis/automatic-config.js";
import { createProgram } from "../../src/cli/program.js";
import { discoverProviderKeys, setUserKey } from "../../src/keys/key-resolution.js";
import type { RunBundle } from "../../src/run/bundle.js";
import { runDryRun } from "../../src/run/dry-run.js";

const RUN_ID = "analyze-auto-provider";
const cleanup: string[] = [];
let home: string;
let project: string;

afterAll(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

beforeEach(async () => {
  sent.calls.length = 0;
  vi.unstubAllEnvs();
  for (const name of ["OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY"]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("HUMANISH_STRICT_KEYS", "1");
  home = await mkdtemp(path.join(os.tmpdir(), "humanish-analyze-auto-home-"));
  project = await mkdtemp(path.join(os.tmpdir(), "humanish-analyze-auto-proj-"));
  cleanup.push(home, project);
  vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));

  await cp(path.resolve("fixtures/minimal-app"), project, { recursive: true });
  await runDryRun({ cwd: project, dryRun: true, runId: RUN_ID });
  const root = path.join(project, ".humanish", "runs", RUN_ID);
  const bundle = JSON.parse(await readFile(path.join(root, "run.json"), "utf8")) as RunBundle;
  bundle.mode = "live";
  bundle.streams[0]!.status = "complete";
  await writeFile(path.join(root, "run.json"), JSON.stringify(bundle) + "\n");
  await rm(path.join(root, "status.json"));
});

async function runAnalyzeCli(
  args: readonly string[],
  options: { readonly json?: boolean } = {},
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  discoveries: number;
  ghCalls: number;
}> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  let discoveries = 0;
  let ghCalls = 0;
  const program = createProgram({
    writeOut: (text) => stdout.push(text),
    writeErr: (text) => stderr.push(text),
    setExitCode: (code) => {
      exitCode = code;
    },
    keyDiscovery: (discoveryArgs) => {
      discoveries += 1;
      return discoverProviderKeys({
        ...discoveryArgs,
        deps: {
          homeDir: home,
          execText: async () => {
            ghCalls += 1;
            return null;
          },
        },
      });
    },
  });
  program.exitOverride();
  const fullArgs = [
    "node",
    "humanish",
    "analyze",
    "--cwd",
    project,
    ...args,
    ...(options.json === false ? [] : ["--json"]),
  ];
  await program.parseAsync(fullArgs, { from: "node" });
  return { exitCode, stdout: stdout.join(""), stderr: stderr.join(""), discoveries, ghCalls };
}

describe("autoSelectAnalysisProvider", () => {
  it("selects openai, gemini, or anthropic from whichever single key is set", () => {
    expect(autoSelectAnalysisProvider({ OPENAI_API_KEY: "synthetic-o" })).toEqual({
      provider: "openai",
      model: "gpt-6.1-sol",
      keyName: "OPENAI_API_KEY",
    });
    expect(autoSelectAnalysisProvider({ GEMINI_API_KEY: "synthetic-g" })).toEqual({
      provider: "gemini",
      model: "gemini-helium",
      keyName: "GEMINI_API_KEY",
    });
    expect(autoSelectAnalysisProvider({ GOOGLE_API_KEY: "synthetic-goog" })).toEqual({
      provider: "gemini",
      model: "gemini-helium",
      keyName: "GOOGLE_API_KEY",
    });
    expect(autoSelectAnalysisProvider({ ANTHROPIC_API_KEY: "synthetic-ant" })).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-5-6",
      keyName: "ANTHROPIC_API_KEY",
    });
    expect(autoSelectAnalysisProvider({})).toBeUndefined();
  });
});

describe("CLI analyze single-key auto-selection", () => {
  it("dispatches OpenAI gpt-6.1-sol when only OPENAI_API_KEY is exported", async () => {
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-only");
    const res = await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"]);
    expect(res.ghCalls).toBe(0);
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toBe("https://api.openai.com/v1/responses");
    expect(sent.calls[0]?.headers.Authorization).toBe("Bearer synthetic-openai-only");
    expect(sent.calls[0]?.body.model).toBe("gpt-6.1-sol");
  });

  it("dispatches Gemini gemini-helium when only GEMINI_API_KEY or GOOGLE_API_KEY is exported", async () => {
    vi.stubEnv("GEMINI_API_KEY", "synthetic-gemini-only");
    const { stderr } = await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"], { json: false });
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent",
    );
    expect(sent.calls[0]?.headers["x-goog-api-key"]).toBe("synthetic-gemini-only");
    expect(stderr).toContain("Analyst: gemini gemini-helium (from GEMINI_API_KEY)");

    sent.calls.length = 0;
    vi.stubEnv("GEMINI_API_KEY", undefined);
    vi.stubEnv("GOOGLE_API_KEY", "synthetic-google-only");
    await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"]);
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.headers["x-goog-api-key"]).toBe("synthetic-google-only");
  });

  it("dispatches Anthropic claude-sonnet-5-6 when only ANTHROPIC_API_KEY is exported and announces on stderr in JSON mode", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-ant-only");
    const { stderr } = await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"], { json: true });
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent.calls[0]?.headers["x-api-key"]).toBe("synthetic-ant-only");
    expect(sent.calls[0]?.body.model).toBe("claude-sonnet-5-6");
    expect(stderr).toContain("Analyst: anthropic claude-sonnet-5-6 (from ANTHROPIC_API_KEY)");
  });

  it("keeps stored OPENAI_API_KEY ahead of ambient ANTHROPIC_API_KEY or GOOGLE_API_KEY", async () => {
    vi.stubEnv("HUMANISH_STRICT_KEYS", "");
    setUserKey("OPENAI_API_KEY", "synthetic-stored-openai", process.env, { homeDir: home });
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-ambient-ant");

    await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"]);
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toBe("https://api.openai.com/v1/responses");
    expect(sent.calls[0]?.headers.Authorization).toBe("Bearer synthetic-stored-openai");
  });

  it("discovers a stored GEMINI_API_KEY and keeps --dry-run consistent without key discovery", async () => {
    vi.stubEnv("HUMANISH_STRICT_KEYS", "");
    setUserKey("GEMINI_API_KEY", "synthetic-stored-gemini", process.env, { homeDir: home });

    const dry = await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5", "--dry-run"], {
      json: false,
    });
    expect(dry.exitCode).toBe(0);
    expect(dry.discoveries).toBe(0);
    expect(dry.stderr).toContain("Analyst: gemini gemini-helium (from GEMINI_API_KEY)");
    expect(sent.calls).toHaveLength(0);

    const live = await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"]);
    expect(live.ghCalls).toBe(0);
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toContain("gemini-helium:generateContent");
    expect(sent.calls[0]?.headers["x-goog-api-key"]).toBe("synthetic-stored-gemini");
  });

  it("validates --max-cost syntax and upper bound before running key discovery", async () => {
    vi.stubEnv("HUMANISH_STRICT_KEYS", "");
    for (const bad of ["nonsense", "1001"]) {
      const res = await runAnalyzeCli(["--run", RUN_ID, "--max-cost", bad]);
      expect(res.exitCode).toBe(2);
      expect(res.discoveries).toBe(0);
      expect(sent.calls).toHaveLength(0);
      expect(JSON.parse(res.stdout)).toMatchObject({
        ok: false,
        error: { code: "ANALYSIS_CONFIG_INVALID" },
      });
    }
  });

  it("infers provider anthropic when --model claude-sonnet-5-6 is passed without --provider", async () => {
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-also-set");
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-ant-selected");
    await runAnalyzeCli(["--run", RUN_ID, "--model", "claude-sonnet-5-6", "--max-cost", "5"]);
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent.calls[0]?.body.model).toBe("claude-sonnet-5-6");
  });

  it("names all three single-key options when no analysis key is available", async () => {
    const { exitCode, stdout } = await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"]);
    expect(exitCode).toBe(2);
    expect(sent.calls).toHaveLength(0);
    const parsed = JSON.parse(stdout) as { ok: boolean; error: { code: string; message: string } };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe("ANALYSIS_API_KEY_MISSING");
    expect(parsed.error.message).toContain("OPENAI_API_KEY");
    expect(parsed.error.message).toContain("GEMINI_API_KEY");
    expect(parsed.error.message).toContain("ANTHROPIC_API_KEY");
  });

  it("never falls back to OpenAI when --provider anthropic is explicit and ANTHROPIC_API_KEY is missing", async () => {
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-present");
    const { exitCode, stdout } = await runAnalyzeCli([
      "--run",
      RUN_ID,
      "--provider",
      "anthropic",
      "--max-cost",
      "5",
    ]);
    expect(exitCode).toBe(2);
    expect(sent.calls).toHaveLength(0);
    const parsed = JSON.parse(stdout) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe("ANALYSIS_API_KEY_MISSING");
    expect(parsed.error.message).toContain("ANTHROPIC_API_KEY");
    expect(parsed.error.message).toContain("humanish keys set anthropic");
  });
});
