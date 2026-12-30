import type { ActorConversation } from "../contract.js";
import { isMaxOutputTokens } from "../output-token-limit.js";
import type { ReasoningEffort } from "../reasoning-effort.js";
import { redactText } from "../../evidence/redaction.js";
import { tracePage, traceRedaction } from "../../evidence/trace-page.js";
import {
  ComputerUseAdmissionLimitError,
  isComputerUseAdmissionLimitError,
} from "./admission-limit.js";
import {
  closingAccount,
  closingSchema,
  replyFormText,
  type ClosingRequest,
} from "./closing-account.js";
import {
  DEFAULT_GEMINI_CU_MODEL,
  DEFAULT_GEMINI_MAX_OUTPUT_TOKENS,
  buildGeminiRequestBody,
  forGeminiCapture,
  frameDimensions,
  geminiEffortOf,
  geminiImagePart,
  geminiUserContent,
  parseGeminiResponse,
  type GeminiFunctionCall,
  type GeminiRequestSettings,
  type ParsedGeminiResponse,
} from "./google-wire.js";
import type { CuaProvider, CuaSpendGate, CuaTurn, CuaTurnRequest } from "./loop.js";
import type { CuaActionAcknowledgement } from "./loop/types.js";
import {
  API_COMPUTER_USE_CAPABILITIES,
  createWireCapture,
  defaultDelay,
  defaultFetch,
  isAbortError,
  retryDelayMs,
  sendRequest,
  wireCaptureDir,
  type FetchLike,
  type SentRequest,
  type WireCapture,
} from "./provider-http.js";
import { isRecord } from "../../run/type-guards.js";

// The Google Gemini 4 computer-use provider (`gemini-4-neon`, `gemini-helium`,
// `gemini-4-hydrogen`), behind the CuaProvider port. Uses raw `fetch` over
// `v1beta/models/<model>:generateContent` (no SDK dependency, matching openai-provider.ts and
// anthropic-provider.ts) so retries, cancellation, spend accounting and wire capture follow the
// same host contract.
//
// Public-safety invariants: `apiKey` only appears in the `x-goog-api-key` header and is never
// returned, logged or echoed in errors. Observed browser URLs have credentials, query parameters
// and fragments stripped before transmission. Error messages carry HTTP status and documented
// error status codes only.

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

/** Retain the latest N full screenshots in client history; older frames are omitted. */
const MAX_RETAINED_SCREENSHOTS = 10;

/** Leave headroom under the Gemini API's 20 MB inline generateContent request limit. */
const REQUEST_BYTE_BUDGET = 19 * 1024 * 1024;

const HALT_TEXT = "Not executed: an earlier computer action in this turn failed.";

const NOT_COMPLETED: Readonly<
  Record<Exclude<CuaActionAcknowledgement["status"], "completed">, string>
> = {
  skipped: "The desktop command failed.",
  outcome_uncertain: "The desktop did not confirm this action; check the screen.",
  not_dispatched: "Not executed: this action was not sent to the desktop.",
};

export interface GeminiComputerUseProviderOptions {
  apiKey: string;
  /** Absent runs `gemini-helium`. */
  model?: string;
  /** Thinking level (`minimal`, `low`, `medium`, `high`, `xhigh`). Absent defaults to `low`. */
  reasoningEffort?: ReasoningEffort;
  /** Max output tokens per request (including thinking tokens). Absent defaults to 8,192. */
  maxOutputTokens?: number;
  singleDispatch?: boolean;
  maxRetries?: number;
  endpoint?: string;
  fetchFn?: FetchLike;
  delayFn?: (ms: number) => Promise<void>;
  env?: Record<string, string | undefined>;
}

const isRetryable = (status: number): boolean =>
  status === 408 || status === 409 || status === 429 || status >= 500;

function errorStatusDetail(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { status?: unknown; code?: unknown } };
    const status = parsed?.error?.status;
    if (typeof status === "string" && /^[A-Z0-9_]{1,40}$/.test(status)) return ` ${status}`;
  } catch {
    // Ignore unparseable bodies.
  }
  return "";
}

