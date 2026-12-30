// Session lifecycle helpers for `GeminiLiveSession`: post-toolCall usage settle wait,
// closing-audio wait, finish notices, transcript/report combination, and atomic diff-gate
// tool-response submission.

import { isRecord } from "../../run/type-guards.js";
import type { FrameDiffGate } from "./gemini-live-diff-gate.js";
import {
  applyDeferredFinishCancellation,
  appendDiscardedDeferredFinish,
  buildLiveFinishAckMessage,
  parseLiveServerContent,
  parseLiveToolCallBatch,
  pruneCancelledLiveCalls,
  resolveLiveZoomFrame,
  type DeferredLiveFinish,
  type GeminiLiveMetrics,
  type GeminiLiveProviderOptions,
  type LiveTranscriptEntry,
} from "./gemini-live-types.js";
import {
  buildLiveToolResponseMessage,
  buildPendingToolOutcomes,
  computeModalityCostUsd,
  normalizeLiveUsageTurn,
  type GeminiLiveUsageTurn,
  type LiveToolResponseOutcome,
  type PendingLiveFunctionCall,
} from "./gemini-live-wire.js";
import { scrubGeminiUrl } from "./google-provider.js";
import type { CuaTurn, CuaTurnRequest } from "./loop.js";

/** Select the last transmitted frame across active tool outcomes for diff-gate deduplication. */
function lastTransmittedToolFrame(
  outcomes: ReadonlyArray<{
    readonly call: { readonly name: string };
    readonly ok: boolean;
    readonly imageB64?: string | null | undefined;
  }>,
): { readonly b64: string; readonly holdZoomMs: number } | null {
  let transmitted: { b64: string; holdZoomMs: number } | null = null;
  for (const outcome of outcomes) {
    if (outcome.imageB64) {
      transmitted = {
        b64: outcome.imageB64,
        holdZoomMs: outcome.ok && outcome.call.name === "zoom_crop" ? 2_500 : 0,
      };
    }
  }
  return transmitted;
}

/**
 * Build outcomes for pending live tool calls (including zoom crops and invalidated deferred
 * finishes), commit diff-gate state atomically, and send the `toolResponse` packet.
 */
export async function dispatchLivePendingToolResponses(args: {
  readonly calls: readonly PendingLiveFunctionCall[];
  readonly actionCallIds: readonly string[];
  readonly invalidCalls: ReadonlyMap<string, string>;
  readonly getDeferredFinish: () => DeferredLiveFinish | null;
  readonly clearDeferredFinish: () => void;
  readonly req: CuaTurnRequest;
  readonly frameB64: string | null;
  readonly signal: AbortSignal;
  readonly sessionStartMs: number;
  readonly captureZoomCropNorm1000?: GeminiLiveProviderOptions["captureZoomCropNorm1000"];
  readonly diffGate: FrameDiffGate;
  readonly now: () => number;
  readonly cancelledCallIds: ReadonlySet<string>;
  readonly getTerminalError: () => Error | null;
  readonly registerClosingWake: (wake: (() => void) | null) => void;
  readonly bumpFrameEpoch: () => void;
  readonly assertSessionActive: () => Promise<void>;
  readonly beginNewTurn: () => void;
  readonly sendJson: (payload: Record<string, unknown>) => void;
}): Promise<boolean> {
  const initialDeferred = args.getDeferredFinish();
  const hasInvalidatedFinish =
    initialDeferred !== null &&
    initialDeferred.invalidatedByCancel &&
    !args.cancelledCallIds.has(initialDeferred.call.id);
  if (args.calls.length === 0 && !hasInvalidatedFinish) return false;

  const elapsedMs = Math.max(0, args.now() - args.sessionStartMs);
  const scrubbedUrl = scrubGeminiUrl(args.req.observation.url);
  const captureZoom = args.captureZoomCropNorm1000;
  const { outcomes } = await buildPendingToolOutcomes({
    calls: args.calls,
    actionCallIds: args.actionCallIds,
    invalidCalls: args.invalidCalls,
    req: args.req,
    frameB64: args.frameB64,
    resolveZoom: (zoomCall) =>
      resolveLiveZoomFrame({
        req: args.req,
        zoomCall,
        actionCallIds: args.actionCallIds,
        signal: args.signal,
        ...(captureZoom === undefined ? {} : { captureZoomCropNorm1000: captureZoom }),
        getTerminalError: args.getTerminalError,
        registerWake: args.registerClosingWake,
      }),
  });
  await args.assertSessionActive();
  const activeOutcomes = outcomes.filter((o) => !args.cancelledCallIds.has(o.call.id));
  const hadFailure = outcomes.some((o) => !o.ok);
  const currentDeferred = args.getDeferredFinish();
  const cancelledDeferred = currentDeferred?.invalidatedByCancel === true;
  const consumed = appendDiscardedDeferredFinish({
    activeOutcomes,
    deferredFinish: currentDeferred,
    cancelledCallIds: args.cancelledCallIds,
    hadFailure,
    frameB64: args.frameB64,
  });
  if (consumed) args.clearDeferredFinish();
  if (activeOutcomes.length === 0) return hadFailure || cancelledDeferred;

  await commitAndSendLiveToolOutcomes({
    activeOutcomes,
    elapsedMs,
    url: scrubbedUrl,
    diffGate: args.diffGate,
    now: args.now,
    cancelledCallIds: args.cancelledCallIds,
    bumpFrameEpoch: args.bumpFrameEpoch,
    assertSessionActive: args.assertSessionActive,
    beginNewTurn: args.beginNewTurn,
    sendJson: args.sendJson,
  });
  return hadFailure || cancelledDeferred;
}

