import { describe, expect, it } from "vitest";
import { PNG } from "pngjs";

import {
  GEMINI_EXCLUDED_FUNCTIONS,
  buildGeminiRequestBody,
  denormalizeCoord,
  forGeminiCapture,
  frameDimensions,
  geminiActionToCua,
  geminiEffortOf,
  parseGeminiResponse,
} from "../../../src/actors/computer-use/google-wire.js";
import { screenJpeg } from "../../../src/actors/computer-use/screen-jpeg.js";
import { estimateActorCost } from "../../../src/run/pricing.js";
import { parseStudy } from "../../../src/study/config.js";
import { STUDY_SCHEMA } from "../../../src/study/types.js";

describe("google-wire Gemini 4 computer-use mapping", () => {
  it("denormalizes 0..999 coordinates to viewport pixels and clamps out-of-range values", () => {
    expect(denormalizeCoord(0, 1440)).toBe(0);
    expect(denormalizeCoord(500, 1440)).toBe(720);
    expect(denormalizeCoord(500, 900)).toBe(450);
    expect(denormalizeCoord(999, 1440)).toBe(1439);
    expect(denormalizeCoord(1500, 1440)).toBe(1439);
    expect(denormalizeCoord(-10, 1440)).toBe(0);
    expect(denormalizeCoord("bad", 1440)).toBe(0);
  });

  it("reads frame dimensions from PNG and JPEG buffers and falls back for unknown bytes", async () => {
    const png = PNG.sync.write(new PNG({ width: 320, height: 200 }));
    const jpeg = await screenJpeg(png);
    expect(frameDimensions(png)).toEqual({ width: 320, height: 200 });
    expect(frameDimensions(jpeg)).toEqual({ width: 320, height: 200 });
    expect(frameDimensions(Buffer.from("not-an-image"))).toEqual({ width: 1440, height: 900 });
  });

  it("maps valid Gemini 4 computer_use actions (prefixed or bare) to CuaAction", () => {
    expect(
      geminiActionToCua("click", { x: 500, y: 250, intent: "press button" }, 1440, 900),
    ).toEqual({ actions: [{ kind: "click", x: 720, y: 225, button: "left" }] });
    expect(geminiActionToCua("right_click_at", { x: 500, y: 500 }, 1000, 1000)).toEqual({
      actions: [{ kind: "click", x: 500, y: 500, button: "right" }],
    });
    expect(
      geminiActionToCua(
        "web_agent_api:type",
        { x: 100, y: 200, clear_before_typing: true, text: "hello", press_enter: true },
        1000,
        1000,
      ),
    ).toEqual({
      actions: [
        { kind: "click", x: 100, y: 200, button: "left" },
        { kind: "keypress", keys: ["Control", "a"] },
        { kind: "keypress", keys: ["Backspace"] },
        { kind: "type", text: "hello" },
        { kind: "keypress", keys: ["Enter"] },
      ],
    });
    expect(geminiActionToCua("scroll_document", { direction: "down" }, 1440, 900)).toEqual({
      actions: [{ kind: "scroll", x: 720, y: 450, dx: 0, dy: 300 }],
    });
    expect(
      geminiActionToCua(
        "drag_and_drop",
        { start_x: 100, start_y: 200, destination_x: 400, destination_y: 600 },
        1000,
        1000,
      ),
    ).toEqual({
      actions: [
        {
          kind: "drag",
          path: [
            { x: 100, y: 200 },
            { x: 400, y: 600 },
          ],
        },
      ],
    });
    expect(geminiActionToCua("key_combination", { keys: "Control+Shift+A" }, 1000, 1000)).toEqual({
      actions: [{ kind: "keypress", keys: ["Control", "Shift", "A"] }],
    });
    expect(geminiActionToCua("hotkey", { keys: "Control++" }, 1000, 1000)).toEqual({
      actions: [{ kind: "keypress", keys: ["Control", "+"] }],
    });
    expect(geminiActionToCua("wait_5_seconds", {}, 1000, 1000)).toEqual({
      actions: [{ kind: "wait", ms: 5000 }],
    });
    expect(geminiActionToCua("take_screenshot", {}, 1000, 1000)).toEqual({
      actions: [{ kind: "screenshot" }],
    });
    expect(geminiActionToCua("go_back", {}, 1000, 1000)).toEqual({
      actions: [{ kind: "keypress", keys: ["Alt", "ArrowLeft"] }],
    });
  });

  it("rejects malformed, disabled and unsupported actions instead of fabricating commands", () => {
    expect(geminiActionToCua("click_at", {}, 1000, 1000)).toEqual({
      rejected: expect.stringMatching(/finite numeric x and y/),
    });
    expect(
      geminiActionToCua("type_text_at", { clear_before_typing: true, text: "hi" }, 1000, 1000),
    ).toEqual({ rejected: expect.stringMatching(/finite numeric x and y/) });
    expect(geminiActionToCua("type", { clear_before_typing: true }, 1000, 1000)).toEqual({
      rejected: expect.stringMatching(/string text/),
    });
    expect(geminiActionToCua("drag_and_drop", { start_x: 10 }, 1000, 1000)).toEqual({
      rejected: expect.stringMatching(/start and destination/),
    });
    expect(geminiActionToCua("navigate", { url: "https://example.test" }, 1000, 1000)).toEqual({
      rejected: expect.stringMatching(/disabled/),
    });
    expect(geminiActionToCua("search", { query: "test" }, 1000, 1000)).toEqual({
      rejected: expect.stringMatching(/disabled/),
    });
    expect(geminiActionToCua("key_down", { key: "Shift" }, 1000, 1000)).toEqual({
      rejected: expect.stringMatching(/not supported/),
    });
    expect(geminiActionToCua("key_up", { key: "Shift" }, 1000, 1000)).toEqual({
      rejected: expect.stringMatching(/not supported/),
    });
    expect(geminiActionToCua("invented_tool", {}, 1000, 1000)).toEqual({
      rejected: expect.stringMatching(/Unknown computer-use action/),
    });
  });
});

