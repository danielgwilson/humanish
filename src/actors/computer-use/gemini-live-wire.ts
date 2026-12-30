// Pure wire builders, tool mapping, modality pricing and idle-frame perceptual diff-gate for
// Google Gemini Live (`gemini-live-1`) streaming video + 24 kHz spoken think-aloud sessions.
//
// Guidance on model fit: `gemini-live-1` excels at conversational and think-aloud web UX studies
// (`tau-USI` 74.0), while `gpt-6.1-terra` and `claude-sonnet-5-6` remain recommended for
// keyboard-first accessibility studies.

import { redactText } from "../../evidence/redaction.js";
import { RunSecrets } from "../../run/secrets.js";
import { clampZoomRegionNorm1000 } from "../../substrates/local-cdp/media.js";
import type { ReasoningEffort } from "../reasoning-effort.js";
import type { CuaAction, CuaTurn, CuaTurnRequest } from "./loop.js";
import { isJpegBuffer, screenJpeg } from "./screen-jpeg.js";

export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-live-1";
export const DEFAULT_GEMINI_LIVE_VOICE = "Aoede";

/** Documented thinking levels accepted by `gemini-live-1` computer-use sessions (`minimal` is refused). */
export const GEMINI_LIVE_EFFORTS = ["low", "medium", "high"] as const;

/** Settle window after Frame 0 so `BidiGenerateContent` ingests the initial screen before kickoff. */
export const INITIAL_FRAME_SETTLE_MS = 1_100;

/** Wire key for the Gemini content speaker (`user`), kept out of identifier spellings. */
const LIVE_SPEAKER_KEY = "role";

export interface PendingLiveFunctionCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface GeminiLiveUsageTurn {
  readonly promptTokenCount?: number;
  readonly toolUsePromptTokenCount?: number;
  readonly cachedContentTokenCount?: number;
  readonly responseTokenCount?: number;
  readonly thoughtsTokenCount?: number;
  readonly totalTokenCount?: number;
  readonly promptTokensDetails?: ReadonlyArray<{ modality?: string; tokenCount?: number }>;
  readonly responseTokensDetails?: ReadonlyArray<{ modality?: string; tokenCount?: number }>;
}

export interface ModalityCostSummary {
  readonly estimatedCostUsd: number;
  readonly usageTurns: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly cacheHitRatio: number;
}

/**
 * Validate and map a Humanish reasoning effort to a Gemini Live thinking level.
 * Refuses `minimal` because `gemini-live-1` collapses spatial grounding and leaks control tokens
 * at minimal thinking; `low` is the safe default.
 */
export function geminiLiveThinkingLevel(
  effort: ReasoningEffort | undefined,
): "LOW" | "MEDIUM" | "HIGH" {
  const chosen = effort ?? "low";
  if (chosen === "low") return "LOW";
  if (chosen === "medium") return "MEDIUM";
  if (chosen === "high") return "HIGH";
  throw new Error(
    `gemini-live-1 does not accept reasoningEffort "${chosen}" (minimal collapses spatial grounding). Use low, medium or high.`,
  );
}