const scrubPath = traceRedaction((text) => text, redactText);

/**
 * Scrub an observed browser URL before placing it into a Gemini functionResponse: reuse the
 * trace-page protections so userinfo, queries, fragments, token-shaped host/path segments and
 * percent-encoded emails are withheld before leaving the host.
 */
export function scrubGeminiUrl(rawUrl: string | undefined): string {
  if (rawUrl === undefined || rawUrl.trim() === "") return "about:blank";
  const page = tracePage(rawUrl, scrubPath);
  if (page === undefined || !/^https?:\/\//i.test(page.origin)) return "about:blank";
  return `${page.origin}${page.path}`;
}

interface GeminiTransport {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly fetchFn: FetchLike;
  readonly delayFn: (ms: number) => Promise<void>;
  readonly capture: WireCapture;
  markUsageIncomplete(): void;
}

async function postGemini(
  transport: GeminiTransport,
  payload: string,
  signal: AbortSignal,
  retries: number,
  interaction: boolean,
  spend: CuaSpendGate | undefined,
): Promise<unknown> {
  await transport.capture.prepareNext();
  const bytes = Buffer.byteLength(payload);
  if (bytes > REQUEST_BYTE_BUDGET) {
    throw new Error(
      `The participant's conversation reached ${(bytes / 2 ** 20).toFixed(1)} MB with its screenshots, near the Gemini API's 20 MB inline request limit, so no further request was sent. Use a smaller execution.desktop.resolution.`,
    );
  }
  const headers = {
    "x-goog-api-key": transport.apiKey,
    "Content-Type": "application/json",
  };
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    let res: SentRequest;
    try {
      res = await sendRequest(transport.fetchFn, transport.endpoint, {
        method: "POST",
        headers,
        body: payload,
        signal,
      });
    } catch (error) {
      if (isComputerUseAdmissionLimitError(error)) throw new ComputerUseAdmissionLimitError();
      if (interaction && spend === undefined) transport.markUsageIncomplete();
      if (signal.aborted || isAbortError(error)) throw error;
      if (attempt < retries) {
        spend?.beforeResend();
        await transport.delayFn(2 ** attempt * 200);
        continue;
      }
      throw new Error("Google Gemini network error");
    }
    if (res.ok) return res.reply;
    if (isRetryable(res.status) && attempt < retries) {
      await transport.delayFn(retryDelayMs(attempt, res.headers));
      continue;
    }
    const detail = errorStatusDetail(await res.text().catch(() => ""));
    throw new Error(`Google Gemini ${res.status}${detail}`);
  }
}

/**
 * Strip inlineData image blobs from older history turns so at most `keepCount` newest images
 * remain, walking newest-to-oldest across turns and within each turn.
 */
export function trimOldScreenshots(history: readonly unknown[], keepCount: number): unknown[] {
  let seen = 0;
  const cloned: unknown[] = new Array(history.length);
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i];
    if (!isRecord(turn) || !Array.isArray(turn.parts)) {
      cloned[i] = turn;
      continue;
    }
    const newParts: unknown[] = new Array(turn.parts.length);
    for (let p = turn.parts.length - 1; p >= 0; p -= 1) {
      const part = turn.parts[p];
      if (!isRecord(part)) {
        newParts[p] = part;
        continue;
      }
      if (isRecord(part.inlineData)) {
        seen += 1;
        newParts[p] = seen <= keepCount ? part : { text: "[earlier screenshot omitted]" };
        continue;
      }
      if (isRecord(part.functionResponse) && Array.isArray(part.functionResponse.parts)) {
        const keptRev: unknown[] = [];
        for (let fp = part.functionResponse.parts.length - 1; fp >= 0; fp -= 1) {
          const frPart = part.functionResponse.parts[fp];
          if (isRecord(frPart) && isRecord(frPart.inlineData)) {
            seen += 1;
            if (seen <= keepCount) keptRev.push(frPart);
          } else {
            keptRev.push(frPart);
          }
        }
        const frParts = keptRev.reverse();
        const { parts: _omitted, ...restFr } = part.functionResponse;
        newParts[p] = {
          ...part,
          functionResponse: {
            ...restFr,
            ...(frParts.length > 0 ? { parts: frParts } : {}),
          },
        };
        continue;
      }
      newParts[p] = part;
    }
    cloned[i] = { ...turn, parts: newParts };
  }
  return cloned;
}