/**
 * Prepare diff-gate state for the actual transmitted tool frame, recheck cancellations and session
 * health after async decoding, then commit diff-gate state atomically with sending `toolResponse`.
 */
async function commitAndSendLiveToolOutcomes(args: {
  readonly activeOutcomes: readonly LiveToolResponseOutcome[];
  readonly elapsedMs: number;
  readonly url: string;
  readonly diffGate: FrameDiffGate;
  readonly now: () => number;
  readonly cancelledCallIds: ReadonlySet<string>;
  readonly bumpFrameEpoch: () => void;
  readonly assertSessionActive: () => Promise<void>;
  readonly beginNewTurn: () => void;
  readonly sendJson: (payload: Record<string, unknown>) => void;
}): Promise<void> {
  let current = args.activeOutcomes;
  for (;;) {
    const candidate = lastTransmittedToolFrame(current);
    let commitFrame: (() => void) | undefined;
    if (candidate) {
      args.bumpFrameEpoch();
      commitFrame = (
        await args.diffGate.prepareToolResponseFrame(
          candidate.b64,
          args.now(),
          candidate.holdZoomMs,
        )
      ).commit;
    }
    await args.assertSessionActive();
    const surviving = current.filter((o) => !args.cancelledCallIds.has(o.call.id));
    if (surviving.length === 0) return;
    const survivingFrame = lastTransmittedToolFrame(surviving);
    if (
      survivingFrame?.b64 === candidate?.b64 &&
      survivingFrame?.holdZoomMs === candidate?.holdZoomMs
    ) {
      commitFrame?.();
      args.beginNewTurn();
      args.sendJson(
        buildLiveToolResponseMessage({
          outcomes: surviving,
          elapsedMs: args.elapsedMs,
          url: args.url,
        }),
      );
      return;
    }
    current = surviving;
  }
}

/** Combine a finish report with any spoken narration so recorder-free routes keep both. */
function combineLiveFinishMessage(finishReport: string, spokenLines: readonly string[]): string {
  const report = finishReport.trim();
  const spoken = spokenLines.join(" ").trim();
  if (report && spoken) return `${report}\n\nSpoken narration: ${spoken}`;
  return report || spoken;
}

