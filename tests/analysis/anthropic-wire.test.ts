import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runAutomaticAnalysis } from "../../src/analysis/automatic.js";
import { resolveAutomaticAnalysis } from "../../src/analysis/automatic-config.js";
import { captureEvidence } from "../../src/analysis/evidence.js";
import { highDetailImageTokens, imageTokenCeiling } from "../../src/analysis/image-tokens.js";
import {
  createAnalysisProvider,
  type AnalysisFetch,
  type AnalysisProviderRequest,
} from "../../src/analysis/provider.js";
import { analyzeRun, showAnalysis } from "../../src/analysis/service.js";
import { listAnalysisExecutions } from "../../src/analysis/store-executions.js";
import type { AnalysisConfig, AnalysisInput } from "../../src/analysis/types.js";
import { analysisResultJsonSchema } from "../../src/analysis/validation.js";
import type { RunBundle } from "../../src/run/bundle.js";
import { runDryRun } from "../../src/run/dry-run.js";
import { resolveRunPath } from "../../src/run/locate.js";
import { syntheticResult } from "./fixtures.js";

// Messages API wire fixtures under tests/fixtures/anthropic-messages/ (recorded from computer-use
// turns and adapted here for the documented Messages API analysis wire shape).
const capturedStrict = JSON.parse(
  readFileSync(
    new URL("../fixtures/anthropic-messages/closing-strict.json", import.meta.url),
    "utf8",
  ),
);
const capturedRefusal = JSON.parse(
  readFileSync(
    new URL("../fixtures/anthropic-messages/documented-refusal.json", import.meta.url),
    "utf8",
  ),
);
const capturedMaxTokens = JSON.parse(
  readFileSync(new URL("../fixtures/anthropic-messages/max-tokens.json", import.meta.url), "utf8"),
);

const request: AnalysisProviderRequest = {
  model: "claude-sonnet-5-6",
  instructions: "Review retained evidence only.",
  evidence: "Synthetic evidence.",
  images: [],
  schema: {
    type: "object",
    additionalProperties: false,
    properties: { summary: { type: "string" } },
    required: ["summary"],
  },
  maxOutputTokens: 8192,
  reasoningEffort: "high",
  timeoutMs: 1000,
};

const response = (body: unknown = capturedStrict, status = 200): Response =>
  new Response(JSON.stringify(body), { status });
const anthropic = (fetchFn: AnalysisFetch) =>
  createAnalysisProvider({ vendor: "anthropic", apiKey: "synthetic-ant-key", fetchFn });
const sent = (fetchFn: ReturnType<typeof vi.fn<AnalysisFetch>>) =>
  JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body));

function wire(mutate: (value: typeof capturedStrict) => void = () => {}) {
  const value = structuredClone(capturedStrict);
  mutate(value);
  return value;
}

const cleanup: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanup.length > 0) {
    await rm(cleanup.pop()!, { recursive: true, force: true });
  }
});

