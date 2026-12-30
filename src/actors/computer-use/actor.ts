// The registry-facing wrapper for the API-keyed computer-use actor. runComputerUseLoop needs
// fully-constructed provider/executor instances; exposing that raw through the actor registry
// would leak adapter construction to every call site. So runCuaActorSession takes intent-level
// fields and constructs the provider/executor internally, with DI seams (provider/executor/now)
// so CI can drive the real loop with fakes and zero network/zero spend (mirrors how the Claude
// adapter injects its queryFn).
//
// The loop already returns a fully-formed ActorTrace at result.trace, so there is no separate
// toActorTrace mapper: runCuaActorSession returns the CuaLoopResult unchanged.

import type { ActorPersonaRef, ActorTokenUsage, ActorTraceItem } from "../contract.js";
import {
  runComputerUseLoopWithTaps,
  type CuaExecutor,
  type CuaLiveMetadata,
  type CuaLoopResult,
  type CuaProvider,
  type CuaSafetyCheck,
} from "./loop.js";
import type { LoopRunOptions, ParticipantClock } from "./loop/types.js";
import {
  createE2BDesktopExecutor,
  type E2BDesktopExecutorOptions,
  type E2BDesktopLike,
} from "../../substrates/e2b/desktop-executor.js";
import {
  PARTICIPANT_VENDORS,
  type ParticipantProviderOptions,
  type ParticipantVendor,
} from "./providers.js";
import { defaultRedactionHooks, type RedactionHooks } from "../../evidence/redaction.js";
import type { DwellWindow, StopWhen } from "../stop-conditions.js";
import { estimateActorCostForExecution } from "../../run/pricing.js";
import type { StudyTask } from "../../study/tasks.js";

export interface CuaActorSessionOptions {
  /** The composed mission (persona + scenario/participant instruction) handed to the model. */
  instructions: string;
  /** Provenance of the persona this actor embodies (id + applied traits + prompt digest). */
  persona: ActorPersonaRef;
  /** Hard wall-clock runaway guard: the only count-free hard stop the loop honors. */
  timeoutMs: number;
  signal?: AbortSignal;

  /** The API participant the session builds when `provider` is not injected. */
  participant?: { vendor: ParticipantVendor; options: ParticipantProviderOptions };
  /** Live executor construction (used when `executor` is not injected). */
  desktop?: E2BDesktopLike;
  executorOptions?: E2BDesktopExecutorOptions;

