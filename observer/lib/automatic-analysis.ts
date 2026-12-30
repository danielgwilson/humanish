import { costRefusal } from "../../src/analysis/admission.js";
import { ANALYSIS_USUALLY_TAKES } from "../../src/analysis/analysis-limits.js";
import { ageLabel } from "./live";
import type { ObserverData } from "./observer-data";
import type { AutomaticAnalysisView } from "../../src/analysis/job";

export type { AutomaticAnalysisView } from "../../src/analysis/job";

// A browser-only mirror: job.ts imports zod and node modules, so the Observer cannot import it.
// The contract test pins this against src/analysis/job.ts' AUTOMATIC_ANALYSIS_STALE_MS.
export const AUTOMATIC_ANALYSIS_STALE_MS = 15_000;
export const ANALYSIS_ADMISSION_EXCEEDED_DETAIL =
  "Reported usage exceeded an admission estimate or configured limit. Findings and known usage were retained. Review the saved usage before making another request.";
const states = new Set([
  "queued",
  "running",
  "complete",
  "partial",
  "failed",
  "cancelled",
  "skipped",
  "unknown",
]);
const code = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const unknown = (): AutomaticAnalysisView => ({
  state: "unknown",
  analysisId: null,
  reason: "ANALYSIS_AUTOMATIC_INVALID",
  updatedAt: "1970-01-01T00:00:00.000Z",
});

// Fixed producer codes explain the next step without exposing provider errors or
// granting this read-only surface authority to launch or retry a paid request.
const reasonDetails: Record<string, string> = {
  AUTOMATIC_ANALYSIS_CODEX_UNAVAILABLE:
    "Codex account analysis could not complete. Check the attempt error and your qualified Codex installation/login, then explicitly retry humanish analyze --provider codex --rerun. No API fallback was attempted.",
  AUTOMATIC_ANALYSIS_KEY_MISSING:
    "Set OPENAI_API_KEY in the CLI environment, then explicitly run humanish analyze for this study with a cost limit.",
  AUTOMATIC_ANALYSIS_GEMINI_KEY_MISSING:
    "Store a Gemini key with humanish keys set gemini, then explicitly run humanish analyze --provider gemini for this study with a cost limit.",
  AUTOMATIC_ANALYSIS_ANTHROPIC_KEY_MISSING:
    "Store an Anthropic key with humanish keys set anthropic, then explicitly run humanish analyze --provider anthropic for this study with a cost limit.",
  AUTOMATIC_ANALYSIS_NO_PARTICIPANT_EVIDENCE:
    "No participant activity was retained to analyze. The run's setup and failure records remain available.",
  AUTOMATIC_ANALYSIS_ADMISSION_REFUSED:
    "Analysis was refused before dispatch: its configuration, question, evidence or cost did not pass admission. humanish analyze with --dry-run says why, and for a cost refusal names the --max-cost that admits it.",
  AUTOMATIC_ANALYSIS_ADMISSION_EXCEEDED: ANALYSIS_ADMISSION_EXCEEDED_DETAIL,
  AUTOMATIC_ANALYSIS_BUSY:
    "Another analysis request owns this study's lock. Let it finish, then inspect the analysis history before deciding whether to retry.",
  AUTOMATIC_ANALYSIS_ALREADY_REQUESTED:
    "An automatic request was already recorded for this study. Inspect the analysis history before making another explicit request.",
  AUTOMATIC_ANALYSIS_STORAGE_UNAVAILABLE:
    "The automatic request could not be saved. Check local storage permissions and analysis history before retrying explicitly.",
  AUTOMATIC_ANALYSIS_SOURCE_UNAVAILABLE:
    "The retained source was unavailable or not eligible. Check run verification before explicitly requesting analysis.",
  AUTOMATIC_ANALYSIS_OUTCOME_UNKNOWN:
    "Inspect the analysis history and usage before deciding whether to make another explicit request. Participant evidence remains available.",
  AUTOMATIC_ANALYSIS_CANCELLED:
    "This request has ended. Participant recordings and feedback remain available.",
  AUTOMATIC_ANALYSIS_ACTOR_CANCELLED:
    "The participant run was cancelled, so automatic analysis did not run. Retained participant evidence remains available.",
  AUTOMATIC_ANALYSIS_CANCELLATION_UNAVAILABLE:
    "Cancellation could not be confirmed. Inspect the analysis history and usage before deciding whether to make another request.",
  AUTOMATIC_ANALYSIS_FAILED:
    "The request ended without a usable result. Inspect the analysis history and usage before deciding whether to retry explicitly.",
  AUTOMATIC_ANALYSIS_PUBLICATION_FAILED:
    "The request finished but its result could not be saved. Inspect the analysis history and usage before deciding whether to retry.",
  AUTOMATIC_ANALYSIS_REUSED: "An existing matching analysis was reused.",
  AUTOMATIC_ANALYSIS_LIMITATIONS:
    "Review the report's coverage and limitations alongside participant evidence.",
  AUTOMATIC_ANALYSIS_STOPPED:
    "The process running the analysis stopped before it wrote findings, most likely because it ended. humanish review for this run names the command that analyzes it again.",
};

