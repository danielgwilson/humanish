// Public types and WebSocket handshake helper for `createGeminiLiveProvider`.

import type { RunSecrets } from "../../run/secrets.js";
import type { SyncPcmRecorder } from "../../substrates/local-cdp/media.js";
import type { ActorConversation } from "../contract.js";
import type { ReasoningEffort } from "../reasoning-effort.js";
import type { FrameDiffGateMetrics } from "./gemini-live-diff-gate.js";
import {
  bufferToJpegB64,
  buildLiveSetupMessage,
  decodeWsData,
  scrubToolArgs,
  type LiveToolResponseOutcome,
  type ModalityCostSummary,
  type PendingLiveFunctionCall,
} from "./gemini-live-wire.js";
import type { CuaProvider, CuaTurn, CuaTurnRequest } from "./loop.js";
import { API_COMPUTER_USE_CAPABILITIES } from "./provider-http.js";
import { WebSocket as UndiciWebSocket } from "undici";
import { isRecord } from "../../run/type-guards.js";

/** One timestamped utterance transcribed from the participant's live spoken audio stream. */
export interface LiveTranscriptEntry {
  readonly tStartMs: number;
  readonly tEndMs: number;
  readonly speaker: "participant";
  readonly text: string;
}

/** Minimal WebSocket surface required by `createGeminiLiveProvider`; satisfied by undici WebSocket. */
export interface GeminiLiveSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(type: "close", listener: (event: { code?: number }) => void): void;
}

/** Live stream frame-gating and token-cache metrics reported by a Gemini Live provider handle. */
export interface GeminiLiveMetrics extends FrameDiffGateMetrics {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly cacheHitRatio: number;
  readonly usageTurns: number;
}

/** Configuration options for creating a Gemini Live streaming voice computer-use provider. */
export interface GeminiLiveProviderOptions {
  readonly apiKey: string;
  /** Absent runs `gemini-live-1`. */
  readonly model?: string;
  /** Thinking level (`low`, `medium`, `high`). Absent defaults to `low`; `minimal` is refused. */
  readonly reasoningEffort?: ReasoningEffort;
  /** Prebuilt voice name. Absent defaults to `Aoede`. */
  readonly voiceName?: string;
  /** Viewport width in pixels. Auto-detected from observation screenshots when omitted. */
  readonly viewportWidth?: number;
  /** Viewport height in pixels. Auto-detected from observation screenshots when omitted. */
  readonly viewportHeight?: number;
  /** Optional wall-clock PCM recorder for 24 kHz spoken audio capture. */
  readonly recorder?: SyncPcmRecorder;
  /** Video start epoch ms to keep PCM timestamps aligned with recorded video. */
  readonly clockOriginMs?: number;
  /** Read the freshest screencast JPEG frame (base64) for diff-gated background streaming. */
  readonly getLatestFrameB64?: () => string | null;
  /** Refresh a JPEG frame if screencast has been idle. */
  readonly refreshFrameB64?: () => Promise<string | null>;
  /** Capture a 2x annotated 0-1000 grid crop when the model calls `zoom_crop`. */
  readonly captureZoomCropNorm1000?: (
    x: number,
    y: number,
    w: number,
    h: number,
  ) => Promise<{ jpegB64: string }>;
  /** Optional idle heartbeat interval in ms. Default `0` (disabled for unchanged screens so identical frames never bust implicit caching); positive values clamp `>= 3000 ms` (`<= 0.33` frames per second). */
  readonly idleHeartbeatMs?: number;
  /** Per-block grayscale luminance delta (0..255) marking a block changed. */
  readonly blockDiffTolerance?: number;
  /** Minimum changed 32x18 blocks required to send an idle frame early. */
  readonly minChangedBlocks?: number;
  /** Frame 0 settle wait in ms before opening kickoff. Default 1100 ms. */
  readonly initialSettleMs?: number;
  /** Wait bound in ms for closing spoken audio after `finish(report)`. Default 4000 ms. */
  readonly closingAudioWaitMs?: number;
  /** Wait bound in ms after `toolCall` for `usageMetadata` + trailing speech. Default 4500 ms (0 when `closingAudioWaitMs` is 0). */
  readonly usageSettleWaitMs?: number;
  /** Silence bailout in ms inside `usageSettleWaitMs` when no audio, transcript or turnComplete activity arrives after `toolCall`. Default 600 ms. */
  readonly usageSettleSilenceMs?: number;
  /** RunSecrets instance that scrubs known secrets from transcripts, reports and errors. */
  readonly secrets?: RunSecrets;
  /** Additional literal scrubber composed with `secrets` and shape redaction. */
  readonly scrubText?: (text: string) => string;
  readonly onTranscript?: (entry: LiveTranscriptEntry) => void;
  readonly onToolCall?: (name: string, args: Record<string, unknown>) => void;
  /** Injectable test seams. */
  readonly createWebSocket?: (
    url: string,
    init: { headers: Record<string, string> },
  ) => GeminiLiveSocket;
  readonly now?: () => number;
  readonly delayFn?: (ms: number) => Promise<void>;
  readonly decodeGridFn?: (bytes: Buffer) => Promise<Uint8Array | null>;
  /** Idle frame check interval in ms. Default 1000 ms. */
  readonly idlePollMs?: number;
  /** Maximum time in ms to wait for WebSocket `setupComplete`. Default 20000 ms. */
  readonly handshakeTimeoutMs?: number;
}