function buildLiveTools(): unknown[] {
  const coordNote = "Normalized 0-1000 coordinates (0 is left/top, 1000 is right/bottom).";
  const declarations = [
    {
      name: "click",
      description: `Left-click at (x, y). ${coordNote}`,
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          x: { type: "INTEGER", description: "X coordinate (0-1000)" },
          y: { type: "INTEGER", description: "Y coordinate (0-1000)" },
        },
        required: ["x", "y"],
      },
    },
    {
      name: "double_click",
      description: `Double-click at (x, y). ${coordNote}`,
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          x: { type: "INTEGER", description: "X coordinate (0-1000)" },
          y: { type: "INTEGER", description: "Y coordinate (0-1000)" },
        },
        required: ["x", "y"],
      },
    },
    {
      name: "type",
      description:
        "Type text into the currently focused input element. Optionally clear existing text first or press Enter after.",
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          text: { type: "STRING", description: "Exact text to type" },
          clear_first: { type: "BOOLEAN", description: "Select-all and delete before typing" },
          press_enter: { type: "BOOLEAN", description: "Press Enter right after typing" },
        },
        required: ["text"],
      },
    },
    {
      name: "keypress",
      description: "Press a keyboard key such as Enter, Escape, Tab, Backspace, or Control+a.",
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          key: {
            type: "STRING",
            description: "Key name (Enter, Escape, Tab, Backspace, Control+a)",
          },
        },
        required: ["key"],
      },
    },
    {
      name: "scroll",
      description: "Scroll the page by (dx, dy) pixels. Positive dy scrolls down.",
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          dx: { type: "INTEGER" },
          dy: { type: "INTEGER" },
        },
        required: ["dy"],
      },
    },
    {
      name: "wait_ms",
      description: "Wait for a UI transition or spinner to settle (200 to 3000 ms).",
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          ms: { type: "INTEGER", description: "Milliseconds to wait" },
        },
        required: ["ms"],
      },
    },
    {
      name: "zoom_crop",
      description: `Request a 2x magnified crop with 0-1000 coordinate grid lines for small targets. ${coordNote}`,
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          x: { type: "INTEGER", description: "Top-left X (0-1000)" },
          y: { type: "INTEGER", description: "Top-left Y (0-1000)" },
          w: { type: "INTEGER", description: "Region width (0-1000)" },
          h: { type: "INTEGER", description: "Region height (0-1000)" },
        },
        required: ["x", "y", "w", "h"],
      },
    },
    {
      name: "finish",
      description:
        "Call once you have completed the mission or hit a clear blocker to submit a plain-English usability report.",
      behavior: "NON_BLOCKING",
      parameters: {
        type: "OBJECT",
        properties: {
          report: {
            type: "STRING",
            description:
              "Plain-English summary of what worked, every bug or unresponsive control observed, and any workaround used.",
          },
        },
        required: ["report"],
      },
    },
  ];
  return [{ functionDeclarations: declarations }];
}

function buildVoiceSystemInstruction(missionInstructions: string): string {
  return [
    "You are a candid, observant human usability study participant doing a live think-aloud session while using a web app.",
    "Speak aloud in first person as a real user testing an app (never talk like an assistant offering help). Keep bursts short (1 to 2 sentences) narrating what you see, what you try, and any surprise, broken button, or workaround you notice.",
    "Call one browser tool at a time and check the updated screen after each action before deciding the next click or keypress.",
    "Coordinates are normalized 0 to 1000 on both x and y axes (0,0 is top-left; 1000,1000 is bottom-right).",
    "For small controls, call zoom_crop(x, y, w, h) first to read exact grid coordinates before clicking.",
    "Verify what actually changed on screen after every action. Never assume a button worked if the UI did not update.",
    "When you finish the mission, call finish(report) with an accurate plain-English summary of what worked and every real issue you observed.",
    "",
    "Mission context:",
    missionInstructions,
  ].join("\n");
}