const usd = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** A cost refusal's numbers, or undefined when any is missing or malformed. */
function parseRefusedCost(value: unknown): AutomaticAnalysisView["admission"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { expectedCostUsd, worstCaseCostUsd, maxCostUsd } = value as Record<string, unknown>;
  return usd(expectedCostUsd) && usd(worstCaseCostUsd) && usd(maxCostUsd)
    ? { expectedCostUsd, worstCaseCostUsd, maxCostUsd }
    : undefined;
}

/** Optional execution metadata cannot invalidate an otherwise readable report. */
export function parseAutomaticAnalysis(value: unknown): AutomaticAnalysisView | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return unknown();
  const v = value as Record<string, unknown>;
  if (
    typeof v.state !== "string" ||
    !states.has(v.state) ||
    !(
      v.analysisId === null ||
      (typeof v.analysisId === "string" && identifier.test(v.analysisId))
    ) ||
    !(v.reason === null || (typeof v.reason === "string" && code.test(v.reason))) ||
    typeof v.updatedAt !== "string" ||
    !timestamp.test(v.updatedAt) ||
    !Number.isFinite(Date.parse(v.updatedAt)) ||
    new Date(v.updatedAt).toISOString() !== v.updatedAt
  )
    return unknown();
  const admission = parseRefusedCost(v.admission);
  return {
    state: v.state as AutomaticAnalysisView["state"],
    analysisId: v.analysisId as string | null,
    reason: v.reason as string | null,
    updatedAt: v.updatedAt,
    ...(admission === undefined ? {} : { admission }),
  };
}

export interface AutomaticAnalysisNotice {
  state: AutomaticAnalysisView["state"];
  message: string;
  detail: string;
  pending: boolean;
  /** The command that runs an analysis refused for its cost. */
  command?: string;
}

/**
 * The analysis the served Observer shows: the job's view, or, when the run's process has started
 * analysis but not claimed its job yet, a queued view observed with the run's status. A saved page
 * has no runtime observation, so it shows only the job's view.
 */
export function shownAutomaticAnalysis(
  automatic: AutomaticAnalysisView | undefined,
  runtime: ObserverData["runtime"],
): AutomaticAnalysisView | undefined {
  if (automatic !== undefined || runtime?.analysis === undefined) return automatic;
  return { state: "queued", analysisId: null, reason: null, updatedAt: runtime.observedAt };
}

/** A heartbeat is a display hint, never authority to resume or dispatch work. `startedAt` is when
 *  the run's process started the analysis, from the served runtime observation. */
export function automaticAnalysisNotice(
  automatic: AutomaticAnalysisView,
  snapshot: boolean,
  now: number,
  runId?: string,
  startedAt?: string,
): AutomaticAnalysisNotice {
  const value = parseAutomaticAnalysis(automatic)!;
  if (value.state === "skipped" && value.admission && runId) {
    // The page cannot tell how humanish was installed, so the command names it plainly.
    const refusal = costRefusal(value.admission, `--run ${runId}`, (rest) => `humanish ${rest}`);
    return {
      state: "skipped",
      message: "Automatic analysis did not run.",
      detail: refusal.text,
      pending: false,
      command: refusal.command,
    };
  }
  const nonterminal = value.state === "queued" || value.state === "running";
  const updated = Date.parse(value.updatedAt);
  if (nonterminal && snapshot && updated <= now)
    return {
      state: "unknown",
      message: `This snapshot was saved while analysis was ${value.state}.`,
      detail:
        "Reopen the served Observer to check its current status. Participant evidence remains available.",
      pending: false,
    };
  const state =
    nonterminal && (updated > now || now - updated > AUTOMATIC_ANALYSIS_STALE_MS)
      ? "unknown"
      : value.state;
  const message: Record<AutomaticAnalysisView["state"], string> = {
    queued: "Analysis is queued.",
    running: "Analyzing recorded evidence…",
    complete: "Analysis finished.",
    partial: "Analysis finished with limitations.",
    failed: "Analysis failed.",
    cancelled: "Analysis was cancelled.",
    skipped: "Automatic analysis did not run.",
    unknown: "Analysis status is unknown.",
  };
  const pending = state === "queued" || state === "running";
  const started = startedAt === undefined ? Number.NaN : Date.parse(startedAt);
  return {
    state,
    message: message[state],
    pending,
    detail: pending
      ? `Findings are being written; this usually takes ${ANALYSIS_USUALLY_TAKES}.${Number.isFinite(started) ? ` Started ${ageLabel(started, now)}.` : ""} You can review participant recordings and feedback while you wait.`
      : nonterminal
        ? reasonDetails.AUTOMATIC_ANALYSIS_OUTCOME_UNKNOWN!
        : ((value.reason ? reasonDetails[value.reason] : undefined) ??
          (state === "unknown"
            ? reasonDetails.AUTOMATIC_ANALYSIS_OUTCOME_UNKNOWN!
            : "Participant recordings and feedback remain available.")),
  };
}