describe("the Anthropic analysis wire", () => {
  it("sends one stateless request to Messages API with key in x-api-key header and parses JSON output", async () => {
    const fetchFn = vi.fn<AnalysisFetch>(async () => response());
    const result = await anthropic(fetchFn)(request);
    expect(result.status).toBe("completed");
    expect(result.errorCode).toBeNull();
    expect(result.dispatched).toBe(true);
    expect(result.output).toMatchObject({
      summary: expect.stringContaining("The study task was not completed."),
    });
    // input_tokens (4) + cache_creation_input_tokens (8853) + cache_read_input_tokens (0) = 8857
    expect(result.usage).toEqual({
      input: 8857,
      output: 540,
      cacheWriteInput: 8853,
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(init.redirect).toBe("error");
    expect(init.headers["x-api-key"]).toBe("synthetic-ant-key");
    expect(init.headers["anthropic-version"]).toBe("2023-06-01");
    expect(init.body).not.toContain("synthetic-ant-key");
    expect(sent(fetchFn)).toEqual({
      model: "claude-sonnet-5-6",
      max_tokens: 8192,
      system: [{ type: "text", text: "Review retained evidence only." }],
      thinking: { type: "adaptive", display: "summarized" },
      output_config: {
        effort: "high",
        format: { type: "json_schema", schema: request.schema },
      },
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "Synthetic evidence." }],
        },
      ],
    });
  });

  it("sends base64 captures labelled by evidence key and strips maxItems, minLength, and maxLength into instructions", async () => {
    const fetchFn = vi.fn<AnalysisFetch>(async () => response());
    await anthropic(fetchFn)({
      ...request,
      images: [{ evidenceId: "e1", dataUrl: "data:image/webp;base64,c3ludGhldGlj" }],
      schema: {
        type: "object",
        properties: {
          ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20 },
          note: { type: "string", minLength: 1, maxLength: 200 },
        },
        required: ["ids", "note"],
      },
    });
    const body = sent(fetchFn);
    expect(body.system[0].text).toContain("ids maxItems <= 20");
    expect(body.system[0].text).toContain("note minLength >= 1");
    expect(body.system[0].text).toContain("note maxLength <= 200");
    expect(body.output_config.format.schema).toEqual({
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, minItems: 1 },
        note: { type: "string" },
      },
      required: ["ids", "note"],
    });
    expect(body.messages[0].content).toEqual([
      { type: "text", text: "Synthetic evidence." },
      { type: "text", text: '{"captureEvidenceId":"e1"}' },
      {
        type: "image",
        source: { type: "base64", media_type: "image/webp", data: "c3ludGhldGlj" },
      },
    ]);

    // Real production analysis schema must have zero unsupported length/item bounds on the wire.
    const fullFetch = vi.fn<AnalysisFetch>(async () => response());
    await anthropic(fullFetch)({ ...request, schema: analysisResultJsonSchema });
    const fullBody = sent(fullFetch);
    const forbiddenKeys: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (k === "maxItems" || k === "minLength" || k === "maxLength") forbiddenKeys.push(k);
          walk(v);
        }
      }
    };
    walk(fullBody.output_config.format.schema);
    expect(forbiddenKeys).toEqual([]);
    expect(fullBody.system[0].text).toContain("summary minLength >= 1");
    expect(fullBody.system[0].text).toContain("summary maxLength <= 4000");
  });
});

