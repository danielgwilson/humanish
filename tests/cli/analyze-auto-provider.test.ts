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
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  const program = createProgram({
    writeOut: (text) => stdout.push(text),
    writeErr: (text) => stderr.push(text),
    setExitCode: (code) => {
      exitCode = code;
    },
    keyDiscovery: (options) =>
      discoverProviderKeys({
        ...options,
        deps: { homeDir: home, execText: async () => null },
      }),
  });
  program.exitOverride();
  await program.parseAsync(["node", "humanish", "analyze", "--cwd", project, ...args, "--json"], {
    from: "node",
  });
  return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
}

describe("autoSelectAnalysisProvider", () => {
  it("selects openai, gemini, or anthropic from whichever single key is set", () => {
    expect(autoSelectAnalysisProvider({ OPENAI_API_KEY: "sk-o" })).toEqual({
      provider: "openai",
      model: "gpt-6.1-sol",
    });
    expect(autoSelectAnalysisProvider({ GEMINI_API_KEY: "AIza-g" })).toEqual({
      provider: "gemini",
      model: "gemini-helium",
    });
    expect(autoSelectAnalysisProvider({ GOOGLE_API_KEY: "AIza-goog" })).toEqual({
      provider: "gemini",
      model: "gemini-helium",
    });
    expect(autoSelectAnalysisProvider({ ANTHROPIC_API_KEY: "sk-ant" })).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-5-6",
    });
    expect(autoSelectAnalysisProvider({})).toBeUndefined();
  });
});

describe("CLI analyze single-key auto-selection", () => {
  it("dispatches OpenAI gpt-6.1-sol when only OPENAI_API_KEY is exported", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai-only");
    await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"]);
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toBe("https://api.openai.com/v1/responses");
    expect(sent.calls[0]?.headers.Authorization).toBe("Bearer sk-openai-only");
    expect(sent.calls[0]?.body.model).toBe("gpt-6.1-sol");
  });

  it("dispatches Gemini gemini-helium when only GEMINI_API_KEY is exported", async () => {
    vi.stubEnv("GEMINI_API_KEY", "AIza-gemini-only");
    await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"]);
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent",
    );
    expect(sent.calls[0]?.headers["x-goog-api-key"]).toBe("AIza-gemini-only");
  });

  it("dispatches Gemini gemini-helium when only GOOGLE_API_KEY is exported", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "AIza-google-only");
    await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"]);
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent",
    );
    expect(sent.calls[0]?.headers["x-goog-api-key"]).toBe("AIza-google-only");
  });

  it("dispatches Anthropic claude-sonnet-5-6 when only ANTHROPIC_API_KEY is exported", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-only");
    await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"]);
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent.calls[0]?.headers["x-api-key"]).toBe("sk-ant-only");
    expect(sent.calls[0]?.body.model).toBe("claude-sonnet-5-6");
  });

  it("prefers an explicit GEMINI_API_KEY in process env over OPENAI_API_KEY in keys.env", async () => {
    vi.stubEnv("HUMANISH_STRICT_KEYS", "");
    setUserKey("OPENAI_API_KEY", "sk-stored-openai", process.env, { homeDir: home });
    vi.stubEnv("GEMINI_API_KEY", "AIza-explicit-env");

    await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"]);
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toContain("gemini-helium:generateContent");
    expect(sent.calls[0]?.headers["x-goog-api-key"]).toBe("AIza-explicit-env");
  });

  it("discovers a stored GEMINI_API_KEY when process env has no key at all", async () => {
    vi.stubEnv("HUMANISH_STRICT_KEYS", "");
    setUserKey("GEMINI_API_KEY", "AIza-stored-gemini", process.env, { homeDir: home });

    await runAnalyzeCli(["--run", RUN_ID, "--max-cost", "5"]);
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]?.url).toContain("gemini-helium:generateContent");
    expect(sent.calls[0]?.headers["x-goog-api-key"]).toBe("AIza-stored-gemini");
  });

  it("infers provider anthropic when --model claude-sonnet-5-6 is passed without --provider", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai-also-set");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-selected");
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
    vi.stubEnv("OPENAI_API_KEY", "sk-openai-present");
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