/** Handle returned by `createGeminiLiveProvider`, pairing the `CuaProvider` with live transcripts, metrics and cost estimates. */
export interface GeminiLiveProviderHandle {
  readonly provider: CuaProvider;
  getTranscripts(): LiveTranscriptEntry[];
  getMetrics(): GeminiLiveMetrics;
  estimateModalityCostUsd(wallSec: number): ModalityCostSummary;
}

/** Open and authenticate a `BidiGenerateContent` WebSocket session, resolving after `setupComplete`. */
export function handshakeGeminiLiveSocket(args: {
  readonly socket: GeminiLiveSocket;
  readonly model: string;
  readonly voiceName: string;
  readonly thinkingLevel: "LOW" | "MEDIUM" | "HIGH";
  readonly instructions: string;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly timeoutMs?: number;
  readonly isClosed: () => boolean;
  readonly isAwaitingClosingAudio?: () => boolean;
  readonly onCleanClosingClose?: () => void;
  readonly onMessage: (parsed: Record<string, unknown>, atMs: number) => void;
  readonly onTerminalError: (err: Error) => void;
  readonly onClosedAfterClose: () => void;
}): Promise<void> {
  const { socket, signal } = args;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const handshakeTimeoutMs = args.timeoutMs ?? 20_000;
    const clearHandshakeTimer = () => {
      if (handshakeTimer !== undefined) clearTimeout(handshakeTimer);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearHandshakeTimer();
      signal.removeEventListener("abort", onAbort);
      reject(err);
    };
    const onAbort = () => {
      try {
        socket.close();
      } catch {
        // Ignore close errors on abort.
      }
      fail(new Error("Gemini Live connect aborted"));
    };
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    if (handshakeTimeoutMs > 0) {
      handshakeTimer = setTimeout(() => {
        try {
          socket.close();
        } catch {
          // Ignore close errors on timeout.
        }
        fail(new Error("Gemini Live handshake timed out."));
      }, handshakeTimeoutMs);
      handshakeTimer.unref?.();
    }
    if (args.isClosed()) {
      try {
        socket.close();
      } catch {
        // Ignore close errors on already-closed sockets.
      }
      fail(new Error("Gemini Live session closed"));
      return;
    }
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    socket.addEventListener("open", () => {
      if (args.isClosed()) {
        try {
          socket.close();
        } catch {
          // Ignore close errors on already-closed sockets.
        }
        fail(new Error("Gemini Live session closed"));
        return;
      }
      socket.send(
        JSON.stringify(
          buildLiveSetupMessage({
            model: args.model,
            voiceName: args.voiceName,
            thinkingLevel: args.thinkingLevel,
            instructions: args.instructions,
          }),
        ),
      );
    });

    let decodeChain: Promise<void> = Promise.resolve();
    socket.addEventListener("message", (event) => {
      const atMs = args.now();
      const rawData = event.data;
      decodeChain = decodeChain.then(async () => {
        if (args.isClosed()) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(await decodeWsData(rawData)) as unknown;
        } catch {
          return;
        }
        if (args.isClosed() || !isRecord(parsed)) return;
        if (parsed.setupComplete !== undefined && !settled) {
          settled = true;
          clearHandshakeTimer();
          signal.removeEventListener("abort", onAbort);
          resolve();
          return;
        }
        try {
          args.onMessage(parsed, atMs);
        } catch (error) {
          args.onTerminalError(
            error instanceof Error ? error : new Error("Gemini Live message handling failed"),
          );
        }
      });
    });

    socket.addEventListener("error", () => {
      const err = new Error("Gemini Live WebSocket error");
      decodeChain = decodeChain.then(() => {
        if (!settled) fail(err);
        else if (!args.isClosed()) args.onTerminalError(err);
      });
    });

    socket.addEventListener("close", (ev) => {
      const code = typeof ev.code === "number" ? ev.code : 1000;
      const err = new Error(`Gemini Live WebSocket closed (${code})`);
      decodeChain = decodeChain.then(() => {
        if (!settled) fail(err);
        else if (code === 1000 && args.isAwaitingClosingAudio?.()) args.onCleanClosingClose?.();
        else if (!args.isClosed()) args.onTerminalError(err);
        else args.onClosedAfterClose();
      });
    });
  });
}