/** Build the closing stream metrics and audio-recorder notices attached to a finished Live turn. */
function buildLiveFinishNotices(
  metrics: GeminiLiveMetrics,
  hasRecorder: boolean,
  extra?: { readonly decodeFailures?: number; readonly goAwayNotice?: string | null },
): Array<{ title: string; text: string }> {
  const cachePct = Math.round(metrics.cacheHitRatio * 1000) / 10;
  return [
    {
      title: "gemini live stream metrics",
      text: `framesSent=${metrics.framesSent}, framesSkippedDiffGate=${metrics.framesSkippedDiffGate}, inputTokens=${metrics.inputTokens}, cachedInputTokens=${metrics.cachedInputTokens}, cacheHitRatio=${cachePct}%`,
    },
    ...(hasRecorder
      ? []
      : [
          {
            title: "gemini live audio recorder",
            text: "No PCM audio recorder was attached on this route; spoken transcripts and screen frames were recorded.",
          },
        ]),
    ...(extra?.decodeFailures && extra.decodeFailures > 0
      ? [
          {
            title: "gemini live diff gate decoder",
            text: `JPEG luma decoding fell back to raw frame hashing ${extra.decodeFailures} ${extra.decodeFailures === 1 ? "time" : "times"}.`,
          },
        ]
      : []),
    ...(extra?.goAwayNotice
      ? [{ title: "gemini live session lifetime", text: extra.goAwayNotice }]
      : []),
  ];
}

/** Wait briefly for closing audio after `finish`, waking immediately on turnComplete, abort or socket failure. */
function waitForLiveClosingAudio(args: {
  readonly waitMs: number;
  readonly now?: () => number;
  readonly signal?: AbortSignal | undefined;
  readonly registerWake: (wake: (() => void) | null) => void;
  readonly registerTurnComplete: (notify: () => void) => void;
}): Promise<void> {
  return new Promise<void>((resolve) => {
    const now = args.now ?? Date.now;
    const deadlineMs = now() + args.waitMs;
    let done = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (grace !== undefined) clearTimeout(grace);
      args.signal?.removeEventListener("abort", finish);
      args.registerWake(null);
      resolve();
    };
    args.registerWake(finish);
    const timer = setTimeout(finish, args.waitMs);
    timer.unref?.();
    args.signal?.addEventListener("abort", finish, { once: true });
    args.registerTurnComplete(() => {
      if (done) return;
      const remainingMs = Math.max(0, deadlineMs - now());
      const graceMs = Math.min(800, remainingMs);
      if (graceMs <= 0) {
        finish();
        return;
      }
      clearTimeout(timer);
      grace = setTimeout(finish, graceMs);
      grace.unref?.();
    });
  });
}

/**
 * Wait briefly for `usageMetadata` and trailing transcription that Gemini Live emits right after
 * `toolCall`, bailing early after `idleSilenceMs` of audio, transcript or `turnComplete` silence
 * so silent chained tool calls (`providerRequestPending`) proceed promptly without burning the
 * full cap.
 */
export async function settleLiveTurnCalls(args: {
  readonly calls: readonly PendingLiveFunctionCall[];
  readonly waitMs: number;
  readonly idleSilenceMs?: number;
  readonly signal: AbortSignal;
  readonly isSettled: () => boolean;
  readonly registerWake: (wake: (() => void) | null) => void;
  readonly registerActivity?: (notify: (() => void) | null) => void;
  readonly assertSessionActive: () => Promise<void>;
  readonly cancelledCallIds: ReadonlySet<string>;
  readonly invalidatedFinishIds: Set<string>;
}): Promise<PendingLiveFunctionCall[]> {
  if (args.waitMs > 0 && !args.isSettled() && !args.signal.aborted) {
    await new Promise<void>((resolve) => {
      let done = false;
      let capTimer: ReturnType<typeof setTimeout> | undefined;
      let silenceTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        if (capTimer !== undefined) clearTimeout(capTimer);
        if (silenceTimer !== undefined) clearTimeout(silenceTimer);
        args.signal.removeEventListener("abort", finish);
        args.registerWake(null);
        args.registerActivity?.(null);
        resolve();
      };
      const maybeFinish = () => {
        if (args.isSettled() || args.signal.aborted) finish();
      };
      const silenceMs =
        args.idleSilenceMs !== undefined &&
        args.idleSilenceMs > 0 &&
        args.idleSilenceMs < args.waitMs
          ? args.idleSilenceMs
          : undefined;
      const armSilence = () => {
        if (done || silenceMs === undefined) return;
        if (silenceTimer !== undefined) clearTimeout(silenceTimer);
        silenceTimer = setTimeout(finish, silenceMs);
        silenceTimer.unref?.();
      };
      args.registerWake(maybeFinish);
      args.registerActivity?.(armSilence);
      capTimer = setTimeout(finish, args.waitMs);
      capTimer.unref?.();
      armSilence();
      args.signal.addEventListener("abort", finish, { once: true });
    });
    await args.assertSessionActive();
  }
  const surviving = args.calls.filter((c) => !args.cancelledCallIds.has(c.id));
  if (args.calls.some((c) => c.name !== "finish" && args.cancelledCallIds.has(c.id))) {
    for (const c of surviving) {
      if (c.name === "finish") args.invalidatedFinishIds.add(c.id);
    }
  }
  return surviving;
}