function countImages(contents: readonly unknown[]): number {
  let count = 0;
  for (const turn of contents) {
    if (!isRecord(turn) || !Array.isArray(turn.parts)) continue;
    for (const part of turn.parts) {
      if (!isRecord(part)) continue;
      if (isRecord(part.inlineData)) count += 1;
      if (isRecord(part.functionResponse) && Array.isArray(part.functionResponse.parts)) {
        for (const frPart of part.functionResponse.parts) {
          if (isRecord(frPart) && isRecord(frPart.inlineData)) count += 1;
        }
      }
    }
  }
  return count;
}

/** Build the smallest trimmed request payload that fits under `REQUEST_BYTE_BUDGET`. */
function fitPayload(
  settings: GeminiRequestSettings,
  instructions: string,
  allTurns: readonly unknown[],
  closing?: { readonly schema?: Record<string, unknown> },
): { contents: unknown[]; payload: string; droppedTurns: number } {
  let keep = MAX_RETAINED_SCREENSHOTS;
  for (;;) {
    const contents = trimOldScreenshots(allTurns, keep);
    const body = buildGeminiRequestBody(settings, instructions, contents, closing);
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) <= REQUEST_BYTE_BUDGET) {
      return { contents, payload, droppedTurns: 0 };
    }
    if (keep <= 1) break;
    keep = Math.max(1, Math.floor(keep / 2));
  }
  // If text/call history alone still exceeds the inline request limit, drop oldest intermediate
  // model+user exchange pairs while preserving the opening user turn and latest turn.
  const pruned = trimOldScreenshots(allTurns, 1);
  let droppedTurns = 0;
  while (pruned.length > 3) {
    pruned.splice(1, 2);
    droppedTurns += 1;
    const body = buildGeminiRequestBody(settings, instructions, pruned, closing);
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) <= REQUEST_BYTE_BUDGET) {
      return { contents: pruned, payload, droppedTurns };
    }
  }
  const body = buildGeminiRequestBody(settings, instructions, pruned, closing);
  return { contents: pruned, payload: JSON.stringify(body), droppedTurns };
}

async function callFramePart(
  call: GeminiFunctionCall,
  acks: ReadonlyMap<number, CuaActionAcknowledgement>,
): Promise<Record<string, unknown> | undefined> {
  for (let i = call.positions.length - 1; i >= 0; i -= 1) {
    const result = acks.get(call.positions[i]!)?.result;
    if (result?.kind === "frame") return geminiImagePart(result.screenshot);
  }
  return undefined;
}

