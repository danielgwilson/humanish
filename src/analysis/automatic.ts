import path from "node:path";
import { resolveRunPath } from "../run/locate.js";
import type { RunBundle, StoredRunBundle } from "../run/bundle.js";
import {
  refreshObserver,
  analyzeRun,
  readCompletedAnalysisSource,
  resolveAnalysisRun,
  type AnalyzeDeps,
  type AnalyzeResult,
} from "./service.js";
import { DEFAULT_AUTO_GEMINI_ANALYSIS_MODEL } from "./automatic-config.js";
import { defaultAnalysisOutput, ANALYSIS_PROMPT_VERSION } from "./execute.js";
import { captureEvidence } from "./evidence.js";
import { NO_VIDEO_FALLBACK_WARNING, resolveVideoAnalysisTier } from "./video.js";
import { analysisApiKey } from "../keys/key-resolution.js";
import { loadRunTraces } from "../run/stream-trace.js";
import { hashAnalysisValue } from "./validation.js";
import { refusedCost, type RefusedAnalysisCost } from "./admission.js";
import {
  claimAutomaticAnalysis,
  readAutomaticAnalysisPrepared,
  requestAutomaticAnalysisCancellationPrepared,
  type AutomaticAnalysisView,
  type AutomaticAnalysisOutcome,
  type AutomaticAnalysisRefusal,
  type AutomaticAnalysisCancellation,
  type AutomaticAnalysisJob,
} from "./job.js";
import { ANALYSIS_ID_PATTERN, type AnalysisConfig } from "./types.js";
import { readAnalysisVersion } from "./store.js";
import { readAnalysisExecution } from "./store-executions.js";
import { physicalCwdOf, resolvePhysicalCwd, type PreparedRunArtifactPaths } from "../run/paths.js";

export type {
  AutomaticAnalysisView,
  AutomaticAnalysisOutcome,
  AutomaticAnalysisCancellation,
} from "./job.js";
export type AutomaticAnalysisDeps = Omit<AnalyzeDeps, "analysisId" | "beforeDispatch"> & {
  /** A missing default key records a skip before admission, preserving a successful recording. */
  defaultRequest?: boolean;
  /**
   * A route's reason not to analyze this run, such as a local study whose cleanup is unconfirmed.
   * It is checked after the job is claimed, so the skip is recorded where the CLI, the TUI and the
   * Observer read it.
   */
  refusal?: () => AutomaticAnalysisRefusal | undefined;
  /** Expand an omitted output limit only within the existing admission budget. */
  preferLargerOutput?: boolean;
  /** Explicit `review.analysis.model` declared by the study, when any. */
  explicitModel?: string;
};

const CANCELLATION_POLL_MS = 250;
// Well inside AUTOMATIC_ANALYSIS_STALE_MS, so a live owner never reads as stale.
const HEARTBEAT_MS = 5000;
const exactId = (runId: string): boolean => runId !== "latest" && ANALYSIS_ID_PATTERN.test(runId);
const skipped = (reason: string): AutomaticAnalysisOutcome => ({ state: "skipped", reason });

function hasParticipantEvidence(bundle: RunBundle): boolean {
  return bundle.streams.some((stream) => {
    // Terminal commands and transcript messages also include launcher output.
    // Fresh producers count recognized participant runtime items separately.
    if (stream.actor?.lane === "terminal")
      return (stream.actor.counts.runtimeParticipantItems ?? 0) > 0;
    return stream.actor?.items.some(
      (item) =>
        ["screenshot", "ui_action", "command", "tool_call", "file_change", "approval"].includes(
          item.kind,
        ) ||
        (["message", "reasoning"].includes(item.kind) && !!item.text?.trim()),
    );
  });
}

/** Small read-only TUI/CLI projection. Neither this nor Observer can resume a job. */
export async function readAutomaticAnalysis(
  cwd: string,
  runId: string,
): Promise<AutomaticAnalysisView | undefined> {
  if (!exactId(runId)) return undefined;
  const prepared = await resolveRunPath(await resolvePhysicalCwd(cwd), runId).catch(() => null);
  return prepared ? readAutomaticAnalysisPrepared(prepared) : undefined;
}

export async function requestAutomaticAnalysisCancellation(
  cwd: string,
  runId: string,
): Promise<AutomaticAnalysisCancellation> {
  if (!exactId(runId)) return { requested: false, reason: "AUTOMATIC_ANALYSIS_SOURCE_UNAVAILABLE" };
  const prepared = await resolveRunPath(await resolvePhysicalCwd(cwd), runId).catch(() => null);
  return prepared
    ? requestAutomaticAnalysisCancellationPrepared(prepared)
    : { requested: false, reason: "AUTOMATIC_ANALYSIS_SOURCE_UNAVAILABLE" };
}

