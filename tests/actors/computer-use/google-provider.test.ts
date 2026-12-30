import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runCuaActorSession } from "../../../src/actors/computer-use/actor.js";
import {
  createGeminiComputerUseProvider,
  scrubGeminiUrl,
  trimOldScreenshots,
  type GeminiComputerUseProviderOptions,
} from "../../../src/actors/computer-use/google-provider.js";
import { screenJpeg } from "../../../src/actors/computer-use/screen-jpeg.js";
import type { CuaAction, CuaTurnRequest } from "../../../src/actors/computer-use/loop.js";
import type { FetchLike } from "../../../src/actors/computer-use/provider-http.js";
import { estimateActorCost } from "../../../src/run/pricing.js";

type Json = Record<string, unknown>;
type Answer = { status: number; body: Json; retryAfter?: string } | Error;

function tinyPng(fill = 40): Buffer {
  const png = new PNG({ width: 8, height: 8 });
  png.data.fill(fill);
  return PNG.sync.write(png);
}

const FRAME_A = tinyPng(40);
const FRAME_B = tinyPng(120);

function scripted(answers: Answer[], options: Partial<GeminiComputerUseProviderOptions> = {}) {
  const sent: Array<{ url: string; headers: Record<string, string>; body: Json }> = [];
  const delays: number[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) as Json });
    const answer = answers[sent.length - 1] ?? answers.at(-1)!;
    if (answer instanceof Error) throw answer;
    return {
      ok: answer.status === 200,
      status: answer.status,
      headers: { get: (name) => (name === "retry-after" ? (answer.retryAfter ?? null) : null) },
      text: async () => JSON.stringify(answer.body),
      json: async () => answer.body,
    };
  };
  const provider = createGeminiComputerUseProvider({
    apiKey: "AIza-synthetic-key",
    fetchFn,
    delayFn: async (ms) => {
      delays.push(ms);
    },
    env: {},
    ...options,
  });
  return { provider, sent, delays };
}