describe("google-wire Gemini 4 response parsing", () => {
  it("parses valid responses preserving thoughtSignature, usageMetadata and cache writes", () => {
    const raw = {
      candidates: [
        {
          finishReason: "STOP",
          content: {
            role: "model",
            parts: [
              { text: "Thinking about center click", thought: true },
              {
                functionCall: {
                  id: "call_1",
                  name: "click",
                  args: { x: 500, y: 500, intent: "Click center" },
                },
                thoughtSignature: "sig_opaque_abc",
              },
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 5000,
        candidatesTokenCount: 40,
        thoughtsTokenCount: 60,
        cachedContentTokenCount: 3000,
        cachedContentWriteTokenCount: 500,
        totalTokenCount: 5100,
      },
    };
    const parsed = parseGeminiResponse(raw, 1440, 900);
    expect(parsed.turn.done).toBe(false);
    expect(parsed.turn.actions).toEqual([{ kind: "click", x: 720, y: 450, button: "left" }]);
    expect(parsed.turn.reasoning).toBe("Thinking about center click");
    expect(parsed.turn.usage).toEqual({
      input: 5000,
      output: 100,
      cachedInput: 3000,
      cacheWriteInput: 500,
    });
    expect(parsed.modelContent).toEqual(raw.candidates[0]!.content);

    const sanitized = forGeminiCapture(raw) as typeof raw;
    expect(sanitized.candidates[0]!.content.parts[1]!.thoughtSignature).toBe("<signature removed>");
  });

  it("rejects missing output counts, bad cache bounds, and flags non-standard tiers", () => {
    const missingOutput = parseGeminiResponse(
      {
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [{ functionCall: { name: "click", args: { x: 100, y: 100 } } }],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 1000 },
      },
      1440,
      900,
    );
    expect(missingOutput.turn.usage).toBeUndefined();

    const cachedExceedsPrompt = parseGeminiResponse(
      {
        candidates: [
          { finishReason: "STOP", content: { role: "model", parts: [{ text: "Done." }] } },
        ],
        usageMetadata: {
          promptTokenCount: 100,
          toolUsePromptTokenCount: 200,
          candidatesTokenCount: 20,
          cachedContentTokenCount: 150,
          totalTokenCount: 320,
        },
      },
      1440,
      900,
    );
    expect(cachedExceedsPrompt.turn.usage).toBeUndefined();

    const nonStandardTier = parseGeminiResponse(
      {
        serviceTier: "priority",
        candidates: [
          { finishReason: "STOP", content: { role: "model", parts: [{ text: "Done." }] } },
        ],
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 20,
          totalTokenCount: 120,
        },
      },
      1440,
      900,
    );
    expect(nonStandardTier.unpricedReason).toMatch(/Gemini tier "priority"/);

    for (const stdTier of ["standard", "unspecified", "SERVICE_TIER_UNSPECIFIED"]) {
      const okTier = parseGeminiResponse(
        {
          serviceTier: stdTier,
          candidates: [
            { finishReason: "STOP", content: { role: "model", parts: [{ text: "Done." }] } },
          ],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
        },
        1440,
        900,
      );
      expect(okTier.unpricedReason).toBeUndefined();
    }
  });
});

describe("google-wire Gemini 4 interruptions and safety decisions", () => {
  it("marks empty, missing-finish, thought-only and policy-blocked replies as interrupted", () => {
    expect(parseGeminiResponse({ candidates: [] }, 1440, 900).turn).toMatchObject({
      done: false,
      interruption: "unexpected_status",
    });
    expect(
      parseGeminiResponse(
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ functionCall: { name: "click", args: { x: 50, y: 50 } } }],
              },
            },
          ],
        },
        1440,
        900,
      ).turn,
    ).toMatchObject({ done: false, interruption: "unexpected_status", actions: [] });
    expect(
      parseGeminiResponse(
        {
          candidates: [
            {
              finishReason: "STOP",
              content: { role: "model", parts: [{ thought: true, text: "hmm" }] },
            },
          ],
        },
        1440,
        900,
      ).turn,
    ).toMatchObject({ done: false, interruption: "incomplete" });
    expect(
      parseGeminiResponse({ promptFeedback: { blockReason: "SAFETY" } }, 1440, 900).turn,
    ).toMatchObject({ done: false, interruption: "refused", refusalCategory: "SAFETY" });
    expect(
      parseGeminiResponse(
        { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [] } }] },
        1440,
        900,
      ).turn,
    ).toMatchObject({ done: false, interruption: "output_limit" });
    expect(
      parseGeminiResponse({ candidates: [{ finishReason: "SAFETY" }] }, 1440, 900).turn,
    ).toMatchObject({ done: false, interruption: "refused", refusalCategory: "SAFETY" });
    expect(
      parseGeminiResponse({ candidates: [{ finishReason: "MAX_TOKENS" }] }, 1440, 900).turn,
    ).toMatchObject({ done: false, interruption: "output_limit" });
  });

  it("halts blocked or unknown safety_decision values and requires confirmation for require_confirmation", () => {
    const blocked = parseGeminiResponse(
      {
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "fc_block",
                    name: "click_at",
                    args: {
                      x: 50,
                      y: 20,
                      safety_decision: { decision: "blocked", explanation: "Disallowed." },
                    },
                  },
                },
              ],
            },
          },
        ],
      },
      1000,
      1000,
    );
    expect(blocked.turn).toMatchObject({
      done: false,
      interruption: "refused",
      refusalCategory: "blocked",
      actions: [],
      pendingSafetyChecks: [],
    });
    expect(blocked.calls).toEqual([]);

    const confirm = parseGeminiResponse(
      {
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "fc_pay",
                    name: "click_at",
                    args: {
                      x: 500,
                      y: 500,
                      safety_decision: {
                        decision: "require_confirmation",
                        explanation: "Confirm checkout action.",
                      },
                    },
                  },
                },
              ],
            },
          },
        ],
      },
      1000,
      1000,
    );
    expect(confirm.turn.pendingSafetyChecks).toEqual([
      { id: "fc_pay", code: "require_confirmation", message: "Confirm checkout action." },
    ]);
    expect(confirm.calls[0]?.safetyCheckId).toBe("fc_pay");
  });
});

