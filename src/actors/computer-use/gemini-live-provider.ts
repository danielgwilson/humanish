// Google Gemini Live streaming video + 24 kHz spoken think-aloud computer-use provider.
// Connects directly to `BidiGenerateContent` over undici WebSocket (zero external SDK, key sent
// via `x-goog-api-key` header and never in URL query params), gates idle video frames through a
// perceptual pixel block diff-gate (`<= 0.33` frames per second when idle), avoids double-sending
// post-action JPEGs in both `realtimeInput` and `FunctionResponse.parts`, captures 24 kHz mono PCM
// into SyncPcmRecorder, and scrubs every outbound URL and inbound transcript or report.
//
// Model fit note: `gemini-live-1` excels at conversational and think-aloud web UX studies
// (`tau-USI` 74.0), while `gpt-6.1-terra` and `claude-sonnet-5-6` remain recommended for
// keyboard-first accessibility studies.

import type { ActorConversation } from "../contract.js";
import type { ReasoningEffort } from "../reasoning-effort.js";
import { DEFAULT_IDLE_HEARTBEAT_MS, FrameDiffGate } from "./gemini-live-diff-gate.js";
import {
  applyLiveServerMessage,
  buildLiveMetrics,
  buildLiveTranscriptEntry,
  dispatchLivePendingToolResponses,
  finishLiveSession,
  pushLiveDirectVideoFrame,
  runLiveIdleVideoTick,
  settleLiveTurnCalls,
  type LiveServerMessageState,
} from "./gemini-live-session-helpers.js";
import {
  awaitLiveToolCallBatch,
  defaultCreateLiveWebSocket,
  handshakeGeminiLiveSocket,
  wrapLiveSessionHandle,
  type DeferredLiveFinish,
  type GeminiLiveMetrics,
  type GeminiLiveProviderHandle,
  type GeminiLiveProviderOptions,
  type GeminiLiveSocket,
  type LiveTranscriptEntry,
} from "./gemini-live-types.js";
import {
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_GEMINI_LIVE_VOICE,
  INITIAL_FRAME_SETTLE_MS,
  aggregateLiveDeltaUsage,
  bufferToJpegB64,
  buildLiveUserTextMessage,
  computeModalityCostUsd,
  geminiLiveThinkingLevel,
  hasUndrainedCompleteLiveUsage,
  makeLiveScrubber,
  mapLiveCallsToActions,
  type GeminiLiveUsageTurn,
  type ModalityCostSummary,
  type PendingLiveFunctionCall,
} from "./gemini-live-wire.js";
import { frameDimensions } from "./google-wire.js";
import type { CuaTurn, CuaTurnRequest } from "./loop.js";
import { defaultDelay } from "./provider-http.js";

export { DEFAULT_GEMINI_LIVE_MODEL } from "./gemini-live-wire.js";
export type {
  GeminiLiveMetrics,
  GeminiLiveProviderHandle,
  GeminiLiveProviderOptions,
  GeminiLiveSocket,
  LiveTranscriptEntry,
} from "./gemini-live-types.js";

const GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const WS_OPEN = 1;
// BidiGenerateContent commonly chains 4 to 10 silent tool calls inside one server turn before
// emitting combined usageMetadata; allow up to 12 pending tool calls while still failing closed.
const MAX_CONSECUTIVE_PENDING_USAGE_TURNS = 12;
const DEFAULT_USAGE_SETTLE_WAIT_MS = 3_500;
const DEFAULT_USAGE_SETTLE_SILENCE_MS = 450;

class GeminiLiveSession implements LiveServerMessageState {
  readonly model: string;
  readonly resolvedEffort: ReasoningEffort;
  private readonly thinkingLevel: "LOW" | "MEDIUM" | "HIGH";
  private readonly voiceName: string;
  private readonly now: () => number;
  private readonly delayFn: (ms: number) => Promise<void>;
  private readonly initialSettleMs: number;
  private readonly closingAudioWaitMs: number;
  private readonly usageSettleWaitMs: number;
  private readonly usageSettleSilenceMs: number;
  private readonly idlePollMs: number;
  private readonly createWebSocket: NonNullable<GeminiLiveProviderOptions["createWebSocket"]>;
  private readonly scrub: (text: string) => string;
  private readonly diffGate: FrameDiffGate;