function clickReply(id = "c1", decision?: string): Answer {
  return {
    status: 200,
    body: {
      candidates: [
        {
          finishReason: "STOP",
          content: {
            role: "model",
            parts: [
              {
                functionCall: {
                  id,
                  name: "click",
                  args: {
                    x: 500,
                    y: 500,
                    ...(decision === undefined
                      ? {}
                      : { safety_decision: { decision, explanation: "Safety decision." } }),
                  },
                },
                thoughtSignature: "opaque_sig_secret_shape",
              },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 50, totalTokenCount: 1050 },
    },
  };
}

function textReply(text: string): Answer {
  return {
    status: 200,
    body: {
      candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 40, totalTokenCount: 1240 },
    },
  };
}

const request: CuaTurnRequest = {
  instructions: "Complete the synthetic flow.",
  observation: { screenshot: FRAME_A, url: "http://127.0.0.1:4411/", stateSignature: "s1" },
};
const signal = new AbortController().signal;
const persona = { id: "synthetic", traitsApplied: [], promptDigest: "synthetic" };

describe("the Google Gemini computer-use provider", () => {
  it("authenticates with x-goog-api-key and sends default model, effort and output limit", async () => {
    const { provider, sent } = scripted([clickReply()]);
    await provider.nextTurn(request, signal);
    expect(sent[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent",
    );
    expect(sent[0]!.headers).toEqual({
      "x-goog-api-key": "AIza-synthetic-key",
      "Content-Type": "application/json",
    });
    expect(provider.modelSettings).toEqual({ reasoningEffort: "low", maxOutputTokens: 8192 });
    expect(sent[0]!.body).toMatchObject({
      tools: [
        {
          computerUse: {
            environment: "ENVIRONMENT_BROWSER",
            excludedPredefinedFunctions: ["navigate", "key_down", "key_up"],
          },
        },
      ],
      generationConfig: {
        maxOutputTokens: 8192,
        thinkingConfig: { thinkingLevel: "LOW", includeThoughts: true },
      },
    });
  });

  it("refuses effort levels a Gemini model does not document", () => {
    expect(() => scripted([], { reasoningEffort: "max" })).toThrow(/no Google Gemini equivalent/);
    expect(() => scripted([], { model: "gemini-4-neon", reasoningEffort: "minimal" })).toThrow(
      /no Google Gemini equivalent for gemini-4-neon/,
    );
  });

  it("retries 429 and 503 with Retry-After and backoff, and respects singleDispatch", async () => {
    const { provider, sent, delays } = scripted([
      { status: 429, body: { error: { status: "RESOURCE_EXHAUSTED" } }, retryAfter: "3" },
      { status: 503, body: { error: { status: "UNAVAILABLE" } } },
      textReply("Finished."),
    ]);
    const turn = await provider.nextTurn(request, signal);
    expect(sent).toHaveLength(3);
    expect(delays).toEqual([3000, 400]);
    expect(turn.done).toBe(true);

    const once = scripted(
      [{ status: 503, body: { error: { status: "UNAVAILABLE" } } }, textReply("Done")],
      { singleDispatch: true },
    );
    await expect(once.provider.nextTurn(request, signal)).rejects.toThrow(
      /^Google Gemini 503 UNAVAILABLE$/,
    );
    expect(once.sent).toHaveLength(1);
  });

  it("calls spend.beforeResend on a network retry and marks usage incomplete without a gate", async () => {
    const beforeResend = vi.fn();
    const gated = scripted([new TypeError("network down"), textReply("Done")]);
    await gated.provider.nextTurn(request, signal, { beforeResend });
    expect(beforeResend).toHaveBeenCalledTimes(1);
    expect(gated.provider.interactionUsageIncomplete).toBe(false);

    const ungated = scripted([new TypeError("network down"), textReply("Done")]);
    await ungated.provider.nextTurn(request, signal);
    expect(ungated.provider.interactionUsageIncomplete).toBe(true);
  });
});

describe("Google Gemini safety, URL scrubbing and batch halt invariants", () => {
  it("scrubs queries, fragments, credentials, reset tokens and encoded emails before sending", async () => {
    expect(scrubGeminiUrl("https://user:pass@127.0.0.1:4411/callback?code=secret#frag")).toBe(
      "https://127.0.0.1:4411/callback",
    );
    expect(scrubGeminiUrl("https://127.0.0.1:4411/reset/a1b2c3d4e5f6g7h8i9")).toBe(
      "https://127.0.0.1:4411/reset/[REDACTED_URL_PART]",
    );
    expect(scrubGeminiUrl("https://127.0.0.1:4411/users/%61%64%6d%69%6e%40example.test")).toBe(
      "https://127.0.0.1:4411/users/[REDACTED_URL_PART]",
    );
    expect(scrubGeminiUrl("javascript:alert(1)")).toBe("about:blank");

    const { provider, sent } = scripted([clickReply("c1"), textReply("Done")]);
    await provider.nextTurn(request, signal);
    await provider.nextTurn(
      {
        instructions: request.instructions,
        observation: {
          screenshot: FRAME_A,
          url: "https://user:secret@127.0.0.1:4411/auth?code=oauth123#token=xyz",
          stateSignature: "s2",
        },
        previousExecution: { actions: [{ index: 0, status: "completed" }] },
      },
      signal,
    );
    const serialized = JSON.stringify(sent[1]!.body);
    expect(serialized).toContain("https://127.0.0.1:4411/auth");
    expect(serialized).not.toContain("oauth123");
    expect(serialized).not.toContain("token=xyz");
    expect(serialized).not.toContain("user:secret");
  });

  it("refuses blocked Gemini actions without executing any desktop command", async () => {
    const { provider } = scripted([clickReply("c_blocked", "blocked")]);
    const dispatched: CuaAction[] = [];
    const result = await runCuaActorSession({
      instructions: "Test.",
      persona,
      timeoutMs: 10_000,
      provider,
      executor: {
        observe: async () => ({ screenshot: FRAME_A, stateSignature: "s1" }),
        execute: async (action) => {
          dispatched.push(action);
        },
      },
    });
    expect(dispatched).toEqual([]);
    expect(result.trace.stopCause).toBe("provider_refused_prompt");
  });
});

describe("Google Gemini batch safety and halt behavior", () => {
  it("blocks batch execution when only a subset of safety checks are acknowledged", async () => {
    const twoChecks: Answer = {
      status: 200,
      body: {
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "c1",
                    name: "click_at",
                    args: {
                      x: 100,
                      y: 100,
                      safety_decision: { decision: "require_confirmation", explanation: "First." },
                    },
                  },
                },
                {
                  functionCall: {
                    id: "c2",
                    name: "click_at",
                    args: {
                      x: 200,
                      y: 200,
                      safety_decision: { decision: "require_confirmation", explanation: "Second." },
                    },
                  },
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 30, totalTokenCount: 530 },
      },
    };
    const { provider } = scripted([twoChecks, textReply("Done")]);
    const dispatched: CuaAction[] = [];
    const result = await runCuaActorSession({
      instructions: "Test.",
      persona,
      timeoutMs: 10_000,
      provider,
      acknowledgeSafetyChecks: (checks) => [checks[0]!],
      executor: {
        observe: async () => ({ screenshot: FRAME_A, stateSignature: "s1" }),
        execute: async (action) => {
          dispatched.push(action);
        },
      },
    });
    expect(dispatched).toEqual([]);
    expect(result.completionReason).toBe("blocked_approval");

    // Mutating the callback input array to empty must still block execution.
    const mutating = scripted([clickReply("c_mut", "require_confirmation"), textReply("Done")]);
    const mutDispatched: CuaAction[] = [];
    const mutResult = await runCuaActorSession({
      instructions: "Test.",
      persona,
      timeoutMs: 10_000,
      provider: mutating.provider,
      acknowledgeSafetyChecks: (checks) => {
        checks.length = 0;
        return checks;
      },
      executor: {
        observe: async () => ({ screenshot: FRAME_A, stateSignature: "s1" }),
        execute: async (action) => {
          mutDispatched.push(action);
        },
      },
    });
    expect(mutDispatched).toEqual([]);
    expect(mutResult.completionReason).toBe("blocked_approval");

    // Positive acknowledgement sends boolean true on the wire.
    const approved = scripted([clickReply("c_ok", "require_confirmation"), textReply("Done")]);
    await runCuaActorSession({
      instructions: "Test.",
      persona,
      timeoutMs: 10_000,
      provider: approved.provider,
      acknowledgeSafetyChecks: (checks) => checks,
      executor: {
        observe: async () => ({ screenshot: FRAME_A, stateSignature: "s1" }),
        execute: async () => undefined,
      },
    });
    const ackPart = (
      approved.sent[1]!.body.contents as Array<{
        parts: Array<{ functionResponse?: { response?: Record<string, unknown> } }>;
      }>
    ).at(-1)!.parts[0]!.functionResponse!.response!;
    expect(ackPart.safety_acknowledgement).toBe(true);
  });
});

describe("Google Gemini batch halt behavior", () => {
  it("halts type_text_at after a failed focus click so clear/type/Enter never run", async () => {
    const typeReply: Answer = {
      status: 200,
      body: {
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "c_type",
                    name: "type_text_at",
                    args: {
                      x: 200,
                      y: 300,
                      clear_before_typing: true,
                      text: "replacement",
                      press_enter: true,
                    },
                  },
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 30, totalTokenCount: 530 },
      },
    };
    const { provider, sent } = scripted([typeReply, textReply("Stopped after click failure.")]);
    const dispatched: CuaAction["kind"][] = [];
    await runCuaActorSession({
      instructions: "Test.",
      persona,
      timeoutMs: 10_000,
      provider,
      executor: {
        observe: async () => ({ screenshot: FRAME_A, stateSignature: `s-${dispatched.length}` }),
        execute: async (action) => {
          dispatched.push(action.kind);
          if (dispatched.length === 1) {
            throw Object.assign(new Error("click failed"), {
              name: "CommandExitError",
              exitCode: 1,
            });
          }
        },
      },
    });
    expect(dispatched).toEqual(["click"]);
    const nextTurnBody = JSON.stringify(sent[1]!.body);
    expect(nextTurnBody).toContain("desktop command failed");
    expect(nextTurnBody).toContain("inlineData");
  });
});