/** Default undici WebSocket factory sending `x-goog-api-key` in request headers (never URL). */
export function defaultCreateLiveWebSocket(
  url: string,
  init: { headers: Record<string, string> },
): GeminiLiveSocket {
  return new UndiciWebSocket(url, { headers: init.headers }) as unknown as GeminiLiveSocket;
}

/** Race a promise against turn abort or a live-session failure wake signal. */
function raceWithLiveAbort<T>(args: {
  readonly promise: Promise<T>;
  readonly signal: AbortSignal;
  readonly getTerminalError: () => Error | null;
  readonly registerWake: (wake: (() => void) | null) => void;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Gemini Live turn aborted"));
    const onFail = () => reject(args.getTerminalError() ?? new Error("Gemini Live session closed"));
    args.signal.addEventListener("abort", onAbort, { once: true });
    args.registerWake(onFail);
    args.promise.then(
      (val) => {
        args.signal.removeEventListener("abort", onAbort);
        args.registerWake(null);
        resolve(val);
      },
      (err) => {
        args.signal.removeEventListener("abort", onAbort);
        args.registerWake(null);
        reject(err);
      },
    );
  });
}

/** Parse inline PCM audio chunks, output transcript text, and turnComplete from `serverContent`. */
export function parseLiveServerContent(serverContent: Record<string, unknown>): {
  readonly pcmChunks: Buffer[];
  readonly transcriptText: string | null;
  readonly turnComplete: boolean;
} {
  const pcmChunks: Buffer[] = [];
  const modelTurn = isRecord(serverContent.modelTurn) ? serverContent.modelTurn : undefined;
  if (modelTurn && Array.isArray(modelTurn.parts)) {
    for (const part of modelTurn.parts) {
      if (!isRecord(part)) continue;
      const inline = isRecord(part.inlineData) ? part.inlineData : undefined;
      if (inline && typeof inline.data === "string") {
        pcmChunks.push(Buffer.from(inline.data, "base64"));
      }
    }
  }
  const outTr = isRecord(serverContent.outputTranscription)
    ? serverContent.outputTranscription
    : undefined;
  return {
    pcmChunks,
    transcriptText: outTr && typeof outTr.text === "string" ? outTr.text : null,
    turnComplete: serverContent.turnComplete === true,
  };
}