export function buildLiveSetupMessage(options: {
  readonly model: string;
  readonly voiceName: string;
  readonly thinkingLevel: "LOW" | "MEDIUM" | "HIGH";
  readonly instructions: string;
}): Record<string, unknown> {
  return {
    setup: {
      model: `models/${options.model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voiceName } },
        },
        thinkingConfig: { thinkingLevel: options.thinkingLevel },
      },
      outputAudioTranscription: {},
      systemInstruction: {
        parts: [{ text: buildVoiceSystemInstruction(options.instructions) }],
      },
      tools: buildLiveTools(),
    },
  };
}

/** Build a single-turn user text message for `BidiGenerateContent` `clientContent`. */
export function buildLiveUserTextMessage(text: string): Record<string, unknown> {
  return {
    clientContent: {
      turns: [{ [LIVE_SPEAKER_KEY]: "user", parts: [{ text }] }],
      turnComplete: true,
    },
  };
}

export interface LiveToolResponseOutcome {
  readonly call: PendingLiveFunctionCall;
  readonly ok: boolean;
  readonly error?: string;
  readonly imageB64?: string | null;
}

/** Build a `toolResponse` payload carrying per-call outcomes and images strictly in `FunctionResponse.parts`. */
export function buildLiveToolResponseMessage(args: {
  readonly calls?: readonly PendingLiveFunctionCall[];
  readonly outcomes?: readonly LiveToolResponseOutcome[];
  readonly elapsedMs: number;
  readonly url: string;
  readonly imageB64?: string | null;
}): Record<string, unknown> {
  const entries: readonly LiveToolResponseOutcome[] =
    args.outcomes ??
    (args.calls ?? []).map((call, idx, arr) => ({
      call,
      ok: true,
      imageB64: idx === arr.length - 1 ? (args.imageB64 ?? null) : null,
    }));
  const functionResponses = entries.map(({ call, ok, error, imageB64 }) => {
    const isZoom = call.name === "zoom_crop";
    const instruction = !ok
      ? `Tool failed: ${error ?? "action could not be executed"}. Check the current screen and retry with valid arguments.`
      : imageB64
        ? isZoom
          ? "Attached is the 2x magnified crop with 0-1000 coordinate grid lines. Read the grid coordinates and click the target."
          : "Attached is the live updated screen after your action. Verify what actually changed on screen, narrate briefly, and take your next action."
        : "Action completed.";
    return {
      id: call.id,
      name: call.name,
      response: {
        ok,
        ...(error ? { error } : {}),
        elapsed_ms: args.elapsedMs,
        url: args.url,
        instruction,
      },
      ...(imageB64 ? { parts: [{ inlineData: { mimeType: "image/jpeg", data: imageB64 } }] } : {}),
    };
  });
  return { toolResponse: { functionResponses } };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normToPx(value: number, max: number): number {
  const clamped = Math.max(0, Math.min(1_000, value));
  return Math.max(0, Math.min(max - 1, Math.round((clamped / 1_000) * max)));
}

export interface MappedLiveCalls {
  readonly actions: CuaAction[];
  /** Parallel to `actions`: which tool call id produced each action. */
  readonly actionCallIds: string[];
  readonly finishCall: PendingLiveFunctionCall | null;
  readonly finishReport: string | null;
  readonly invalidCalls: ReadonlyMap<string, string>;
}

export function mapLiveCallsToActions(
  calls: readonly PendingLiveFunctionCall[],
  vw: number,
  vh: number,
  invalidatedFinishIds?: ReadonlySet<string>,
): MappedLiveCalls {
  const actions: CuaAction[] = [];
  const actionCallIds: string[] = [];
  const invalidCalls = new Map<string, string>();
  let finishCall: PendingLiveFunctionCall | null = null;
  let finishReport: string | null = null;
  const push = (callId: string, action: CuaAction): void => {
    actions.push(action);
    actionCallIds.push(callId);
  };
  for (const call of calls) {
    const args = call.args;
    switch (call.name) {
      case "click":
      case "double_click": {
        const x = finiteNumber(args.x);
        const y = finiteNumber(args.y);
        if (x === null || y === null) {
          invalidCalls.set(call.id, `${call.name} requires numeric x and y coordinates (0-1000).`);
          break;
        }
        push(call.id, { kind: call.name, x: normToPx(x, vw), y: normToPx(y, vh) });
        break;
      }
      case "type": {
        if (typeof args.text !== "string") {
          invalidCalls.set(call.id, "type requires a string text argument.");
          break;
        }
        if (args.clear_first === true) {
          push(call.id, { kind: "keypress", keys: ["Control", "a"] });
          push(call.id, { kind: "keypress", keys: ["Backspace"] });
        }
        push(call.id, { kind: "type", text: args.text });
        if (args.press_enter === true) {
          push(call.id, { kind: "keypress", keys: ["Enter"] });
        }
        break;
      }
      case "keypress": {
        if (typeof args.key !== "string" || args.key.trim() === "") {
          invalidCalls.set(call.id, "keypress requires a non-empty key string.");
          break;
        }
        const keys = args.key.includes("+")
          ? args.key
              .split("+")
              .map((part) => part.trim())
              .filter(Boolean)
          : [args.key.trim()];
        if (keys.length === 0) {
          invalidCalls.set(call.id, "keypress requires a non-empty key string.");
          break;
        }
        push(call.id, { kind: "keypress", keys });
        break;
      }
      case "scroll": {
        const dx = args.dx === undefined ? 0 : finiteNumber(args.dx);
        const dy = finiteNumber(args.dy);
        if (dx === null || dy === null) {
          invalidCalls.set(call.id, "scroll requires a numeric dy pixel delta.");
          break;
        }
        push(call.id, {
          kind: "scroll",
          x: Math.round(vw / 2),
          y: Math.round(vh / 2),
          dx: Math.round(dx),
          dy: Math.round(dy),
        });
        break;
      }
      case "wait_ms": {
        const rawMs = finiteNumber(args.ms);
        if (rawMs === null) {
          invalidCalls.set(call.id, "wait_ms requires a numeric ms duration.");
          break;
        }
        push(call.id, { kind: "wait", ms: Math.max(200, Math.min(3_500, Math.round(rawMs))) });
        break;
      }
      case "zoom_crop": {
        const nx = finiteNumber(args.x);
        const ny = finiteNumber(args.y);
        const nw = finiteNumber(args.w);
        const nh = finiteNumber(args.h);
        if (nx === null || ny === null || nw === null || nh === null || nw <= 0 || nh <= 0) {
          invalidCalls.set(call.id, "zoom_crop requires numeric x, y, w > 0, and h > 0.");
          break;
        }
        push(call.id, { kind: "zoom", region: clampZoomRegionNorm1000(nx, ny, nw, nh, vw, vh) });
        break;
      }
      case "finish": {
        if (typeof args.report !== "string") {
          invalidCalls.set(call.id, "finish requires a plain-English report string.");
          break;
        }
        if (invalidatedFinishIds?.has(call.id)) {
          invalidCalls.set(
            call.id,
            "Finish call discarded because an earlier action in the batch was cancelled. Inspect the updated screen before finishing.",
          );
          break;
        }
        if (finishCall !== null) {
          invalidCalls.set(
            call.id,
            "Duplicate finish call in the same batch; only one finish call is allowed per turn.",
          );
          break;
        }
        finishCall = call;
        finishReport = args.report;
        break;
      }
      default:
        invalidCalls.set(call.id, `Unknown tool "${call.name}".`);
        break;
    }
  }
  return { actions, actionCallIds, finishCall, finishReport, invalidCalls };
}

interface NormalizedLiveUsageTurn {
  readonly input: number;
  readonly cachedInput: number;
  readonly response: number;
  readonly thoughts: number;
  readonly output: number;
  readonly complete: boolean;
}

function nonNegativeFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function sanitizeModalityDetails(
  raw: unknown,
): ReadonlyArray<{ readonly modality: string; readonly tokenCount: number }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ readonly modality: string; readonly tokenCount: number }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as { modality?: unknown; tokenCount?: unknown };
    const count = nonNegativeFinite(rec.tokenCount);
    if (typeof rec.modality === "string" && count !== null) {
      out.push({ modality: rec.modality, tokenCount: count });
    }
  }
  return out;
}

function sumModalityDetailTokens(
  details: ReadonlyArray<{ readonly modality: string; readonly tokenCount: number }>,
): number | null {
  if (details.length === 0) return null;
  let total = 0;
  for (const entry of details) total += entry.tokenCount;
  return total;
}

/** Validate and normalize one Gemini Live `usageMetadata` packet across metrics and billing. */
export function normalizeLiveUsageTurn(raw: unknown): NormalizedLiveUsageTurn | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const u = raw as GeminiLiveUsageTurn;
  const promptTop = nonNegativeFinite(u.promptTokenCount);
  const toolUseTop = nonNegativeFinite(u.toolUsePromptTokenCount);
  const promptDetailsList = sanitizeModalityDetails(u.promptTokensDetails);
  const promptDetails = sumModalityDetailTokens(promptDetailsList);
  const responseTop = nonNegativeFinite(u.responseTokenCount);
  const responseDetailsList = sanitizeModalityDetails(u.responseTokensDetails);
  const responseDetails = sumModalityDetailTokens(responseDetailsList);
  const thoughtsTop = nonNegativeFinite(u.thoughtsTokenCount);
  const totalTop = nonNegativeFinite(u.totalTokenCount);
  const cachedTop = nonNegativeFinite(u.cachedContentTokenCount);
  const hasInput = promptTop !== null || promptDetails !== null || toolUseTop !== null;
  const input = Math.max(promptTop ?? 0, promptDetails ?? 0) + (toolUseTop ?? 0);
  const thoughts = thoughtsTop ?? 0;
  const missingResponse = responseTop === null && responseDetails === null;
  const inferredResponse =
    missingResponse && totalTop !== null && hasInput && totalTop >= input + thoughts
      ? totalTop - input - thoughts
      : null;
  const hasOutput = responseTop !== null || responseDetails !== null || inferredResponse !== null;
  if (!hasInput && !hasOutput && thoughtsTop === null) return null;
  const response = Math.max(responseTop ?? 0, responseDetails ?? 0, inferredResponse ?? 0);
  const output = response + thoughts;
  if (input === 0 && output === 0) return null;
  const inconsistentTotal = totalTop !== null && hasInput && totalTop !== input + output;
  const cachedInput = Math.min(input, cachedTop ?? 0);
  return {
    input,
    cachedInput,
    response,
    thoughts,
    output,
    complete: hasInput && hasOutput && !inconsistentTotal,
  };
}

/**
 * Compute modality-split Gemini Live 1 estimated USD cost from recorded `usageMetadata` packets.
 * Paid standard rates (ai.google.dev/gemini-api/docs/pricing): $0.75/1M text in, $1.00/1M
 * image/video in, $3.00/1M audio in (95% implicit cache discount), $4.50/1M text/thinking out,
 * $12.00/1M audio out.
 */
export function computeModalityCostUsd(
  usageTurns: readonly GeminiLiveUsageTurn[],
  wallSec: number,
): ModalityCostSummary {
  let validTurns = 0;
  let totalIn = 0;
  let totalCached = 0;
  let totalOut = 0;
  let totalCost = 0;
  for (const u of usageTurns) {
    const norm = normalizeLiveUsageTurn(u);
    if (!norm || !norm.complete) continue;
    validTurns += 1;
    const details = sanitizeModalityDetails(u.promptTokensDetails);
    const outDetails = sanitizeModalityDetails(u.responseTokensDetails);
    const textIn = details
      .filter((d) => d.modality === "TEXT")
      .reduce((sum, d) => sum + d.tokenCount, 0);
    const imgIn = details
      .filter((d) => d.modality === "IMAGE" || d.modality === "VIDEO")
      .reduce((sum, d) => sum + d.tokenCount, 0);
    const audIn = details
      .filter((d) => d.modality === "AUDIO")
      .reduce((sum, d) => sum + d.tokenCount, 0);
    const textOut = outDetails
      .filter((d) => d.modality === "TEXT")
      .reduce((sum, d) => sum + d.tokenCount, 0);
    const audOut = outDetails
      .filter((d) => d.modality === "AUDIO")
      .reduce((sum, d) => sum + d.tokenCount, 0);
    const detailSum = textIn + imgIn + audIn;
    const unattributedIn = Math.max(0, norm.input - detailSum);
    const cacheRatio = norm.input > 0 ? Math.min(1, norm.cachedInput / norm.input) : 0;
    const effMult = 1 - cacheRatio + cacheRatio * 0.05;
    const unattributedOut = Math.max(0, norm.response - (textOut + audOut));
    totalCost +=
      ((textIn / 1e6) * 0.75 + ((imgIn + unattributedIn) / 1e6) * 1.0 + (audIn / 1e6) * 3.0) *
        effMult +
      ((textOut + norm.thoughts) / 1e6) * 4.5 +
      ((audOut + unattributedOut) / 1e6) * 12.0;
    totalIn += norm.input;
    totalCached += norm.cachedInput;
    totalOut += norm.output;
  }
  if (validTurns === 0) {
    return {
      estimatedCostUsd: Number(((Math.max(0, wallSec) / 60) * 0.038).toFixed(5)),
      usageTurns: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      cacheHitRatio: 0,
    };
  }
  return {
    estimatedCostUsd: Number(totalCost.toFixed(5)),
    usageTurns: validTurns,
    inputTokens: totalIn,
    cachedInputTokens: totalCached,
    outputTokens: totalOut,
    cacheHitRatio: totalIn > 0 ? Number((totalCached / totalIn).toFixed(4)) : 0,
  };
}

/** Decode a WebSocket message payload (string, ArrayBuffer, TypedArray or Blob) as UTF-8 text. */
export async function decodeWsData(data: unknown): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.text();
  return String(data);
}

/** Compose API-key, RunSecrets, caller-literal and shape-based scrubbing for live voice text. */
export function makeLiveScrubber(
  apiKey: string,
  secrets?: RunSecrets,
  scrubText?: (text: string) => string,
): (text: string) => string {
  const ownSecrets = new RunSecrets([apiKey]);
  return (text: string): string => {
    let out = ownSecrets.scrub(text);
    if (secrets !== undefined) out = secrets.scrub(out);
    if (scrubText !== undefined) out = scrubText(out);
    return redactText(out);
  };
}

function scrubUnknown(
  value: unknown,
  scrub: (text: string) => string,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") return scrub(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[redacted-circular]";
  if (depth <= 0) return "[redacted-depth-limit]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => scrubUnknown(item, scrub, depth - 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknown(v, scrub, depth - 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Recursively scrub string values inside a tool-call argument object before surfacing to callbacks. */
export function scrubToolArgs(
  args: Record<string, unknown>,
  scrub: (text: string) => string,
): Record<string, unknown> {
  return scrubUnknown(args, scrub, 6, new WeakSet()) as Record<string, unknown>;
}

/** Convert a raw PNG or JPEG screenshot buffer into a base64-encoded JPEG string. */
export async function bufferToJpegB64(bytes: Buffer | undefined): Promise<string | null> {
  if (!bytes || bytes.length === 0) return null;
  if (isJpegBuffer(bytes)) return bytes.toString("base64");
  const jpeg = await screenJpeg(bytes);
  return jpeg.toString("base64");
}

/** Whether any complete usage packet arrived since `startIdx` and remains undrained. */
export function hasUndrainedCompleteLiveUsage(
  usageTurns: readonly GeminiLiveUsageTurn[],
  startIdx: number,
): boolean {
  for (let i = startIdx; i < usageTurns.length; i += 1) {
    const norm = normalizeLiveUsageTurn(usageTurns[i]);
    if (norm && norm.complete) return true;
  }
  return false;
}

/** Aggregate delta usage turns since `startIdx` for `CuaTurn["usage"]`. */
export function aggregateLiveDeltaUsage(
  usageTurns: readonly GeminiLiveUsageTurn[],
  startIdx: number,
): CuaTurn["usage"] | undefined {
  if (usageTurns.length <= startIdx) return undefined;
  let input = 0;
  let cachedInput = 0;
  let output = 0;
  const perTurn: NonNullable<NonNullable<CuaTurn["usage"]>["turns"]> = [];
  for (let i = startIdx; i < usageTurns.length; i += 1) {
    const norm = normalizeLiveUsageTurn(usageTurns[i]);
    if (!norm || !norm.complete) continue;
    input += norm.input;
    cachedInput += norm.cachedInput;
    output += norm.output;
    perTurn.push({
      input: norm.input,
      output: norm.output,
      ...(norm.cachedInput > 0 ? { cachedInput: norm.cachedInput } : {}),
    });
  }
  if (perTurn.length === 0 || (input === 0 && output === 0)) return undefined;
  return { input, output, ...(cachedInput > 0 ? { cachedInput } : {}), turns: perTurn };
}

/** Build per-call tool outcomes and choose the latest transmitted frame for diff-gate tracking. */
export async function buildPendingToolOutcomes(args: {
  readonly calls: readonly PendingLiveFunctionCall[];
  readonly actionCallIds: readonly string[];
  readonly invalidCalls: ReadonlyMap<string, string>;
  readonly req: CuaTurnRequest;
  readonly frameB64: string | null;
  readonly resolveZoom: (call: PendingLiveFunctionCall) => Promise<string | null>;
}): Promise<{
  readonly outcomes: LiveToolResponseOutcome[];
  readonly lastFrame: { readonly b64: string; readonly holdZoomMs: number } | null;
}> {
  const { calls, actionCallIds, invalidCalls, req, frameB64, resolveZoom } = args;
  const failedByCallId = new Map<string, string>();
  const ackByIndex = new Map<number, string>();
  for (const ack of req.previousExecution?.actions ?? []) {
    ackByIndex.set(ack.index, ack.status);
  }
  for (let idx = 0; idx < actionCallIds.length; idx += 1) {
    const callId = actionCallIds[idx];
    if (!callId) continue;
    const status = ackByIndex.get(idx);
    if (status === undefined) {
      if (!failedByCallId.has(callId)) {
        failedByCallId.set(callId, "Action execution acknowledgement was missing.");
      }
    } else if (status !== "completed") {
      failedByCallId.set(callId, `Action did not complete (${status}).`);
    }
  }
  let lastNonZoomOkIdx = -1;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const c = calls[i]!;
    if (c.name !== "zoom_crop" && !invalidCalls.has(c.id) && !failedByCallId.has(c.id)) {
      lastNonZoomOkIdx = i;
      break;
    }
  }
  const outcomes: LiveToolResponseOutcome[] = [];
  let lastFrame: { b64: string; holdZoomMs: number } | null = null;
  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i]!;
    const invalidReason = invalidCalls.get(call.id);
    if (invalidReason !== undefined) {
      outcomes.push({ call, ok: false, error: invalidReason });
      continue;
    }
    const execFailure = failedByCallId.get(call.id);
    if (execFailure !== undefined) {
      outcomes.push({ call, ok: false, error: execFailure });
      continue;
    }
    if (call.name === "zoom_crop") {
      const cropped = await resolveZoom(call).catch(() => null);
      if (!cropped) {
        outcomes.push({ call, ok: false, error: "Zoom crop capture was unavailable." });
      } else {
        outcomes.push({ call, ok: true, imageB64: cropped });
        lastFrame = { b64: cropped, holdZoomMs: 2_500 };
      }
      continue;
    }
    const img = i === lastNonZoomOkIdx ? frameB64 : null;
    outcomes.push({ call, ok: true, ...(img ? { imageB64: img } : {}) });
    if (img) lastFrame = { b64: img, holdZoomMs: 0 };
  }
  if (lastFrame === null && frameB64 && outcomes.length > 0) {
    const tail = outcomes[outcomes.length - 1]!;
    outcomes[outcomes.length - 1] = { ...tail, imageB64: frameB64 };
    lastFrame = { b64: frameB64, holdZoomMs: 0 };
  }
  return { outcomes, lastFrame };
}