describe("Google Gemini spend safety", () => {
  it("stops capped sessions on missing output counts and flags non-standard service tiers", async () => {
    const partialUsage: Answer = {
      status: 200,
      body: {
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [{ functionCall: { id: "c1", name: "click", args: { x: 100, y: 100 } } }],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 500 },
      },
    };
    const { provider, sent } = scripted([partialUsage, textReply("Should not be requested")]);
    const result = await runCuaActorSession({
      instructions: "Test.",
      persona,
      timeoutMs: 10_000,
      provider,
      maxUsd: 1,
      estimateTurnCostUsd: (usage) => estimateActorCost(usage, "gemini-helium").estimatedCostUsd,
      requireReportedUsageForSpendCap: true,
      executor: {
        observe: async () => ({ screenshot: FRAME_A, stateSignature: "s1" }),
        execute: async () => undefined,
      },
    });
    expect(sent).toHaveLength(1);
    expect(result.trace.stopCause).toBe("usage_unreported");

    const nonStandard = scripted([
      {
        status: 200,
        body: {
          serviceTier: "priority",
          candidates: [
            { finishReason: "STOP", content: { role: "model", parts: [{ text: "Done." }] } },
          ],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
        },
      },
    ]);
    const turn = await nonStandard.provider.nextTurn(request, signal);
    expect(nonStandard.provider.interactionUsageIncomplete).toBe(true);
    expect(turn.notices?.[0]?.title).toBe("participant usage outside the rate table");

    // Scheduled capped session stops after unpriced priority tier instead of continuing.
    const scheduled = scripted([
      {
        status: 200,
        body: {
          serviceTier: "priority",
          candidates: [
            { finishReason: "STOP", content: { role: "model", parts: [{ text: "Done early." }] } },
          ],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
        },
      },
      textReply("Should not be requested"),
    ]);
    const schedResult = await runCuaActorSession({
      instructions: "Test.",
      persona,
      timeoutMs: 60_000,
      now: () => 1_700_000_000_000,
      clock: { end: { atMs: 1_700_000_600_000, windDownMs: 60_000, kind: "scheduled_end" } },
      provider: scheduled.provider,
      maxUsd: 1,
      estimateTurnCostUsd: (usage) => estimateActorCost(usage, "gemini-helium").estimatedCostUsd,
      executor: {
        observe: async () => ({ screenshot: FRAME_A, stateSignature: "s1" }),
        execute: async () => undefined,
      },
    });
    expect(scheduled.sent).toHaveLength(1);
    expect(schedResult.trace.stopCause).toBe("usage_unreported");

    // Uncapped session with missing usageMetadata still marks interactionUsageIncomplete.
    const uncappedMissing = scripted([
      {
        status: 200,
        body: {
          candidates: [
            { finishReason: "STOP", content: { role: "model", parts: [{ text: "Done." }] } },
          ],
        },
      },
    ]);
    const uncappedResult = await runCuaActorSession({
      instructions: "Test.",
      persona,
      timeoutMs: 10_000,
      provider: uncappedMissing.provider,
      executor: {
        observe: async () => ({ screenshot: FRAME_A, stateSignature: "s1" }),
        execute: async () => undefined,
      },
    });
    expect(uncappedResult.trace.interactionUsageIncomplete).toBe(true);
  });
});