/** The job reason for an analysis that reached a status. */
function statusReason(result: AnalyzeResult): string | null {
  if (result.reused) return "AUTOMATIC_ANALYSIS_REUSED";
  if (result.status === "partial") {
    if (result.error?.code === "analysis_admission_estimate_exceeded")
      return "AUTOMATIC_ANALYSIS_ADMISSION_EXCEEDED";
    return result.ok ? "AUTOMATIC_ANALYSIS_LIMITATIONS" : "AUTOMATIC_ANALYSIS_FAILED";
  }
  if (result.status === "failed") return "AUTOMATIC_ANALYSIS_FAILED";
  if (result.status === "cancelled") return "AUTOMATIC_ANALYSIS_CANCELLED";
  return null;
}

/** The skip reason for a missing API key, which names the key the selected analyst reads. */
const keyMissingReason = (config: AnalysisConfig) =>
  config.provider === "gemini"
    ? ("AUTOMATIC_ANALYSIS_GEMINI_KEY_MISSING" as const)
    : config.provider === "anthropic"
      ? ("AUTOMATIC_ANALYSIS_ANTHROPIC_KEY_MISSING" as const)
      : ("AUTOMATIC_ANALYSIS_KEY_MISSING" as const);

function outcomeOf(result: AnalyzeResult, config: AnalysisConfig): AutomaticAnalysisOutcome {
  if (result.error?.code === "ANALYSIS_PUBLICATION_FAILED")
    return { state: "failed", reason: "AUTOMATIC_ANALYSIS_PUBLICATION_FAILED", result };
  if (result.error?.code?.startsWith("analysis_codex_"))
    return { state: "failed", reason: "AUTOMATIC_ANALYSIS_CODEX_UNAVAILABLE", result };
  if (result.status) return { state: result.status, result, reason: statusReason(result) };
  const code = result.error?.code;
  if (code === "ANALYSIS_CANCELLED")
    return { state: "cancelled", reason: "AUTOMATIC_ANALYSIS_CANCELLED", result };
  if (code === "ANALYSIS_API_KEY_MISSING") return { ...skipped(keyMissingReason(config)), result };
  if (code === "ANALYSIS_BUSY") return { ...skipped("AUTOMATIC_ANALYSIS_BUSY"), result };
  if (code === "ANALYSIS_HISTORY_UNAVAILABLE")
    return { ...skipped("AUTOMATIC_ANALYSIS_STORAGE_UNAVAILABLE"), result };
  if (
    code === "ANALYSIS_CONFIG_INVALID" ||
    code === "ANALYSIS_QUESTION_UNSAFE" ||
    code?.startsWith("analysis_")
  ) {
    return { ...skipped("AUTOMATIC_ANALYSIS_ADMISSION_REFUSED"), result };
  }
  return { state: "unknown", reason: "AUTOMATIC_ANALYSIS_OUTCOME_UNKNOWN", result };
}

/**
 * Read the finished source before claiming the run's one job, so a claim is never consumed while a
 * producer is still writing. Returns a skip outcome, or the participant-evidence flag and the
 * config the job binds (a defaulted output limit may grow within the admission budget).
 */
async function readAutomaticSource(
  cwd: string,
  prepared: PreparedRunArtifactPaths,
  configInput: AnalysisConfig,
  deps: AutomaticAnalysisDeps,
  hasKey: boolean,
): Promise<
  | AutomaticAnalysisOutcome
  | { participantEvidence: boolean; config: AnalysisConfig; videoOmissions: readonly string[] }