/** Flush buffered live narration text into one timestamped, scrubbed participant transcript entry. */
export function buildLiveTranscriptEntry(args: {
  readonly rawText: string;
  readonly startMs: number | null;
  readonly atMs: number;
  readonly sessionStartMs: number;
  readonly scrub: (text: string) => string;
}): LiveTranscriptEntry | null {
  const text = args.scrub(args.rawText.trim());
  if (!text) return null;
  return {
    tStartMs: args.startMs ?? Math.max(0, args.atMs - args.sessionStartMs),
    tEndMs: Math.max(0, args.atMs - args.sessionStartMs),
    speaker: "participant",
    text,
  };
}

/** Combine diff-gate counts with cumulative token/cache usage metrics. */
export function buildLiveMetrics(
  diffGate: FrameDiffGate,
  usageTurns: readonly GeminiLiveUsageTurn[],
  wallSec: number,
): GeminiLiveMetrics {
  const gate = diffGate.snapshot();
  const cost = computeModalityCostUsd(usageTurns, wallSec);
  return {
    ...gate,
    inputTokens: cost.inputTokens,
    cachedInputTokens: cost.cachedInputTokens,
    outputTokens: cost.outputTokens,
    cacheHitRatio: cost.cacheHitRatio,
    usageTurns: cost.usageTurns,
  };
}

/** Acknowledge `finish`, optionally capture closing audio, close the session, and return the final turn. */
export async function finishLiveSession(args: {
  readonly finishCall: PendingLiveFunctionCall | null;
  readonly finishReport: string;
  readonly spokenLines: readonly string[];
  readonly signal?: AbortSignal | undefined;
  readonly cancelledCallIds: ReadonlySet<string>;
  readonly closingAudioWaitMs: number;
  readonly now: () => number;
  readonly beginNewTurn: () => void;
  readonly sendJson: (payload: Record<string, unknown>) => void;
  readonly isClosed: () => boolean;
  readonly getTerminalError: () => Error | null;
  readonly setAwaitingClosingAudio: (awaiting: boolean) => void;
  readonly registerWake: (wake: (() => void) | null) => void;
  readonly registerTurnComplete: (notify: () => void) => void;
  readonly close: () => Promise<void>;
  readonly drainDeltaUsage: () => CuaTurn["usage"] | undefined;
  readonly takeClosingSpoken: () => string[];
  readonly getMetrics: () => GeminiLiveMetrics;
  readonly hasRecorder: boolean;
  readonly getDecodeFailures: () => number;
  readonly getGoAwayNotice: () => string | null;
  readonly scrub: (text: string) => string;
}): Promise<CuaTurn> {
  if (args.finishCall && !args.cancelledCallIds.has(args.finishCall.id)) {
    if (args.closingAudioWaitMs > 0) args.beginNewTurn();
    args.sendJson(buildLiveFinishAckMessage(args.finishCall.id));
    if (
      args.closingAudioWaitMs > 0 &&
      !args.signal?.aborted &&
      !args.getTerminalError() &&
      !args.isClosed()
    ) {
      args.setAwaitingClosingAudio(true);
      try {
        await waitForLiveClosingAudio({
          waitMs: args.closingAudioWaitMs,
          now: args.now,
          signal: args.signal,
          registerWake: args.registerWake,
          registerTurnComplete: args.registerTurnComplete,
        });
      } finally {
        args.setAwaitingClosingAudio(false);
      }
    }
  }
  const closedExternally = args.isClosed();
  await args.close();
  if (args.signal?.aborted) throw new Error("Gemini Live turn aborted");
  const terminalError = args.getTerminalError();
  if (terminalError) throw terminalError;
  if (closedExternally) throw new Error("Gemini Live session closed");
  const usage = args.drainDeltaUsage();
  const closingSpoken = args.takeClosingSpoken();
  const notices = buildLiveFinishNotices(args.getMetrics(), args.hasRecorder, {
    decodeFailures: args.getDecodeFailures(),
    goAwayNotice: args.getGoAwayNotice(),
  });
  return {
    actions: [],
    pendingSafetyChecks: [],
    done: true,
    message: args.scrub(
      combineLiveFinishMessage(args.finishReport, [...args.spokenLines, ...closingSpoken]),
    ),
    notices,
    ...(usage === undefined ? {} : { usage }),
  };
}