describe("google-wire Gemini 4 malformed and duplicate safety decisions", () => {
  it("halts malformed string safety_decision and deduplicates colliding check ids", () => {
    const malformedSafety = parseGeminiResponse(
      {
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "fc_bad",
                    name: "click_at",
                    args: { x: 100, y: 100, safety_decision: "blocked" },
                  },
                },
              ],
            },
          },
        ],
      },
      1000,
      1000,
    );
    expect(malformedSafety.turn).toMatchObject({
      done: false,
      interruption: "refused",
      refusalCategory: "blocked",
      actions: [],
    });

    const dupIds = parseGeminiResponse(
      {
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "dup",
                    name: "click_at",
                    args: { x: 10, y: 10, safety_decision: { decision: "require_confirmation" } },
                  },
                },
                {
                  functionCall: {
                    id: "dup",
                    name: "click_at",
                    args: { x: 20, y: 20, safety_decision: { decision: "require_confirmation" } },
                  },
                },
              ],
            },
          },
        ],
      },
      1000,
      1000,
    );
    expect(dupIds.turn.pendingSafetyChecks.map((c) => c.id)).toEqual(["dup", "dup_2"]);
  });
});

describe("google-wire request bodies, efforts and frontier model planning", () => {
  it("excludes navigate and search and builds interactive and closing request bodies", () => {
    const interactive = buildGeminiRequestBody(
      { model: "gemini-helium", effort: "low", maxOutputTokens: 8192 },
      "Explore the app.",
      [{ role: "user", parts: [{ text: "go" }] }],
    );
    expect(interactive.tools).toEqual([
      {
        computerUse: {
          environment: "ENVIRONMENT_BROWSER",
          excludedPredefinedFunctions: [...GEMINI_EXCLUDED_FUNCTIONS],
        },
      },
    ]);
    expect(interactive.toolConfig).toBeUndefined();

    const closing = buildGeminiRequestBody(
      { model: "gemini-helium", effort: "low", maxOutputTokens: 8192 },
      "Explore the app.",
      [{ role: "user", parts: [{ text: "go" }] }],
      {
        schema: {
          type: "object",
          properties: { items: { type: "array", maxItems: 6, items: { type: "string" } } },
        },
      },
    );
    expect(closing.toolConfig).toEqual({ functionCallingConfig: { mode: "NONE" } });
    expect(closing.generationConfig).toMatchObject({
      maxOutputTokens: 4096,
      responseMimeType: "application/json",
      responseJsonSchema: {
        type: "object",
        properties: { items: { type: "array", items: { type: "string" } } },
      },
    });
  });

  it("enforces per-model Gemini thinking levels including xhigh", () => {
    expect(geminiEffortOf("xhigh", "gemini-4-neon")).toBe("xhigh");
    expect(geminiEffortOf("minimal", "gemini-helium")).toBe("minimal");
    expect(() => geminiEffortOf("minimal", "gemini-4-neon")).toThrow(
      /no Google Gemini equivalent for gemini-4-neon/,
    );
    expect(() => geminiEffortOf("max", "gemini-helium")).toThrow(
      /no Google Gemini equivalent for gemini-helium/,
    );
  });

  it("accepts Dec-2026 frontier models and ultrafast serviceTier in study planning and pricing", () => {
    const base = {
      schema: STUDY_SCHEMA,
      id: "frontier-check",
      route: "computer-use",
      subject: { source: "app-url", appUrl: "http://127.0.0.1:4411/" },
      execution: { target: "e2b-desktop", timeoutMs: 60_000 },
    };
    for (const actor of [
      { type: "computer-use", model: "gemini-4-neon", reasoningEffort: "xhigh", mission: "Test." },
      { type: "computer-use", model: "gpt-6.1-terra", mission: "Test." },
      { type: "computer-use", model: "gpt-6.3-astra", mission: "Test." },
      { type: "computer-use", model: "gpt-6.2-sol", serviceTier: "ultrafast", mission: "Test." },
      { type: "computer-use", model: "claude-sonnet-5-6", mission: "Test." },
    ]) {
      expect(parseStudy({ ...base, actor }).ok).toBe(true);
    }
    expect(
      parseStudy({
        ...base,
        actor: {
          type: "computer-use",
          model: "gpt-6.1-terra",
          serviceTier: "ultrafast",
          mission: "Test.",
        },
      }).ok,
    ).toBe(false);

    const ultrafastCost = estimateActorCost(
      {
        input: 100_000,
        output: 10_000,
        cachedInput: 50_000,
        turns: [{ input: 100_000, output: 10_000, cachedInput: 50_000, serviceTier: "ultrafast" }],
      },
      "gpt-6.2-sol",
      undefined,
      new Date("2026-12-30T00:00:00Z"),
    );
    expect(ultrafastCost.estimatedCostUsd).toBe(0.615);
    expect(ultrafastCost.breakdown?.ultrafastTurns).toBe(1);

    for (const tier of ["priority", "flex"]) {
      const parsed = parseGeminiResponse(
        {
          serviceTier: tier,
          candidates: [
            { finishReason: "STOP", content: { role: "model", parts: [{ text: "Done." }] } },
          ],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
        },
        1000,
        1000,
      );
      expect(parsed.unpricedReason).toContain(tier);
      const serviceTier = parsed.turn.usage?.serviceTier;
      expect(serviceTier).toBe(`gemini:${tier}`);
      const est = estimateActorCost(
        {
          input: 100,
          output: 20,
          turns: [{ input: 100, output: 20, ...(serviceTier ? { serviceTier } : {}) }],
        },
        "gemini-helium",
      );
      expect(est.estimatedCostUsd).toBeNull();
      expect(est.reason).toBe("no_rate_for_model");
    }
  });
});