async function buildGeminiUserTurn(
  req: CuaTurnRequest,
  replies: number,
  pendingCalls: readonly GeminiFunctionCall[],
  closing?: ClosingRequest,
): Promise<unknown> {
  const image = await geminiImagePart(req.observation.screenshot);
  const url = scrubGeminiUrl(req.observation.url);
  const ackIds = new Set((req.acknowledgedSafetyChecks ?? []).map((check) => check.id));
  const hint = req.contextHint?.trim() ?? "";

  if (replies === 0) {
    const textParts = [
      { text: req.instructions },
      ...(hint ? [{ text: hint }] : []),
      ...(closing ? [{ text: replyFormText(closing) }] : []),
    ];
    return geminiUserContent([...textParts, image]);
  }

  if (pendingCalls.length > 0) {
    const acks = new Map((req.previousExecution?.actions ?? []).map((ack) => [ack.index, ack]));
    const parts: unknown[] = [];
    let halted = false;
    let screenSent = false;
    for (let idx = 0; idx < pendingCalls.length; idx += 1) {
      const call = pendingCalls[idx]!;
      const isLast = idx === pendingCalls.length - 1;
      const safetyAcked = call.safetyCheckId !== undefined && ackIds.has(call.safetyCheckId);
      let errorText: string | undefined;
      if (halted) {
        errorText = HALT_TEXT;
      } else if (call.rejected !== undefined) {
        halted = true;
        errorText = call.rejected;
      } else {
        const unfinished = call.positions
          .map((pos) => acks.get(pos))
          .find((ack) => ack?.status !== "completed");
        if (unfinished !== undefined) {
          halted = true;
          errorText =
            NOT_COMPLETED[unfinished.status === "completed" ? "not_dispatched" : unfinished.status];
        }
      }
      const responseObj: Record<string, unknown> = {
        url,
        ...(errorText === undefined ? {} : { error: errorText }),
        ...(safetyAcked ? { safety_acknowledgement: true } : {}),
      };
      const callImage =
        errorText !== undefined ? undefined : isLast ? image : await callFramePart(call, acks);
      if (isLast && callImage !== undefined) screenSent = true;
      parts.push({
        functionResponse: {
          ...(call.id === undefined ? {} : { id: call.id }),
          name: call.name,
          response: responseObj,
          ...(callImage === undefined ? {} : { parts: [callImage] }),
        },
      });
    }
    if (!screenSent) {
      parts.push({ text: "Here is the current screen." }, image);
    }
    if (hint) parts.push({ text: hint });
    if (closing) parts.push({ text: replyFormText(closing) });
    return geminiUserContent(parts);
  }

  const parts: unknown[] = [
    { text: hint || "Here is the current screen." },
    image,
    ...(closing ? [{ text: replyFormText(closing) }] : []),
  ];
  return geminiUserContent(parts);
}

function attachPricingNotice(parsed: ParsedGeminiResponse, unpricedReasons: Set<string>): CuaTurn {
  const reason = parsed.unpricedReason;
  if (reason === undefined || unpricedReasons.has(reason)) return parsed.turn;
  unpricedReasons.add(reason);
  const notice = { title: "participant usage outside the rate table", text: reason };
  return { ...parsed.turn, notices: [...(parsed.turn.notices ?? []), notice] };
}

function commitHistory(
  history: unknown[],
  added: readonly unknown[],
  modelContent: Record<string, unknown> | undefined,
): void {
  history.push(...added);
  if (modelContent !== undefined) history.push(modelContent);
  // Trim in place so long sessions drop old base64 frames from memory as well as wire payloads.
  const trimmed = trimOldScreenshots(history, MAX_RETAINED_SCREENSHOTS);
  history.splice(0, history.length, ...trimmed);
}

/**
 * Create a stateful CuaProvider backed by Google Gemini 4 computer-use (`generateContent` with
 * `tools: [{ computerUse: { environment: "ENVIRONMENT_BROWSER" } }]`).
 */