/** Extract non-cancelled function calls from a `toolCall` payload, notifying scrubbed tool callbacks. */
export function parseLiveToolCallBatch(args: {
  readonly functionCalls: readonly unknown[];
  readonly turnCounter: number;
  readonly cancelledCallIds: ReadonlySet<string>;
  readonly invalidatedFinishIds: Set<string>;
  readonly scrub: (text: string) => string;
  readonly onToolCall?: (name: string, args: Record<string, unknown>) => void;
}): PendingLiveFunctionCall[] {
  const batch: PendingLiveFunctionCall[] = [];
  let skippedCancelledPrereq = false;
  for (const fc of args.functionCalls) {
    if (!isRecord(fc) || typeof fc.name !== "string") continue;
    const id = typeof fc.id === "string" ? fc.id : `call-${args.turnCounter}-${batch.length}`;
    if (args.cancelledCallIds.has(id)) {
      if (fc.name !== "finish") skippedCancelledPrereq = true;
      continue;
    }
    const callArgs = isRecord(fc.args) ? fc.args : {};
    args.onToolCall?.(fc.name, scrubToolArgs(callArgs, args.scrub));
    batch.push({ id, name: fc.name, args: callArgs });
  }
  if (skippedCancelledPrereq) {
    for (const call of batch) {
      if (call.name === "finish") args.invalidatedFinishIds.add(call.id);
    }
  }
  return batch;
}

/** Remove cancelled tool-call IDs from queued batches and pending call state. */
export function pruneCancelledLiveCalls(args: {
  readonly rawIds: readonly unknown[];
  readonly cancelledCallIds: Set<string>;
  readonly invalidatedFinishIds: Set<string>;
  readonly queuedCallBatches: PendingLiveFunctionCall[][];
  readonly pendingCalls: PendingLiveFunctionCall[];
}): PendingLiveFunctionCall[] {
  for (const rawId of args.rawIds) {
    if (typeof rawId === "string") args.cancelledCallIds.add(rawId);
  }
  for (let i = args.queuedCallBatches.length - 1; i >= 0; i -= 1) {
    const batch = args.queuedCallBatches[i]!;
    const cancelledNonFinish = batch.some(
      (c) => c.name !== "finish" && args.cancelledCallIds.has(c.id),
    );
    const remaining = batch.filter((c) => !args.cancelledCallIds.has(c.id));
    if (cancelledNonFinish) {
      for (const call of remaining) {
        if (call.name === "finish") args.invalidatedFinishIds.add(call.id);
      }
    }
    if (remaining.length === 0) args.queuedCallBatches.splice(i, 1);
    else args.queuedCallBatches[i] = remaining;
  }
  return args.pendingCalls.filter((c) => !args.cancelledCallIds.has(c.id));
}

/** Build the `toolResponse` acknowledgement sent for a `finish` call before closing audio. */
export function buildLiveFinishAckMessage(callId: string): Record<string, unknown> {
  return {
    toolResponse: {
      functionResponses: [
        {
          id: callId,
          name: "finish",
          response: {
            ok: true,
            instruction: "Report received. Say a brief one-sentence closing thought.",
          },
        },
      ],
    },
  };
}