/** Send one direct JPEG frame over `realtimeInput` unless it duplicates the last sent frame. */
export async function pushLiveDirectVideoFrame(args: {
  readonly b64: string | null;
  readonly isOpen: () => boolean;
  readonly diffGate: FrameDiffGate;
  readonly bumpFrameEpoch: () => void;
  readonly now: () => number;
  readonly sendJson: (payload: Record<string, unknown>) => void;
}): Promise<void> {
  if (!args.b64 || !args.isOpen()) return;
  if (args.diffGate.isDuplicateOfLastSent(args.b64)) {
    args.diffGate.noteSuppressedDuplicate();
    return;
  }
  args.bumpFrameEpoch();
  await args.diffGate.recordDirectFrame(args.b64, args.now());
  if (!args.isOpen()) return;
  args.sendJson({ realtimeInput: { video: { mimeType: "image/jpeg", data: args.b64 } } });
}

/** Run one diff-gated idle video heartbeat tick when no action is in flight. */
export async function runLiveIdleVideoTick(args: {
  readonly isInactive: () => boolean;
  readonly isBusy: () => boolean;
  readonly getFrameEpoch: () => number;
  readonly setBusy: (busy: boolean) => void;
  readonly getCandidate: () => Promise<string | null>;
  readonly diffGate: FrameDiffGate;
  readonly now: () => number;
  readonly sendJson: (payload: Record<string, unknown>) => void;
  readonly onError: (error: Error) => void;
}): Promise<void> {
  if (args.isInactive() || args.isBusy()) return;
  const epoch = args.getFrameEpoch();
  args.setBusy(true);
  try {
    const candidate = await args.getCandidate();
    if (!candidate || args.isInactive() || args.getFrameEpoch() !== epoch) return;
    const decision = await args.diffGate.evaluateIdleFrame(candidate, args.now(), false);
    if (decision.send && !args.isInactive() && args.getFrameEpoch() === epoch) {
      decision.commit();
      args.sendJson({ realtimeInput: { video: { mimeType: "image/jpeg", data: candidate } } });
    }
  } catch (error) {
    args.onError(error instanceof Error ? error : new Error("Gemini Live idle tick failed"));
  } finally {
    args.setBusy(false);
  }
}

/** Mutable session state updated while dispatching one inbound Gemini Live server packet. */
export interface LiveServerMessageState {
  lastActivityAt: number;
  currentTurnSawOutput: boolean;
  currentTurnHasCompleteUsage: boolean;
  currentTurnCompleted: boolean;
  unsettledToolTurns: number;
  validUsageTurnCount: number;
  sawIncompleteUsage: boolean;
  sawUnbilledTurn: boolean;
  curTranscript: string;
  curTranscriptStartMs: number | null;
  goAwayNotice: string | null;
  pendingCalls: PendingLiveFunctionCall[];
  deferredFinish: DeferredLiveFinish | null;
  turnCompleteNotify: (() => void) | null;
  usageWaitWake: (() => void) | null;
  waitingResolver: ((calls: PendingLiveFunctionCall[]) => void) | null;
  waitingRejecter: ((error: Error) => void) | null;
}