> {
  let config = configInput;
  let videoOmissions: readonly string[] = [];
  try {
    const bytes = await readCompletedAnalysisSource(cwd, prepared);
    const bundle = await loadRunTraces(
      prepared,
      JSON.parse(bytes.toString("utf8")) as StoredRunBundle,
    );
    if (bundle.streams.some((stream) => stream.actor?.stopCause === "harness_aborted"))
      return skipped("AUTOMATIC_ANALYSIS_ACTOR_CANCELLED");
    const participantEvidence = hasParticipantEvidence(bundle);
    // Bind the permanent job claim to the actual configuration before dispatch.
    // Missing-key/no-evidence skips don't need to read captured image bytes.
    if (config.provider !== "codex" && (!deps.defaultRequest || participantEvidence) && hasKey) {
      const needsVideoResolve =
        config.provider !== "anthropic" &&
        (config.videoAnalysis === true ||
          (config.provider === "gemini" && config.videoAnalysis !== false));
      if (needsVideoResolve || deps.preferLargerOutput) {
        const captured = await captureEvidence(
          prepared,
          bytes,
          {},
          { includeVideos: needsVideoResolve },
        );
        videoOmissions = captured.videoOmissions ?? [];
        if (needsVideoResolve) {
          const effectiveExplicitProvider =
            config.provider ?? (deps.apiKey !== undefined ? "openai" : undefined);
          const tier = resolveVideoAnalysisTier({
            hasVideos: (captured.videos?.length ?? 0) > 0,
            explicitProvider: effectiveExplicitProvider,
            ...(deps.explicitModel === undefined ? {} : { explicitModel: deps.explicitModel }),
            ...(config.videoAnalysis === undefined ? {} : { videoAnalysis: config.videoAnalysis }),
            env: process.env,
          });
          if (tier.tier === "openai") {
            config = { ...config, provider: "openai", model: tier.model, videoAnalysis: true };
          } else if (tier.tier === "gemini") {
            config = { ...config, provider: "gemini", model: tier.model };
          } else if (config.videoAnalysis === true) {
            const geminiOnlyFallback =
              effectiveExplicitProvider === undefined &&
              deps.explicitModel === undefined &&
              !analysisApiKey("openai", process.env).trim() &&
              Boolean(analysisApiKey("gemini", process.env).trim());
            config = geminiOnlyFallback
              ? {
                  ...config,
                  provider: "gemini",
                  model: DEFAULT_AUTO_GEMINI_ANALYSIS_MODEL,
                  videoAnalysis: false,
                }
              : { ...config, videoAnalysis: false };
            if (videoOmissions.length === 0) {
              videoOmissions = [NO_VIDEO_FALLBACK_WARNING];
            }
          }
        }
        if (deps.preferLargerOutput) config = defaultAnalysisOutput(captured, config);
      }
    }
    return { participantEvidence, config, videoOmissions };
  } catch {
    return skipped("AUTOMATIC_ANALYSIS_SOURCE_UNAVAILABLE");
  }
}

/** The cost of an analysis admission refused for its cost, kept so review and Observer can say it. */
function withRefusedCost(result: AnalyzeResult | undefined): { admission?: RefusedAnalysisCost } {
  const cost = result?.admission && refusedCost(result.admission);
  return cost ? { admission: cost } : {};
}

/**
 * Bind the job's terminal metadata to the exact safely published execution. Reads never promote a
 * completed-looking sidecar without rechecking these bindings. Null when storage failed.
 */
async function persistOutcome(
  job: AutomaticAnalysisJob,
  prepared: PreparedRunArtifactPaths,
  outcome: AutomaticAnalysisOutcome,
): Promise<AutomaticAnalysisOutcome | null> {
  try {
    const analysisId = outcome.result?.analysisId;
    const [entry, receipt] = analysisId
      ? await Promise.all([
          readAnalysisVersion(prepared, analysisId),
          readAnalysisExecution(prepared, analysisId),
        ])
      : [null, null];
    await job.update({
      state: outcome.state,
      reason: outcome.reason as Exclude<
        Parameters<AutomaticAnalysisJob["update"]>[0]["reason"],
        undefined
      >,
      analysisId: analysisId ?? null,
      ...(receipt === null
        ? {}
        : {
            sourceRunSha256: receipt.sourceRunSha256,
            inputDigest: receipt.inputDigest,
            receiptSha256: hashAnalysisValue(receipt),
          }),
      ...(entry?.analysis ? { analysisSha256: hashAnalysisValue(entry.analysis) } : {}),
      ...withRefusedCost(outcome.result),
    });
    const persisted = await readAutomaticAnalysisPrepared(prepared);
    return persisted?.state === "unknown"
      ? { ...outcome, state: "unknown", reason: persisted.reason }
      : outcome;
  } catch {
    return null;
  }
}

function hasAutomaticAnalysisKey(
  config: AnalysisConfig,
  deps: AutomaticAnalysisDeps,
  allowDualVideoKey: boolean,
): boolean {
  const key =
    deps.apiKey ??
    (config.provider === "codex"
      ? undefined
      : allowDualVideoKey && config.provider === undefined && config.videoAnalysis === true
        ? analysisApiKey("gemini", process.env).trim() ||
          analysisApiKey("openai", process.env).trim()
        : analysisApiKey(config.provider ?? "openai", process.env));
  return Boolean(key?.trim());
}

/** One permanent claim per completed run, consumed even when preparation/cancellation fails.
 * Only the original producer calls this after all recording writes return.
 * No file reader, restart recovery, Observer poll or export calls this function. */