/** Resolve a `zoom_crop` response frame from CDP zoom capture (raced against abort/failure) or executor ack. */
export async function resolveLiveZoomFrame(args: {
  readonly req: CuaTurnRequest;
  readonly zoomCall: PendingLiveFunctionCall;
  readonly actionCallIds: readonly string[];
  readonly signal: AbortSignal;
  readonly captureZoomCropNorm1000?: GeminiLiveProviderOptions["captureZoomCropNorm1000"];
  readonly getTerminalError: () => Error | null;
  readonly registerWake: (wake: (() => void) | null) => void;
}): Promise<string | null> {
  if (args.signal.aborted) throw new Error("Gemini Live turn aborted");
  const err = args.getTerminalError();
  if (err) throw err;
  if (args.captureZoomCropNorm1000) {
    const cropped = await raceWithLiveAbort({
      promise: args.captureZoomCropNorm1000(
        Number(args.zoomCall.args.x ?? 0),
        Number(args.zoomCall.args.y ?? 0),
        Number(args.zoomCall.args.w ?? 300),
        Number(args.zoomCall.args.h ?? 250),
      ),
      signal: args.signal,
      getTerminalError: args.getTerminalError,
      registerWake: args.registerWake,
    });
    return cropped.jpegB64;
  }
  for (const ack of args.req.previousExecution?.actions ?? []) {
    if (args.actionCallIds[ack.index] === args.zoomCall.id && ack.result?.kind === "frame") {
      return bufferToJpegB64(ack.result.screenshot);
    }
  }
  return null;
}

/** Deferred finish call held while prerequisite actions in the same tool batch execute. */
export interface DeferredLiveFinish {
  readonly call: PendingLiveFunctionCall;
  readonly report: string;
  readonly prereqIds: ReadonlySet<string>;
  invalidatedByCancel: boolean;
}

/** Update deferred-finish state when tool calls are cancelled by the server. */
export function applyDeferredFinishCancellation(
  deferred: DeferredLiveFinish | null,
  cancelledCallIds: ReadonlySet<string>,
): DeferredLiveFinish | null {
  if (deferred === null) return null;
  if (cancelledCallIds.has(deferred.call.id)) return null;
  for (const prereqId of deferred.prereqIds) {
    if (cancelledCallIds.has(prereqId)) {
      deferred.invalidatedByCancel = true;
      break;
    }
  }
  return deferred;
}

/** Append a failed tool response when a deferred finish is discarded due to failure or cancellation. */
export function appendDiscardedDeferredFinish(args: {
  readonly activeOutcomes: LiveToolResponseOutcome[];
  readonly deferredFinish: DeferredLiveFinish | null;
  readonly cancelledCallIds: ReadonlySet<string>;
  readonly hadFailure: boolean;
  readonly frameB64: string | null;
}): boolean {
  const { activeOutcomes, deferredFinish, cancelledCallIds, hadFailure, frameB64 } = args;
  if (deferredFinish === null || (!hadFailure && !deferredFinish.invalidatedByCancel)) return false;
  if (cancelledCallIds.has(deferredFinish.call.id)) return true;
  const hasAttachedFrame = activeOutcomes.some((o) => o.imageB64 !== undefined);
  activeOutcomes.push({
    call: deferredFinish.call,
    ok: false,
    error: deferredFinish.invalidatedByCancel
      ? "Deferred finish discarded because an earlier action in the batch was cancelled. Inspect the updated screen before finishing."
      : "Deferred finish discarded because an earlier action in the batch failed. Inspect the updated screen before finishing.",
    ...(frameB64 && !hasAttachedFrame ? { imageB64: frameB64 } : {}),
  });
  return true;
}