  private ws: GeminiLiveSocket | undefined;
  private videoTimer: ReturnType<typeof setInterval> | undefined;
  private sessionStartMs: number;
  private closed = false;
  private connected = false;
  private inFlightAction = false;
  private idleTickBusy = false;
  private frameEpoch = 0;
  private terminalError: Error | null = null;
  pendingCalls: PendingLiveFunctionCall[] = [];
  private pendingActionCallIds: string[] = [];
  private pendingInvalidCalls: ReadonlyMap<string, string> = new Map();
  deferredFinish: DeferredLiveFinish | null = null;
  lastActivityAt: number;
  private turnCounter = 0;

  private readonly transcripts: LiveTranscriptEntry[] = [];
  private readonly usageTurns: GeminiLiveUsageTurn[] = [];
  private readonly requests: ActorConversation["requests"] = [];
  private readonly queuedCallBatches: PendingLiveFunctionCall[][] = [];
  private readonly cancelledCallIds = new Set<string>();
  private readonly invalidatedFinishIds = new Set<string>();
  private readonly turnTranscriptBuffer: string[] = [];

  curTranscript = "";
  curTranscriptStartMs: number | null = null;
  private lastReportedUsageTurnIdx = 0;
  sawIncompleteUsage = false;
  sawUnbilledTurn = false;
  currentTurnSawOutput = false;
  currentTurnHasCompleteUsage = false;
  currentTurnCompleted = false;
  unsettledToolTurns = 0;
  validUsageTurnCount = 0;
  waitingResolver: ((calls: PendingLiveFunctionCall[]) => void) | null = null;
  waitingRejecter: ((error: Error) => void) | null = null;
  turnCompleteNotify: (() => void) | null = null;
  private closingWaitWake: (() => void) | null = null;
  usageWaitWake: (() => void) | null = null;
  private settleActivityNotify: (() => void) | null = null;
  private awaitingClosingAudio = false;
  goAwayNotice: string | null = null;

  constructor(private readonly options: GeminiLiveProviderOptions) {
    this.model = options.model ?? DEFAULT_GEMINI_LIVE_MODEL;
    this.thinkingLevel = geminiLiveThinkingLevel(options.reasoningEffort);
    this.resolvedEffort = options.reasoningEffort ?? "low";
    this.voiceName = options.voiceName ?? DEFAULT_GEMINI_LIVE_VOICE;
    this.now = options.now ?? Date.now;
    this.delayFn = options.delayFn ?? defaultDelay;
    this.initialSettleMs = options.initialSettleMs ?? INITIAL_FRAME_SETTLE_MS;
    this.closingAudioWaitMs = options.closingAudioWaitMs ?? 4_000;
    this.usageSettleWaitMs =
      options.usageSettleWaitMs ??
      (this.closingAudioWaitMs === 0 ? 0 : DEFAULT_USAGE_SETTLE_WAIT_MS);
    this.usageSettleSilenceMs = options.usageSettleSilenceMs ?? DEFAULT_USAGE_SETTLE_SILENCE_MS;
    this.idlePollMs = options.idlePollMs ?? 1_000;
    this.createWebSocket = options.createWebSocket ?? defaultCreateLiveWebSocket;
    this.scrub = makeLiveScrubber(options.apiKey, options.secrets, options.scrubText);
    this.sessionStartMs = options.clockOriginMs ?? this.now();
    this.lastActivityAt = this.now();
    const { blockDiffTolerance, minChangedBlocks, decodeGridFn } = options;
    this.diffGate = new FrameDiffGate({
      idleHeartbeatMs: options.idleHeartbeatMs ?? DEFAULT_IDLE_HEARTBEAT_MS,
      ...(blockDiffTolerance === undefined ? {} : { blockDiffTolerance }),
      ...(minChangedBlocks === undefined ? {} : { minChangedBlocks }),
      ...(decodeGridFn === undefined ? {} : { decodeGridFn }),
    });
  }