export function createGeminiComputerUseProvider(
  options: GeminiComputerUseProviderOptions,
): CuaProvider {
  if (options.maxOutputTokens !== undefined && !isMaxOutputTokens(options.maxOutputTokens)) {
    throw new Error("maxOutputTokens must be a positive safe integer.");
  }
  const model = options.model ?? DEFAULT_GEMINI_CU_MODEL;
  const effort = geminiEffortOf(options.reasoningEffort, model);
  const maxOutputTokens = options.maxOutputTokens ?? DEFAULT_GEMINI_MAX_OUTPUT_TOKENS;
  const retries = options.singleDispatch === true ? 0 : (options.maxRetries ?? 3);
  const endpoint =
    options.endpoint ?? `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const settings: GeminiRequestSettings = { model, effort, maxOutputTokens };

  let interactionUsageIncomplete = false;
  const unpricedReasons = new Set<string>();
  const transport: GeminiTransport = {
    endpoint,
    apiKey: options.apiKey,
    fetchFn: options.fetchFn ?? defaultFetch(),
    delayFn: options.delayFn ?? defaultDelay,
    capture: createWireCapture(wireCaptureDir(options.env ?? process.env)),
    markUsageIncomplete: () => {
      interactionUsageIncomplete = true;
    },
  };

  const history: unknown[] = [];
  let pendingCalls: readonly GeminiFunctionCall[] = [];
  let replies = 0;
  let summarizedTurns = 0;
  let openClosing: unknown[] | undefined;
  const requests: ActorConversation["requests"] = [];

  const nextTurn = async (
    req: CuaTurnRequest,
    signal: AbortSignal,
    spend?: CuaSpendGate,
  ): Promise<CuaTurn> => {
    const dims = frameDimensions(req.observation.screenshot);
    const userTurn = await buildGeminiUserTurn(req, replies, pendingCalls);
    const { contents, payload, droppedTurns } = fitPayload(settings, req.instructions, [
      ...history,
      userTurn,
    ]);
    const raw = await postGemini(transport, payload, signal, retries, true, spend);
    const parsed = parseGeminiResponse(raw, dims.width, dims.height);
    if (parsed.turn.usage === undefined) transport.markUsageIncomplete();
    if (droppedTurns > summarizedTurns) summarizedTurns = droppedTurns;
    requests.push({
      mode: "explicit_context",
      carriedExchanges: Math.max(0, replies - droppedTurns),
      carriedScreenshots: countImages(contents),
      requestBytes: Buffer.byteLength(payload),
    });
    if (parsed.turn.interruption === undefined) {
      commitHistory(history, [userTurn], parsed.modelContent);
      pendingCalls = parsed.calls;
      replies += 1;
    }
    return transport.capture.record(
      attachPricingNotice(parsed, unpricedReasons),
      forGeminiCapture(raw),
    );
  };

  const requestClosing = async (
    req: CuaTurnRequest,
    signal: AbortSignal,
    closing: ClosingRequest,
  ): Promise<CuaTurn> => {
    const strict = openClosing !== undefined;
    const dims = frameDimensions(req.observation.screenshot);
    const sent = openClosing ?? [await buildGeminiUserTurn(req, replies, pendingCalls, closing)];
    openClosing = undefined;
    const { contents, payload, droppedTurns } = fitPayload(
      settings,
      req.instructions,
      [...history, ...sent],
      strict ? { schema: closingSchema(closing) } : {},
    );
    const raw = await postGemini(transport, payload, signal, 0, false, undefined);
    const parsed = parseGeminiResponse(raw, dims.width, dims.height);
    if (droppedTurns > summarizedTurns) summarizedTurns = droppedTurns;
    if (closing === "impressions") {
      requests.push({
        mode: "explicit_context",
        kind: "impressions",
        carriedExchanges: Math.max(0, replies - droppedTurns),
        carriedScreenshots: countImages(contents),
        requestBytes: Buffer.byteLength(payload),
      });
    }
    const turn = attachPricingNotice(parsed, unpricedReasons);
    const completed = turn.interruption === undefined && parsed.finishReason === "STOP";
    const account = completed ? closingAccount(turn.message, closing, strict) : undefined;
    if (completed && account === undefined && !strict) {
      openClosing = sent;
      return transport.capture.record({ ...turn, closingRetry: true }, forGeminiCapture(raw));
    }
    commitHistory(history, sent, parsed.modelContent);
    pendingCalls = [];
    replies += 1;
    return transport.capture.record({ ...turn, ...account }, forGeminiCapture(raw));
  };

  return {
    id: "google-gemini-cu",
    version: model,
    modelSettings: { reasoningEffort: effort, maxOutputTokens },
    capabilities: API_COMPUTER_USE_CAPABILITIES,
    requiresFrame: true,
    outputLimitRetry: true,
    batchFailure: "halt",
    batchScreenshots: "frame",
    get interactionUsageIncomplete() {
      return interactionUsageIncomplete || unpricedReasons.size > 0;
    },
    get conversation(): ActorConversation {
      return {
        mode: "explicit_context",
        explicitReason: "stateless_api",
        summarizedTurns,
        requests: requests.map((entry) => ({ ...entry })),
      };
    },
    nextTurn,
    debrief: (req, signal) => requestClosing(req, signal, "report"),
    requestImpressions: (req, signal) => requestClosing(req, signal, "impressions"),
  };
}