  /**
   * DI seams: inject to bypass live construction (CI uses these for zero-spend tests; library
   * callers use them to drive a state-driven, non-vision flow). NOTE: a state executor (one
   * whose observe() returns no screenshot; see CuaObservation.screenshot optional) must be
   * paired with a non-vision provider (requiresFrame falsey). A `participant` provider is
   * vision-based and would fail closed against a screenshot-less observation. See
   * docs/architecture/state-driven-executor.md.
   */
  provider?: CuaProvider;
  executor?: CuaExecutor;
  redaction?: RedactionHooks;
  now?: () => number;
  /**
   * Decide which model-flagged safety checks to acknowledge; returned checks are echoed back
   * (verbatim wire triples) on the next turn's request so the model proceeds. Omitted here means
   * the loop's own fail-closed default applies (pause on any check). No auto-ack policy ships yet.
   */
  acknowledgeSafetyChecks?: (checks: CuaSafetyCheck[]) => CuaSafetyCheck[] | null;
  idleSteps?: number;
  noProgressSteps?: number;
  /** The longest one wait action lasts, forwarded to the loop. See LoopRunOptions.maxWaitMs. */
  maxWaitMs?: number;
  /** How the pointer reaches each target, forwarded to the loop. See CuaLoopOptions.pointer. */
  pointer?: "glide" | "jump";
  /** How long a wait with no duration lasts in an idle turn. See LoopRunOptions.idleWaitMs. */
  idleWaitMs?: number;
  /** The participant's time zone and scheduled end, forwarded to the loop. See CuaLoopOptions.clock. */
  clock?: ParticipantClock;
  /**
   * Redact persisted screenshots (blur+downscale). Default `false`: full fidelity for local use.
   * Set true for unowned subjects or share-as-is bundles. The provider always sees raw frames.
   */
  redactScreenshots?: boolean;
  /** Literal scrub for known provisioned values, composed before redactText on model narration. */
  scrubText?: (text: string) => string;
  /** Persist a screenshot (raw or redacted per redactScreenshots), returning the trace ref path. */
  writeScreenshot?: (name: string, bytes: Buffer) => Promise<string>;
  /** Deterministic harness-owned stop guards evaluated between model turns. */
  stopWhen?: StopWhen;
  /** A declared observation window, forwarded to the loop. */
  dwell?: DwellWindow;
  /** The study's declared protocol; the loop records a corroborated task funnel on the trace.
   *  Only the `success` criteria are read here; the participant-facing goals are already composed
   *  into `instructions` upstream, and the criteria never reach the prompt. */
  tasks?: readonly StudyTask[];
  /** Fail-closed spend cap (USD) threaded to the loop; absent = uncapped. See CuaLoopOptions.maxUsd. */
  maxUsd?: number;
  /** Injected pure per-turn cost estimator paired with `maxUsd`. See CuaLoopOptions.estimateTurnCostUsd. */
  estimateTurnCostUsd?: (usage: ActorTokenUsage) => number | null;
  /** Run-level spend guard threaded to the loop. See CuaLoopOptions.overRunBudget. */
  overRunBudget?: (usage: ActorTokenUsage) => string | null;
  /** Threaded to the loop. See CuaLoopOptions.onOutOfCredits. */
  onOutOfCredits?: () => void;
  /** Stricter unknown-usage policy for capped sessions (see CuaLoopOptions); it also makes the
   *  `participant` provider send one HTTP dispatch per turn. Library-only. */
  requireReportedUsageForSpendCap?: boolean;
  /** Runtime-only observed-URL callback threaded to the loop; see LoopTaps.onObservedUrl. Used by
   *  the concurrent shared-world handoff barrier to latch a host's live /lobby/CODE URL. */
  onObservedUrl?: (url: string | undefined) => void;
  /** Runtime-only per-turn narration callback threaded to the loop; see LoopTaps.onMessage. */
  onMessage?: (text: string) => void;
  /** Runtime-only per-turn raw-frame callback threaded to the loop; see LoopTaps.onScreenshot. */
  onScreenshot?: (frame: Buffer) => void;
  /** Whether the trace carries the observed page, threaded to the loop; see LoopRunOptions.recordPages. */
  recordPages?: boolean;
  /** Runtime-only checkpoint callback threaded to the loop; see LoopRunOptions.onCheckpoint. */
  onCheckpoint?: (turnNumber: number) => void;
  /** Per-turn trace snapshot callback threaded to the loop; see CuaLoopOptions.onTrace. */
  onTrace?: (
    items: readonly ActorTraceItem[],
    usage: ActorTokenUsage,
    metadata?: CuaLiveMetadata,
  ) => void;
  /**
   * Optional route-level hook called when an internally constructed `participant` provider fails
   * to confirm cleanup after the session finishes. Preserves the finished `CuaLoopResult` so the
   * caller can record the trace and still fail execution cleanly.
   */
  onProviderCleanupUnconfirmed?: (reason: string) => void;
}