/** Wait for the next tool-call batch with abort and stall-recovery wiring. */
export function awaitLiveToolCallBatch(args: {
  readonly signal: AbortSignal;
  readonly turnAtWaitStart: number;
  readonly getTurnCounter: () => number;
  readonly isInactive: () => boolean;
  readonly now: () => number;
  readonly getLastActivityAt: () => number;
  readonly touchActivity: (atMs: number) => void;
  readonly pushFrame: () => Promise<void>;
  readonly sendNudge: () => void;
  readonly onAbortClose: () => void;
  readonly onExhausted: () => void;
  readonly registerWaiter: (
    resolve: ((calls: PendingLiveFunctionCall[]) => void) | null,
    reject: ((error: Error) => void) | null,
  ) => void;
}): Promise<PendingLiveFunctionCall[]> {
  return new Promise((resolve, reject) => {
    let stallTimer: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => {
      if (stallTimer !== undefined) clearInterval(stallTimer);
      args.signal.removeEventListener("abort", onAbort);
      args.registerWaiter(null, null);
    };
    const onAbort = () => {
      cleanup();
      args.onAbortClose();
      reject(new Error("Gemini Live turn aborted"));
    };
    args.signal.addEventListener("abort", onAbort, { once: true });
    stallTimer = startLiveStallRecoveryTimer({
      signal: args.signal,
      turnAtWaitStart: args.turnAtWaitStart,
      getTurnCounter: args.getTurnCounter,
      isInactive: args.isInactive,
      now: args.now,
      getLastActivityAt: args.getLastActivityAt,
      touchActivity: args.touchActivity,
      pushFrame: args.pushFrame,
      sendNudge: args.sendNudge,
      onExhausted: args.onExhausted,
    });
    args.registerWaiter(
      (batch) => {
        cleanup();
        resolve(batch);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/** Run a bounded stall-recovery timer while awaiting the next Gemini Live tool call batch. */
function startLiveStallRecoveryTimer(args: {
  readonly signal: AbortSignal;
  readonly turnAtWaitStart: number;
  readonly getTurnCounter: () => number;
  readonly isInactive: () => boolean;
  readonly now: () => number;
  readonly getLastActivityAt: () => number;
  readonly touchActivity: (atMs: number) => void;
  readonly pushFrame: () => Promise<void>;
  readonly sendNudge: () => void;
  readonly onExhausted: () => void;
}): ReturnType<typeof setInterval> {
  let nudges = 0;
  const timer = setInterval(() => {
    if (args.isInactive() || args.signal.aborted) return;
    if (args.now() - args.getLastActivityAt() <= 7_500) return;
    if (nudges >= 4) {
      args.onExhausted();
      return;
    }
    nudges += 1;
    args.touchActivity(args.now());
    void args
      .pushFrame()
      .catch(() => {})
      .finally(() => {
        if (args.isInactive() || args.signal.aborted) return;
        if (args.getTurnCounter() !== args.turnAtWaitStart) return;
        args.sendNudge();
      });
  }, 2_000);
  timer.unref?.();
  return timer;
}

/** Wrap a live session instance in the public `GeminiLiveProviderHandle` + `CuaProvider` adapter. */
export function wrapLiveSessionHandle(session: {
  readonly model: string;
  readonly resolvedEffort: ReasoningEffort;
  readonly interactionUsageIncomplete: boolean;
  readonly conversation: ActorConversation;
  nextTurn(req: CuaTurnRequest, signal: AbortSignal): Promise<CuaTurn>;
  close(): Promise<void>;
  getTranscripts(): LiveTranscriptEntry[];
  getMetrics(): GeminiLiveMetrics;
  estimateModalityCostUsd(wallSec: number): ModalityCostSummary;
}): GeminiLiveProviderHandle {
  const provider: CuaProvider = {
    id: "google-gemini-live",
    version: session.model,
    modelSettings: { reasoningEffort: session.resolvedEffort },
    capabilities: API_COMPUTER_USE_CAPABILITIES,
    requiresFrame: true,
    get interactionUsageIncomplete(): boolean {
      return session.interactionUsageIncomplete;
    },
    get conversation(): ActorConversation {
      return session.conversation;
    },
    nextTurn: (req, signal) => session.nextTurn(req, signal),
    close: () => session.close(),
  };
  return {
    provider,
    getTranscripts: () => session.getTranscripts(),
    getMetrics: () => session.getMetrics(),
    estimateModalityCostUsd: (wallSec: number) => session.estimateModalityCostUsd(wallSec),
  };
}