  get interactionUsageIncomplete(): boolean {
    return (
      this.sawIncompleteUsage ||
      this.sawUnbilledTurn ||
      ((this.closed || this.terminalError !== null) &&
        ((this.currentTurnSawOutput && !this.currentTurnHasCompleteUsage) ||
          this.unsettledToolTurns > 0 ||
          hasUndrainedCompleteLiveUsage(this.usageTurns, this.lastReportedUsageTurnIdx) ||
          (this.turnCounter > 0 && this.validUsageTurnCount === 0)))
    );
  }

  private beginNewServerTurnUsageTracking(): void {
    if (this.currentTurnSawOutput && !this.currentTurnHasCompleteUsage) {
      if (this.currentTurnCompleted) {
        this.sawUnbilledTurn = true;
      } else if (this.unsettledToolTurns === 0) {
        this.unsettledToolTurns = 1;
      }
    }
    this.currentTurnSawOutput = false;
    this.currentTurnHasCompleteUsage = false;
    this.currentTurnCompleted = false;
  }

  get conversation(): ActorConversation {
    return {
      mode: "explicit_context",
      explicitReason: "stateless_api",
      summarizedTurns: 0,
      requests: this.requests.map((r) => ({ ...r })),
    };
  }

  getTranscripts(): LiveTranscriptEntry[] {
    return [...this.transcripts];
  }

  getMetrics(): GeminiLiveMetrics {
    return buildLiveMetrics(
      this.diffGate,
      this.usageTurns,
      (this.now() - this.sessionStartMs) / 1000,
    );
  }

  estimateModalityCostUsd(wallSec: number): ModalityCostSummary {
    return computeModalityCostUsd(this.usageTurns, wallSec);
  }

  private flushTranscript(atMs: number): void {
    const entry = buildLiveTranscriptEntry({
      rawText: this.curTranscript,
      startMs: this.curTranscriptStartMs,
      atMs,
      sessionStartMs: this.sessionStartMs,
      scrub: this.scrub,
    });
    this.curTranscript = "";
    this.curTranscriptStartMs = null;
    if (!entry) return;
    this.transcripts.push(entry);
    this.turnTranscriptBuffer.push(entry.text);
    this.options.onTranscript?.(entry);
  }