export async function runCuaActorSession(options: CuaActorSessionOptions): Promise<CuaLoopResult> {
  if (options.provider && options.participant?.options.maxOutputTokens !== undefined) {
    throw new Error(
      "participant.options.maxOutputTokens cannot be enforced by an injected provider.",
    );
  }
  const strictSpend =
    options.requireReportedUsageForSpendCap === true &&
    (options.maxUsd !== undefined || options.overRunBudget !== undefined);
  const ownedProvider =
    options.provider === undefined ? defaultProvider(options.participant, strictSpend) : undefined;
  const provider = options.provider ?? ownedProvider!;
  const executor = options.executor ?? defaultExecutor(options.desktop, options.executorOptions);

  const loopOptions: LoopRunOptions = {
    instructions: options.instructions,
    provider,
    executor,
    persona: options.persona,
    redaction: options.redaction ?? defaultRedactionHooks,
    timeoutMs: options.timeoutMs,
    now: options.now ?? (() => Date.now()),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.idleSteps === undefined ? {} : { idleSteps: options.idleSteps }),
    ...(options.noProgressSteps === undefined ? {} : { noProgressSteps: options.noProgressSteps }),
    ...(options.maxWaitMs === undefined ? {} : { maxWaitMs: options.maxWaitMs }),
    ...(options.pointer === undefined ? {} : { pointer: options.pointer }),
    ...(options.idleWaitMs === undefined ? {} : { idleWaitMs: options.idleWaitMs }),
    ...(options.acknowledgeSafetyChecks === undefined
      ? {}
      : { acknowledgeSafetyChecks: options.acknowledgeSafetyChecks }),
    ...(options.redactScreenshots === undefined
      ? {}
      : { redactScreenshots: options.redactScreenshots }),
    ...(options.scrubText === undefined ? {} : { scrubText: options.scrubText }),
    ...(options.writeScreenshot === undefined ? {} : { writeScreenshot: options.writeScreenshot }),
    ...(options.stopWhen === undefined ? {} : { stopWhen: options.stopWhen }),
    ...(options.dwell === undefined ? {} : { dwell: options.dwell }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.tasks === undefined ? {} : { tasks: options.tasks }),
    ...(options.maxUsd === undefined ? {} : { maxUsd: options.maxUsd }),
    ...(options.estimateTurnCostUsd === undefined
      ? {}
      : { estimateTurnCostUsd: options.estimateTurnCostUsd }),
    ...(options.overRunBudget === undefined ? {} : { overRunBudget: options.overRunBudget }),
    ...(options.onOutOfCredits === undefined ? {} : { onOutOfCredits: options.onOutOfCredits }),
    ...(options.requireReportedUsageForSpendCap === undefined
      ? {}
      : { requireReportedUsageForSpendCap: options.requireReportedUsageForSpendCap }),
    ...(options.onObservedUrl === undefined ? {} : { onObservedUrl: options.onObservedUrl }),
    ...(options.onMessage === undefined ? {} : { onMessage: options.onMessage }),
    ...(options.onScreenshot === undefined ? {} : { onScreenshot: options.onScreenshot }),
    ...(options.onTrace === undefined ? {} : { onTrace: options.onTrace }),
    ...(options.recordPages === undefined ? {} : { recordPages: options.recordPages }),
    ...(options.onCheckpoint === undefined ? {} : { onCheckpoint: options.onCheckpoint }),
  };

  const reportCleanupUnconfirmed = (error: unknown): void => {
    const redaction = options.redaction ?? defaultRedactionHooks;
    const reason = redaction.redactText(error instanceof Error ? error.message : String(error));
    options.onProviderCleanupUnconfirmed?.(reason);
  };
  let result: CuaLoopResult;
  try {
    result = await runComputerUseLoopWithTaps(loopOptions);
  } catch (error) {
    try {
      await ownedProvider?.close?.();
    } catch (closeError) {
      if (options.onProviderCleanupUnconfirmed !== undefined) reportCleanupUnconfirmed(closeError);
    }
    throw error;
  }
  try {
    await ownedProvider?.close?.();
  } catch (error) {
    if (options.onProviderCleanupUnconfirmed !== undefined) {
      reportCleanupUnconfirmed(error);
    } else {
      throw error;
    }
  }
  if (result.trace.executionProfile?.billing === "account-unknown") {
    result.trace.estimatedCost = estimateActorCostForExecution(
      result.trace.tokenUsage,
      result.trace.ids.model,
      result.trace.executionProfile,
    );
  }
  return result;
}

function defaultProvider(
  participant: CuaActorSessionOptions["participant"],
  strictSpend: boolean,
): CuaProvider {
  if (!participant) {
    throw new Error(
      "A computer-use session requires either `provider` (injected) or `participant` provider options.",
    );
  }
  return PARTICIPANT_VENDORS[participant.vendor].create({
    ...participant.options,
    ...(strictSpend ? { singleDispatch: true } : {}),
  });
}

function defaultExecutor(
  desktop: E2BDesktopLike | undefined,
  executorOptions: E2BDesktopExecutorOptions | undefined,
): CuaExecutor {
  if (!desktop) {
    throw new Error(
      "A computer-use session requires either `executor` (injected) or `desktop` to build one.",
    );
  }
  return createE2BDesktopExecutor(desktop, executorOptions ?? {});
}