/** Apply one parsed `BidiGenerateContent` server message to session state and wake waiters. */
export function applyLiveServerMessage(
  msg: Record<string, unknown>,
  atMs: number,
  state: LiveServerMessageState,
  ctx: {
    readonly sessionStartMs: number;
    readonly turnCounter: number;
    readonly recorder?: GeminiLiveProviderOptions["recorder"];
    readonly onToolCall?: GeminiLiveProviderOptions["onToolCall"];
    readonly scrub: (text: string) => string;
    readonly usageTurns: GeminiLiveUsageTurn[];
    readonly cancelledCallIds: Set<string>;
    readonly invalidatedFinishIds: Set<string>;
    readonly queuedCallBatches: PendingLiveFunctionCall[][];
    readonly onActivity: () => void;
    readonly flushTranscript: (ms: number) => void;
    readonly stopVideoLoop: () => void;
  },
): void {
  const serverContent = isRecord(msg.serverContent) ? msg.serverContent : undefined;
  if (serverContent) {
    const parsed = parseLiveServerContent(serverContent);
    for (const chunk of parsed.pcmChunks) {
      state.lastActivityAt = atMs;
      state.currentTurnSawOutput = true;
      ctx.recorder?.appendPcm(chunk, atMs);
      ctx.onActivity();
    }
    if (parsed.transcriptText !== null) {
      if (state.curTranscriptStartMs === null) {
        state.curTranscriptStartMs = Math.max(0, atMs - ctx.sessionStartMs);
      }
      state.curTranscript += parsed.transcriptText;
      if (parsed.transcriptText.length > 0) {
        state.currentTurnSawOutput = true;
        ctx.onActivity();
      }
      state.lastActivityAt = atMs;
    }
    if (parsed.turnComplete) {
      state.currentTurnCompleted = true;
      ctx.flushTranscript(atMs);
      ctx.onActivity();
      const notify = state.turnCompleteNotify;
      state.turnCompleteNotify = null;
      notify?.();
    }
  }

  if (isRecord(msg.goAway)) {
    const timeLeft = typeof msg.goAway.timeLeft === "string" ? msg.goAway.timeLeft : "soon";
    state.goAwayNotice = `Gemini Live server signalled goAway (timeLeft=${timeLeft}).`;
    ctx.stopVideoLoop();
  }

  if (msg.usageMetadata !== undefined) {
    const normalized = normalizeLiveUsageTurn(msg.usageMetadata);
    if (normalized && normalized.complete) {
      ctx.usageTurns.push(msg.usageMetadata as GeminiLiveUsageTurn);
      state.validUsageTurnCount += 1;
      state.currentTurnHasCompleteUsage = true;
      state.unsettledToolTurns = 0;
      const wake = state.usageWaitWake;
      state.usageWaitWake = null;
      wake?.();
    } else {
      state.sawIncompleteUsage = true;
      if (normalized) ctx.usageTurns.push(msg.usageMetadata as GeminiLiveUsageTurn);
    }
  }

  const toolCallCancellation = isRecord(msg.toolCallCancellation)
    ? msg.toolCallCancellation
    : undefined;
  if (toolCallCancellation && Array.isArray(toolCallCancellation.ids)) {
    state.pendingCalls = pruneCancelledLiveCalls({
      rawIds: toolCallCancellation.ids,
      cancelledCallIds: ctx.cancelledCallIds,
      invalidatedFinishIds: ctx.invalidatedFinishIds,
      queuedCallBatches: ctx.queuedCallBatches,
      pendingCalls: state.pendingCalls,
    });
    state.deferredFinish = applyDeferredFinishCancellation(
      state.deferredFinish,
      ctx.cancelledCallIds,
    );
    state.usageWaitWake?.();
  }

  const toolCall = isRecord(msg.toolCall) ? msg.toolCall : undefined;
  if (toolCall && Array.isArray(toolCall.functionCalls)) {
    state.lastActivityAt = atMs;
    const batch = parseLiveToolCallBatch({
      functionCalls: toolCall.functionCalls,
      turnCounter: ctx.turnCounter,
      cancelledCallIds: ctx.cancelledCallIds,
      invalidatedFinishIds: ctx.invalidatedFinishIds,
      scrub: ctx.scrub,
      ...(ctx.onToolCall === undefined ? {} : { onToolCall: ctx.onToolCall }),
    });
    if (batch.length > 0) {
      if (state.currentTurnCompleted) {
        if (state.currentTurnSawOutput && !state.currentTurnHasCompleteUsage) {
          state.sawUnbilledTurn = true;
        }
        state.currentTurnCompleted = false;
        state.currentTurnHasCompleteUsage = false;
      }
      state.currentTurnSawOutput = true;
      if (state.waitingResolver) {
        const resolveWait = state.waitingResolver;
        state.waitingResolver = null;
        state.waitingRejecter = null;
        resolveWait(batch);
      } else {
        ctx.queuedCallBatches.push(batch);
      }
    }
  }
}