describe("Google Gemini history trimming, closing and wire capture", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("trims older screenshots in memory and wire payloads, attaches frames and strips signatures", async () => {
    const turns = Array.from({ length: 4 }, (_, index) => ({
      role: "user",
      parts: [
        {
          functionResponse: {
            id: `c${index}`,
            name: "click",
            response: { url: "http://127.0.0.1/" },
            parts: [{ inlineData: { mimeType: "image/jpeg", data: `img_${index}` } }],
          },
        },
      ],
    }));
    const trimmed = trimOldScreenshots(turns, 2) as Array<{
      parts: Array<{ functionResponse: { parts?: unknown[] } }>;
    }>;
    expect(trimmed[0]!.parts[0]!.functionResponse.parts).toBeUndefined();
    expect(trimmed[2]!.parts[0]!.functionResponse.parts).toHaveLength(1);

    dir = mkdtempSync(join(tmpdir(), "humanish-gemini-capture-"));
    const answers = Array.from({ length: 12 }, (_, idx) => clickReply(`c_${idx}`));
    const { provider, sent } = scripted(answers, {
      env: { HUMANISH_CUA_WIRE_CAPTURE_DIR: dir },
    });
    for (let i = 0; i < 12; i += 1) {
      await provider.nextTurn(
        {
          ...request,
          observation: { screenshot: i % 2 === 0 ? FRAME_A : FRAME_B, stateSignature: `s-${i}` },
          ...(i === 0
            ? {}
            : { previousExecution: { actions: [{ index: 0, status: "completed" }] } }),
        },
        signal,
      );
    }
    expect(provider.conversation?.requests.at(-1)?.carriedScreenshots).toBeLessThanOrEqual(10);
    expect(sent).toHaveLength(12);
    expect(readdirSync(dir)).toHaveLength(12);
    const captured = readFileSync(join(dir, "wire-001.json"), "utf8");
    expect(captured).not.toContain("opaque_sig_secret_shape");
    expect(captured).toContain("<signature removed>");
  });

  it("retries malformed closing JSON with strict schema and toolConfig mode `NONE`", async () => {
    const validReport = JSON.stringify({
      summary: "The checkout flow finished cleanly.",
      frictionReports: [],
      impressions: [],
    });
    const { provider, sent } = scripted([
      clickReply("c1"),
      textReply("Not JSON at all"),
      textReply(validReport),
    ]);
    await provider.nextTurn(request, signal);
    const firstClosing = await provider.debrief!(
      { ...request, previousExecution: { actions: [{ index: 0, status: "completed" }] } },
      signal,
    );
    expect(firstClosing.closingRetry).toBe(true);
    expect(sent[1]!.body.toolConfig).toEqual({ functionCallingConfig: { mode: "NONE" } });
    expect((sent[1]!.body.generationConfig as Json).responseMimeType).toBeUndefined();

    const strictClosing = await provider.debrief!(request, signal);
    expect(strictClosing.closingReport?.summary).toBe("The checkout flow finished cleanly.");
    expect((sent[2]!.body.generationConfig as Json).responseMimeType).toBe("application/json");
    expect((await screenJpeg(FRAME_A)).length).toBeGreaterThan(0);
  });
});