describe("Anthropic analysis wire failure and stop-reason handling", () => {
  it("maps refusal, max_tokens, and non-retryable model_context_window_exceeded while retaining usage", async () => {
    const refused = await anthropic(vi.fn<AnalysisFetch>(async () => response(capturedRefusal)))(
      request,
    );
    expect(refused).toEqual({
      status: "refused",
      output: null,
      usage: { input: 6376, output: 3, cachedInput: 6364 },
      dispatched: true,
      errorCode: "refusal",
    });

    const cutOff = await anthropic(vi.fn<AnalysisFetch>(async () => response(capturedMaxTokens)))(
      request,
    );
    expect(cutOff).toEqual({
      status: "incomplete",
      output: null,
      usage: { input: 6368, output: 64, cacheWriteInput: 6364 },
      dispatched: true,
      errorCode: "output_incomplete",
    });

    const contextLimit = wire((v) => {
      v.stop_reason = "model_context_window_exceeded";
    });
    const overContext = await anthropic(vi.fn<AnalysisFetch>(async () => response(contextLimit)))(
      request,
    );
    expect(overContext).toEqual({
      status: "failed",
      output: null,
      usage: { input: 8857, output: 540, cacheWriteInput: 8853 },
      dispatched: true,
      errorCode: "context_limit",
    });
  });

  it("rejects tool_use blocks, extra text blocks, malformed JSON, and unpriced usage tiers", async () => {
    const withToolUse = wire((v) => {
      v.content.push({ type: "tool_use", id: "toolu_1", name: "x", input: {} });
    });
    expect(
      await anthropic(vi.fn<AnalysisFetch>(async () => response(withToolUse)))(request),
    ).toMatchObject({ status: "failed", errorCode: "invalid_response", output: null });

    const withTwoTexts = wire((v) => {
      v.content.push({ type: "text", text: '{"summary":"extra"}' });
    });
    expect(
      await anthropic(vi.fn<AnalysisFetch>(async () => response(withTwoTexts)))(request),
    ).toMatchObject({ status: "failed", errorCode: "invalid_response", output: null });

    const badJson = wire((v) => {
      v.content[1].text = "{broken";
    });
    expect(
      await anthropic(vi.fn<AnalysisFetch>(async () => response(badJson)))(request),
    ).toMatchObject({ status: "failed", errorCode: "invalid_response", output: null });

    const nonGlobal = wire((v) => {
      v.usage.inference_geo = "us";
    });
    expect(
      (await anthropic(vi.fn<AnalysisFetch>(async () => response(nonGlobal)))(request)).usage,
    ).toBeNull();

    const oneHourCache = wire((v) => {
      v.usage.cache_creation.ephemeral_1h_input_tokens = 100;
    });
    expect(
      (await anthropic(vi.fn<AnalysisFetch>(async () => response(oneHourCache)))(request)).usage,
    ).toBeNull();
  });

  it("never retries HTTP errors and never leaks provider error prose", async () => {
    const fetchFn = vi.fn<AnalysisFetch>(async () =>
      response({ error: { type: "overloaded_error", message: "synthetic-private-payload" } }, 529),
    );
    const result = await anthropic(fetchFn)(request);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      status: "failed",
      output: null,
      usage: null,
      dispatched: true,
      errorCode: "provider_http_error",
      httpStatus: 529,
    });
  });
});