  private socketOpen(): boolean {
    return !this.closed && this.ws?.readyState === WS_OPEN;
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.socketOpen()) return;
    this.ws!.send(JSON.stringify(payload));
  }

  private pushDirectVideoFrame(b64: string | null): Promise<void> {
    return pushLiveDirectVideoFrame({
      b64,
      isOpen: () => this.socketOpen(),
      diffGate: this.diffGate,
      bumpFrameEpoch: () => {
        this.frameEpoch += 1;
      },
      now: this.now,
      sendJson: (payload) => this.sendJson(payload),
    });
  }

  private takeDeferredFinish(): DeferredLiveFinish | null {
    const deferred = this.deferredFinish;
    this.deferredFinish = null;
    return deferred;
  }

  private setDeferredFinish(
    call: PendingLiveFunctionCall | null,
    report: string | null,
    prereqIds: Iterable<string>,
  ): void {
    this.deferredFinish =
      call === null
        ? null
        : { call, report: report ?? "", prereqIds: new Set(prereqIds), invalidatedByCancel: false };
  }

  private runIdleVideoTick(): Promise<void> {
    return runLiveIdleVideoTick({
      isInactive: () => this.inFlightAction || !this.socketOpen(),
      isBusy: () => this.idleTickBusy,
      getFrameEpoch: () => this.frameEpoch,
      setBusy: (busy) => {
        this.idleTickBusy = busy;
      },
      getCandidate: async () =>
        this.options.getLatestFrameB64?.() ?? (await this.options.refreshFrameB64?.()) ?? null,
      diffGate: this.diffGate,
      now: this.now,
      sendJson: (payload) => this.sendJson(payload),
      onError: (err) => this.failSession(err),
    });
  }

  private stopVideoLoop(): void {
    if (this.videoTimer !== undefined) {
      clearInterval(this.videoTimer);
      this.videoTimer = undefined;
    }
  }

  private rejectWaiter(err: Error): void {
    if (!this.waitingRejecter) return;
    const reject = this.waitingRejecter;
    this.waitingResolver = null;
    this.waitingRejecter = null;
    reject(err);
  }

  private disposeSocket(): void {
    const socket = this.ws;
    this.ws = undefined;
    try {
      socket?.close();
    } catch {
      // Ignore close races on already-closed sockets.
    }
  }

  private wakePendingWaits(): void {
    const closingWake = this.closingWaitWake;
    this.closingWaitWake = null;
    closingWake?.();
    const usageWake = this.usageWaitWake;
    this.usageWaitWake = null;
    usageWake?.();
    this.settleActivityNotify = null;
  }

  private failSession(err: Error): void {
    const terminal =
      this.goAwayNotice && !err.message.includes("goAway")
        ? new Error(`${err.message} (${this.goAwayNotice})`)
        : err;
    if (!this.terminalError) this.terminalError = terminal;
    this.stopVideoLoop();
    this.inFlightAction = false;
    this.disposeSocket();
    this.rejectWaiter(this.terminalError);
    this.wakePendingWaits();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.currentTurnSawOutput && !this.currentTurnHasCompleteUsage) {
      this.sawUnbilledTurn = true;
    }
    this.inFlightAction = false;
    this.stopVideoLoop();
    try {
      this.flushTranscript(this.now());
    } finally {
      this.disposeSocket();
      this.rejectWaiter(new Error("Gemini Live session closed"));
      this.wakePendingWaits();
    }
  }

  private handleServerMessage(msg: Record<string, unknown>, atMs: number): void {
    applyLiveServerMessage(msg, atMs, this, {
      sessionStartMs: this.sessionStartMs,
      turnCounter: this.turnCounter,
      ...(this.options.recorder === undefined ? {} : { recorder: this.options.recorder }),
      ...(this.options.onToolCall === undefined ? {} : { onToolCall: this.options.onToolCall }),
      scrub: this.scrub,
      usageTurns: this.usageTurns,
      cancelledCallIds: this.cancelledCallIds,
      invalidatedFinishIds: this.invalidatedFinishIds,
      queuedCallBatches: this.queuedCallBatches,
      onActivity: () => this.settleActivityNotify?.(),
      flushTranscript: (ms) => this.flushTranscript(ms),
      stopVideoLoop: () => this.stopVideoLoop(),
    });
  }

  private async connect(instructions: string, signal: AbortSignal): Promise<void> {
    if (this.connected) return;
    if (this.closed) throw new Error("Gemini Live session closed");
    if (this.terminalError) throw this.terminalError;
    if (signal.aborted) {
      await this.close();
      throw new Error("Gemini Live turn aborted");
    }
    if (!this.options.apiKey.trim()) {
      throw new Error("Gemini Live requires a non-empty API key.");
    }
    this.sessionStartMs = this.options.clockOriginMs ?? this.now();
    this.options.recorder?.resetStart(this.sessionStartMs);

    const socket = this.createWebSocket(GEMINI_LIVE_WS_BASE, {
      headers: { "x-goog-api-key": this.options.apiKey },
    });
    this.ws = socket;

    await handshakeGeminiLiveSocket({
      socket,
      model: this.model,
      voiceName: this.voiceName,
      thinkingLevel: this.thinkingLevel,
      instructions,
      signal,
      now: this.now,
      ...(this.options.handshakeTimeoutMs === undefined
        ? {}
        : { timeoutMs: this.options.handshakeTimeoutMs }),
      isClosed: () => this.closed,
      isAwaitingClosingAudio: () => this.awaitingClosingAudio,
      onCleanClosingClose: () => {
        const wake = this.closingWaitWake;
        this.closingWaitWake = null;
        wake?.();
      },
      onMessage: (parsed, atMs) => this.handleServerMessage(parsed, atMs),
      onTerminalError: (err) => this.failSession(err),
      onClosedAfterClose: () => this.stopVideoLoop(),
    });
    this.connected = true;
  }

  private startVideoLoop(): void {
    if (this.videoTimer !== undefined || this.closed) return;
    this.videoTimer = setInterval(() => {
      void this.runIdleVideoTick();
    }, this.idlePollMs);
    this.videoTimer.unref?.();
  }

  private waitForToolCalls(
    signal: AbortSignal,
    currentFrameB64: string | null,
  ): Promise<PendingLiveFunctionCall[]> {
    if (signal.aborted) {
      void this.close();
      return Promise.reject(new Error("Gemini Live turn aborted"));
    }
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (this.closed) return Promise.reject(new Error("Gemini Live session closed"));
    while (this.queuedCallBatches.length > 0) {
      const next = this.queuedCallBatches.shift()!.filter((c) => !this.cancelledCallIds.has(c.id));
      if (next.length > 0) return Promise.resolve(next);
    }

    return awaitLiveToolCallBatch({
      signal,
      turnAtWaitStart: this.turnCounter,
      getTurnCounter: () => this.turnCounter,
      isInactive: () => this.closed || this.inFlightAction,
      now: this.now,
      getLastActivityAt: () => this.lastActivityAt,
      touchActivity: (atMs) => {
        this.lastActivityAt = atMs;
      },
      pushFrame: () =>
        this.pushDirectVideoFrame(this.options.getLatestFrameB64?.() ?? currentFrameB64),
      sendNudge: () =>
        this.sendJson(
          buildLiveUserTextMessage(
            "Continue based on the live screen: narrate briefly and call your next browser tool, or call finish(report) if done.",
          ),
        ),
      onAbortClose: () => {
        void this.close();
      },
      onExhausted: () =>
        this.failSession(
          new Error("Gemini Live turn stalled with no tool call after recovery nudges."),
        ),
      registerWaiter: (resolve, reject) => {
        this.waitingResolver = resolve;
        this.waitingRejecter = reject;
      },
    });
  }

  private drainDeltaUsage(): CuaTurn["usage"] | undefined {
    const usage = aggregateLiveDeltaUsage(this.usageTurns, this.lastReportedUsageTurnIdx);
    this.lastReportedUsageTurnIdx = this.usageTurns.length;
    return usage;
  }

  private async assertSessionActive(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      await this.close();
      throw new Error("Gemini Live turn aborted");
    }
    if (this.terminalError) throw this.terminalError;
    if (this.closed) throw new Error("Gemini Live session closed");
  }

  private sendPendingToolResponses(
    req: CuaTurnRequest,
    frameB64: string | null,
    signal: AbortSignal,
  ): Promise<boolean> {
    const calls = this.pendingCalls.filter((c) => !this.cancelledCallIds.has(c.id));
    const actionCallIds = this.pendingActionCallIds;
    const invalidCalls = this.pendingInvalidCalls;
    this.pendingCalls = [];
    this.pendingActionCallIds = [];
    this.pendingInvalidCalls = new Map();
    return dispatchLivePendingToolResponses({
      calls,
      actionCallIds,
      invalidCalls,
      getDeferredFinish: () => this.deferredFinish,
      clearDeferredFinish: () => {
        this.deferredFinish = null;
      },
      req,
      frameB64,
      signal,
      sessionStartMs: this.sessionStartMs,
      ...(this.options.captureZoomCropNorm1000 === undefined
        ? {}
        : { captureZoomCropNorm1000: this.options.captureZoomCropNorm1000 }),
      diffGate: this.diffGate,
      now: this.now,
      cancelledCallIds: this.cancelledCallIds,
      getTerminalError: () => this.terminalError,
      registerClosingWake: (wake) => {
        this.closingWaitWake = wake;
      },
      bumpFrameEpoch: () => {
        this.frameEpoch += 1;
      },
      assertSessionActive: () => this.assertSessionActive(signal),
      beginNewTurn: () => this.beginNewServerTurnUsageTracking(),
      sendJson: (payload) => this.sendJson(payload),
    });
  }

  private finishSession(
    finishCall: PendingLiveFunctionCall | null,
    finishReport: string,
    spokenLines: readonly string[],
    signal?: AbortSignal,
  ): Promise<CuaTurn> {
    return finishLiveSession({
      finishCall,
      finishReport,
      spokenLines,
      signal,
      cancelledCallIds: this.cancelledCallIds,
      closingAudioWaitMs: this.closingAudioWaitMs,
      now: this.now,
      beginNewTurn: () => this.beginNewServerTurnUsageTracking(),
      sendJson: (payload) => this.sendJson(payload),
      isClosed: () => this.closed,
      getTerminalError: () => this.terminalError,
      setAwaitingClosingAudio: (awaiting) => {
        this.awaitingClosingAudio = awaiting;
      },
      registerWake: (wake) => {
        this.closingWaitWake = wake;
      },
      registerTurnComplete: (notify) => {
        this.turnCompleteNotify = notify;
      },
      close: () => this.close(),
      drainDeltaUsage: () => this.drainDeltaUsage(),
      takeClosingSpoken: () =>
        this.turnTranscriptBuffer.splice(0, this.turnTranscriptBuffer.length),
      getMetrics: () => this.getMetrics(),
      hasRecorder: this.options.recorder !== undefined,
      getDecodeFailures: () => this.diffGate.decodeFailures,
      getGoAwayNotice: () => this.goAwayNotice,
      scrub: this.scrub,
    });
  }

  private buildActionTurn(actions: CuaTurn["actions"], spokenLines: readonly string[]): CuaTurn {
    const usage = this.drainDeltaUsage();
    let continuingTurn = false;
    if (!this.currentTurnHasCompleteUsage || usage === undefined) {
      // Every valid non-finish tool (including zoom_crop -> zoom) emits at least one action.
      // Only an open server turn (no turnComplete yet) may continue across toolResponse.
      if (
        !this.currentTurnCompleted &&
        actions.length > 0 &&
        this.unsettledToolTurns < MAX_CONSECUTIVE_PENDING_USAGE_TURNS
      ) {
        this.unsettledToolTurns += 1;
        continuingTurn = true;
      } else {
        this.sawUnbilledTurn = true;
      }
    }
    return {
      actions,
      pendingSafetyChecks: [],
      done: false,
      ...(spokenLines.length > 0 ? { message: this.scrub(spokenLines.join(" ")) } : {}),
      ...(usage === undefined ? {} : { usage }),
      ...(continuingTurn ? { providerRequestPending: true as const } : {}),
    };
  }

  async nextTurn(req: CuaTurnRequest, signal: AbortSignal): Promise<CuaTurn> {
    await this.assertSessionActive(signal);
    this.inFlightAction = true;
    this.frameEpoch += 1;
    this.turnCounter += 1;
    const dims = frameDimensions(req.observation.screenshot);
    const vw = this.options.viewportWidth ?? dims.width;
    const vh = this.options.viewportHeight ?? dims.height;
    const frameB64 =
      req.observation.screenshot && req.observation.screenshot.byteLength > 0
        ? await bufferToJpegB64(req.observation.screenshot)
        : (this.options.getLatestFrameB64?.() ?? null);

    await this.assertSessionActive(signal);

    if (!this.connected) {
      await this.connect(req.instructions, signal);
      await this.pushDirectVideoFrame(frameB64);
      if (this.initialSettleMs > 0) await this.delayFn(this.initialSettleMs);
      await this.assertSessionActive(signal);
      this.sendJson(
        buildLiveUserTextMessage(
          "The app is live on screen right now. Look closely at what is actually on screen, narrate aloud in one short sentence, and execute your first browser action.",
        ),
      );
      this.startVideoLoop();
    } else if (this.pendingCalls.length > 0 || this.deferredFinish?.invalidatedByCancel === true) {
      await this.sendPendingToolResponses(req, frameB64, signal);
    }

    if (this.deferredFinish !== null) {
      if (this.deferredFinish.invalidatedByCancel) {
        await this.sendPendingToolResponses(req, frameB64, signal);
      } else {
        const deferred = this.takeDeferredFinish()!;
        if (!this.cancelledCallIds.has(deferred.call.id)) {
          this.flushTranscript(this.now());
          const spoken = this.turnTranscriptBuffer.splice(0, this.turnTranscriptBuffer.length);
          return this.finishSession(deferred.call, deferred.report, spoken, signal);
        }
      }
    }

    this.inFlightAction = false;
    let invalidAttempts = 0;
    let cancelledBatches = 0;
    while (invalidAttempts < 3) {
      const rawCalls = await this.waitForToolCalls(signal, frameB64);
      this.inFlightAction = true;
      const calls = await settleLiveTurnCalls({
        calls: rawCalls,
        waitMs: this.usageSettleWaitMs,
        idleSilenceMs: this.usageSettleSilenceMs,
        signal,
        isSettled: () =>
          this.currentTurnHasCompleteUsage ||
          this.closed ||
          this.terminalError !== null ||
          rawCalls.every((c) => this.cancelledCallIds.has(c.id)),
        registerWake: (wake) => {
          this.usageWaitWake = wake;
        },
        registerActivity: (notify) => {
          this.settleActivityNotify = notify;
        },
        assertSessionActive: () => this.assertSessionActive(signal),
        cancelledCallIds: this.cancelledCallIds,
        invalidatedFinishIds: this.invalidatedFinishIds,
      });
      if (calls.length === 0) {
        cancelledBatches += 1;
        this.inFlightAction = false;
        if (this.currentTurnCompleted || this.currentTurnHasCompleteUsage) {
          this.beginNewServerTurnUsageTracking();
        }
        if (cancelledBatches >= 3) {
          throw new Error(
            "Gemini Live cancelled repeated tool-call batches without executable actions.",
          );
        }
        continue;
      }
      const mapped = mapLiveCallsToActions(calls, vw, vh, this.invalidatedFinishIds);
      this.flushTranscript(this.now());
      const spokenLines = this.turnTranscriptBuffer.splice(0, this.turnTranscriptBuffer.length);
      this.requests.push({
        mode: "explicit_context",
        carriedExchanges: this.turnCounter,
        carriedScreenshots: 1,
        requestBytes: frameB64 ? Math.round((frameB64.length * 3) / 4) : 0,
      });
      if (
        mapped.finishCall !== null &&
        mapped.actions.length === 0 &&
        mapped.invalidCalls.size === 0
      ) {
        return this.finishSession(
          mapped.finishCall,
          mapped.finishReport ?? "",
          spokenLines,
          signal,
        );
      }
      if (mapped.actions.length === 0 && mapped.invalidCalls.size > 0) {
        invalidAttempts += 1;
        this.inFlightAction = true;
        this.pendingCalls = calls.filter((c) => c !== mapped.finishCall);
        this.pendingActionCallIds = [];
        this.pendingInvalidCalls = mapped.invalidCalls;
        this.setDeferredFinish(
          mapped.finishCall,
          mapped.finishReport,
          this.pendingCalls.map((c) => c.id),
        );
        await this.sendPendingToolResponses(req, frameB64, signal);
        this.inFlightAction = false;
        continue;
      }
      if (mapped.finishCall !== null && mapped.actions.length > 0) {
        this.setDeferredFinish(mapped.finishCall, mapped.finishReport, mapped.actionCallIds);
      }
      this.pendingCalls = calls.filter((c) => c !== mapped.finishCall);
      this.pendingActionCallIds = mapped.actionCallIds;
      this.pendingInvalidCalls = mapped.invalidCalls;
      this.inFlightAction = mapped.actions.length > 0;
      return this.buildActionTurn(mapped.actions, spokenLines);
    }
    throw new Error("Gemini Live emitted repeated invalid tool calls without executable actions.");
  }
}

/**
 * Create a Gemini Live streaming video + 24 kHz voice think-aloud CuaProvider.
 * Compatible with `runStudy()` so voice sessions produce verified Humanish bundles
 * alongside a wall-clock synchronized WAV + MP4 recording, with perceptual diff-gating
 * and post-action JPEG deduplication to avoid the idle-frame cache cliff.
 */
export function createGeminiLiveProvider(
  options: GeminiLiveProviderOptions,
): GeminiLiveProviderHandle {
  return wrapLiveSessionHandle(new GeminiLiveSession(options));
}