export async function runAutomaticAnalysis(
  cwdInput: string,
  runId: string,
  configInput: AnalysisConfig,
  deps: AutomaticAnalysisDeps = {},
): Promise<AutomaticAnalysisOutcome> {
  if (!exactId(runId)) return skipped("AUTOMATIC_ANALYSIS_SOURCE_UNAVAILABLE");
  let cwd = path.resolve(cwdInput);
  const prepared = await resolveAnalysisRun(cwd, runId, deps.expectedRun).catch(() => null);
  if (!prepared) return skipped("AUTOMATIC_ANALYSIS_SOURCE_UNAVAILABLE");
  cwd = physicalCwdOf(prepared);
  const source = await readAutomaticSource(
    cwd,
    prepared,
    structuredClone(configInput),
    deps,
    hasAutomaticAnalysisKey(configInput, deps, true),
  );
  if ("state" in source) return source;
  const { participantEvidence } = source;
  let config = source.config;
  const hasKey = hasAutomaticAnalysisKey(config, deps, false);
  // The claim digest must cover the Codex release that will run.
  if (config.provider === "codex" && (deps.detectCodexCliVersion || !deps.codexProvider))
    config = await (
      await import("./restricted-codex.js")
    ).bindCodexAnalysisCliVersion(config, deps.detectCodexCliVersion);
  let job: AutomaticAnalysisJob;
  try {
    const claimed = await claimAutomaticAnalysis(prepared, {
      configDigest: hashAnalysisValue(config),
      promptVersion: ANALYSIS_PROMPT_VERSION,
    });
    if (!claimed) return skipped("AUTOMATIC_ANALYSIS_ALREADY_REQUESTED");
    job = claimed;
  } catch {
    return { state: "unknown", reason: "AUTOMATIC_ANALYSIS_STORAGE_UNAVAILABLE" };
  }

  const controller = new AbortController();
  const signal = deps.signal
    ? AbortSignal.any([deps.signal, controller.signal])
    : controller.signal;
  let polling = false;
  let storageFailed = false;
  let cancellationFailed = false;
  const poll = async (): Promise<void> => {
    if (polling) return;
    polling = true;
    try {
      if (await job.cancellationRequested()) controller.abort();
    } catch {
      cancellationFailed = true;
      controller.abort();
    } finally {
      polling = false;
    }
  };
  const cancellationTimer = setInterval(() => {
    void poll();
  }, CANCELLATION_POLL_MS);
  cancellationTimer.unref();
  const heartbeat = setInterval(() => {
    void job.touch().catch(() => {
      storageFailed = true;
      controller.abort();
    });
  }, HEARTBEAT_MS);
  heartbeat.unref();
  let outcome: AutomaticAnalysisOutcome;
  try {
    await poll();
    const missingKey = config.provider !== "codex" && !hasKey;
    const refused = deps.refusal?.();
    if (refused !== undefined) {
      outcome = skipped(refused);
    } else if (deps.defaultRequest === true && (missingKey || !participantEvidence)) {
      outcome = signal.aborted
        ? { state: "cancelled", reason: "AUTOMATIC_ANALYSIS_CANCELLED" }
        : skipped(
            missingKey ? keyMissingReason(config) : "AUTOMATIC_ANALYSIS_NO_PARTICIPANT_EVIDENCE",
          );
    } else {
      const result = await analyzeRun(
        cwd,
        runId,
        {
          config,
          ...(source.videoOmissions.length > 0 ? { initialWarnings: source.videoOmissions } : {}),
        },
        {
          ...deps,
          signal,
          codexCliVersionBound: true,
          expectedRun: prepared,
          analysisId: job.attemptId,
          beforeDispatch: async (context) => {
            if (await job.cancellationRequested()) controller.abort();
            if (signal.aborted) return;
            await job.update({
              state: "running",
              analysisId: context.id,
              startedAt: new Date().toISOString(),
              sourceRunSha256: context.sourceRunSha256,
              inputDigest: context.inputDigest,
            });
          },
        },
      );
      outcome = outcomeOf(result, config);
    }
    if (cancellationFailed)
      outcome = {
        ...outcome,
        state: "unknown",
        reason: "AUTOMATIC_ANALYSIS_CANCELLATION_UNAVAILABLE",
      };
    if (storageFailed)
      outcome = { ...outcome, state: "unknown", reason: "AUTOMATIC_ANALYSIS_STORAGE_UNAVAILABLE" };
  } catch {
    outcome = { state: "unknown", reason: "AUTOMATIC_ANALYSIS_OUTCOME_UNKNOWN" };
  } finally {
    clearInterval(cancellationTimer);
    clearInterval(heartbeat);
  }
  const persisted = await persistOutcome(job, prepared, outcome);
  if (persisted === null)
    return { ...outcome, state: "unknown", reason: "AUTOMATIC_ANALYSIS_STORAGE_UNAVAILABLE" };
  outcome = persisted;
  // The service may render while this owner is still running. Freeze the final
  // job projection for direct file opening too, including no-request outcomes.
  // A failed refresh must never erase the durable outcome or measured usage.
  if (!(await refreshObserver(cwd, runId, prepared)) && outcome.result)
    outcome = {
      ...outcome,
      result: {
        ...outcome.result,
        warnings: [
          ...outcome.result.warnings,
          "Automatic analysis status was saved, but Observer could not be refreshed. Run humanish observe again.",
        ],
      },
    };
  return outcome;
}