describe("end-to-end study analysis on Anthropic and image token sizing", () => {
  it("sizes gemini-helium and claude-sonnet-5-6 image tokens accurately", () => {
    const bytes = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
    bytes.writeUInt32BE(13, 8);
    bytes.write("IHDR", 12, "latin1");
    bytes.writeUInt32BE(1440, 16);
    bytes.writeUInt32BE(900, 20);
    const png1440 = `data:image/png;base64,${bytes.toString("base64")}`;

    expect(highDetailImageTokens("gemini-helium", png1440)).toBe(1120);
    expect(imageTokenCeiling("gemini-helium")).toBe(1120);
    // 1440/28 = 52, 900/28 = 33 -> 1716 visual tokens
    expect(highDetailImageTokens("claude-sonnet-5-6", png1440)).toBe(1716);
    expect(imageTokenCeiling("claude-sonnet-5-6")).toBe(4784);
  });

  it("saves a valid priced Anthropic analysis, execution receipt, and Observer-readable record", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-anthropic-analysis-"));
    cleanup.push(cwd);
    await cp(path.resolve("fixtures/minimal-app"), cwd, { recursive: true });
    await runDryRun({ cwd, dryRun: true, runId: "ant-flow" });
    const runRoot = path.join(cwd, ".humanish/runs/ant-flow");
    const bundle = JSON.parse(await readFile(path.join(runRoot, "run.json"), "utf8")) as RunBundle;
    bundle.mode = "live";
    bundle.streams[0]!.status = "complete";
    await writeFile(path.join(runRoot, "run.json"), JSON.stringify(bundle, null, 2) + "\n");
    await rm(path.join(runRoot, "status.json"), { force: true });
    const prepared = (await resolveRunPath(cwd, "ant-flow"))!;
    const input: AnalysisInput = await captureEvidence(
      prepared,
      await readFile(path.join(runRoot, "run.json")),
    );

    const reply = structuredClone(capturedStrict);
    reply.model = "claude-sonnet-5-6";
    reply.content[1].text = JSON.stringify(syntheticResult(input));
    const fetch = vi.fn<AnalysisFetch>(async () => new Response(JSON.stringify(reply)));

    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-synthetic");
    vi.stubEnv("OPENAI_API_KEY", "");
    const resolved = resolveAutomaticAnalysis({ provider: "anthropic", maxCostUsd: 5 });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || !resolved.config) return;
    expect(resolved.config).toMatchObject({
      provider: "anthropic",
      model: "claude-sonnet-5-6",
      maxCostUsd: 5,
    });

    const result = await analyzeRun(cwd, "ant-flow", { config: resolved.config }, { fetch });
    expect(result).toMatchObject({ ok: true, status: "partial" });

    const saved = await showAnalysis(cwd, "ant-flow");
    expect(saved.state).toBe("ready");
    expect(saved.analysis).toMatchObject({
      provider: "anthropic",
      config: { provider: "anthropic", model: "claude-sonnet-5-6" },
      usage: { inputTokens: 8857, outputTokens: 540, cacheWriteInputTokens: 8853 },
    });
    expect(saved.analysis?.usage.estimatedCostUsd).toBeGreaterThan(0);

    const executions = await listAnalysisExecutions(prepared);
    expect(executions.receipts).toMatchObject([{ provider: "anthropic" }]);

    // Live admission with enforceWorstCaseCap refuses before dispatch when worstCase > maxCostUsd
    // even if expected cost fits the cap.
    const dryCheck = await analyzeRun(cwd, "ant-flow", {
      config: {
        provider: "openai",
        model: "gpt-6.1-sol",
        question: null,
        maxCostUsd: 5,
        timeoutMs: 60_000,
        maxOutputTokens: 32_768,
      },
      dryRun: true,
    });
    expect(dryCheck.ok).toBe(true);
    const expected = dryCheck.admission!.estimatedCostUsd!;
    const worstCase = dryCheck.admission!.worstCaseCostUsd!;
    expect(worstCase).toBeGreaterThan(expected * 1.25);
    const tightCap = Number(((expected * 1.25 + worstCase) / 2).toFixed(6));
    const tightFetch = vi.fn<AnalysisFetch>(async () => new Response("{}"));
    const refused = await analyzeRun(
      cwd,
      "ant-flow",
      {
        config: {
          provider: "openai",
          model: "gpt-6.1-sol",
          question: null,
          maxCostUsd: tightCap,
          timeoutMs: 60_000,
          maxOutputTokens: 32_768,
        },
        enforceWorstCaseCap: true,
      },
      { apiKey: "sk-synthetic", fetch: tightFetch },
    );
    expect(refused).toMatchObject({
      ok: false,
      admission: { allowed: false, error: "analysis_cost_limit_exceeded" },
      error: { code: "analysis_cost_limit_exceeded" },
    });
    expect(tightFetch).not.toHaveBeenCalled();
  });

  it("records AUTOMATIC_ANALYSIS_ANTHROPIC_KEY_MISSING when automatic Anthropic analysis lacks a key", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-anthropic-skip-"));
    cleanup.push(cwd);
    await cp(path.resolve("fixtures/minimal-app"), cwd, { recursive: true });
    await runDryRun({ cwd, dryRun: true, runId: "ant-skip" });
    const runRoot = path.join(cwd, ".humanish/runs/ant-skip");
    const bundle = JSON.parse(await readFile(path.join(runRoot, "run.json"), "utf8")) as RunBundle;
    bundle.mode = "live";
    bundle.streams[0]!.status = "complete";
    await writeFile(path.join(runRoot, "run.json"), JSON.stringify(bundle, null, 2) + "\n");
    await rm(path.join(runRoot, "status.json"), { force: true });

    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "sk-openai-only");
    const config: AnalysisConfig = {
      provider: "anthropic",
      model: "claude-sonnet-5-6",
      question: null,
      maxCostUsd: 5,
      timeoutMs: 1000,
      maxOutputTokens: 8192,
    };
    const outcome = await runAutomaticAnalysis(cwd, "ant-skip", config, {});
    expect(outcome).toMatchObject({
      state: "skipped",
      reason: "AUTOMATIC_ANALYSIS_ANTHROPIC_KEY_MISSING",
    });
  });
});
