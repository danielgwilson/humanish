// The admission cost model for one study analysis: the expected cost, the worst case, the figure
// admission compares with the cap, and the words and command a cost refusal gives.

import type { ModelRate } from "../run/pricing.js";
import type { AnalysisApiVendor } from "./provider.js";

/**
 * UTF-8 bytes per input token for the instructions, evidence packet and schema. On 148 billed
 * gpt-6-astra analyses the evidence packet ran 3.1 to 3.3 bytes per token and the instructions
 * more, so 3 stays above every billed input. Chinese, Japanese and Korean text is 3 bytes per
 * character in UTF-8, so it also counts at least a token per character.
 */
const BYTES_PER_INPUT_TOKEN = 3;
/** Request framing on top of the text and the images. */
const FRAMING_TOKENS = 2048;
/**
 * The output an analysis is expected to write, reasoning included. The most any billed analysis
 * used was 12,511 tokens for one participant and 16,722 for eight.
 */
const EXPECTED_OUTPUT_TOKENS = 12_000;
const EXPECTED_OUTPUT_TOKENS_PER_PARTICIPANT = 1_000;
/**
 * How many times that expectation an API analyst writes. The OpenAI figures above come from its
 * billed analyses. A gemini-3.8-flash analysis of one participant at high thinking wrote 24,246
 * output tokens against 13,000 expected, so Gemini's expectation is doubled. That rests on one run.
 * Anthropic starts at the OpenAI baseline (1) until billed Anthropic analyses are measured.
 */
export const EXPECTED_OUTPUT_SCALE: Readonly<Record<AnalysisApiVendor, number>> = {
  openai: 1,
  gemini: 2,
  anthropic: 1,
};
/** Admission compares the expected cost times this margin with the cap. */
const ADMISSION_MARGIN = 1.1;
const MARGIN_PERCENT = Math.round((ADMISSION_MARGIN - 1) * 100);

/**
 * When admission refuses a request, in words, for the cap as the sentence names it: `$3`, or `this`
 * in the help of the option that sets it. Admission compares the smaller of the worst case and the
 * expected cost with the margin, so it refuses only when both are over the cap. Every text that
 * states the rule reads it here.
 */
export function admissionRule(cap: string): string {
  return `both its worst case and its expected cost plus a ${MARGIN_PERCENT}% margin are over ${cap}`;
}

interface AnalysisRequestSize {
  /** UTF-8 bytes of the instructions, the evidence packet and the result schema. */
  textBytes: number;
  imageTokens: number;
  /** Conservative input tokens for attached MP4 video + audio recordings (0 when none). */
  videoTokens?: number;
  participants: number;
  /** The request's output limit. The worst case spends all of it. */
  outputAllowance: number;
}

/**
 * The requests of one analysis: one per cohort and, for more than one cohort, a merge request.
 * `mergeTextBytes` are the merge request's instructions, schema and packet without the reports.
 */
export interface AnalysisRequests {
  cohorts: readonly AnalysisRequestSize[];
  mergeTextBytes: number;
  /** The analyst's EXPECTED_OUTPUT_SCALE; 1 when omitted. */
  outputScale?: number;
}

/** What one request is expected to cost, its worst case, and the figure admission compares. */
export interface RequestCost {
  expectedCostUsd: number;
  worstCaseCostUsd: number;
  /** The expected cost with the margin, never above the worst case: what admission compares. */
  admittedCostUsd: number;
}

export interface AnalysisCostEstimate extends RequestCost {
  inputTokens: number;
  expectedOutputTokens: number;
  /** Each request's own costs: the cohorts' in order, then the merge request's. */
  requests: RequestCost[];
}

/** Rounded up to the micro-dollar, so a small positive boundary never rounds into admission. */
const roundUp = (usd: number): number => Math.ceil(usd * 1e6) / 1e6;

/** One request's cost. Input is priced at the highest input rate the model bills, cache writes
 * included, and the long-context tier re-prices the whole request past its threshold. */
function requestCost(rate: ModelRate, inputTokens: number, outputTokens: number): number {
  const long =
    rate.longContext !== undefined && inputTokens > rate.longContext.thresholdInputTokens;
  const inputRate = Math.max(
    rate.inputUsdPerToken,
    rate.cacheWriteUsdPerToken ?? 0,
    rate.cachedInputUsdPerToken ?? 0,
  );
  return roundUp(
    inputTokens * inputRate * (long ? rate.longContext!.inputMultiplier : 1) +
      outputTokens * rate.outputUsdPerToken * (long ? rate.longContext!.outputMultiplier : 1),
  );
}

/** One request's input and costs. `reportTokens` are earlier requests' reports it reads. */
function estimateRequest(
  rate: ModelRate,
  size: AnalysisRequestSize,
  outputScale: number,
  reportTokens = 0,
) {
  const inputTokens =
    Math.ceil(size.textBytes / BYTES_PER_INPUT_TOKEN) +
    FRAMING_TOKENS +
    size.imageTokens +
    (size.videoTokens ?? 0) +
    reportTokens;
  const expectedOutputTokens = Math.min(
    size.outputAllowance,
    outputScale *
      (EXPECTED_OUTPUT_TOKENS + EXPECTED_OUTPUT_TOKENS_PER_PARTICIPANT * size.participants),
  );
  return {
    inputTokens,
    expectedOutputTokens,
    expectedCostUsd: requestCost(rate, inputTokens, expectedOutputTokens),
    worstCaseCostUsd: requestCost(rate, inputTokens, size.outputAllowance),
  };
}

/**
 * Every request of one analysis, summed. A merge request reads each cohort's report, priced at
 * that request's whole output allowance since the report and its reasoning share it, and is
 * expected to write what one request covering every participant would.
 */
export function estimateAnalysisCost(
  rate: ModelRate,
  requests: AnalysisRequests,
): AnalysisCostEstimate {
  const { cohorts } = requests;
  const scale = requests.outputScale ?? 1;
  const estimates = cohorts.map((size) => estimateRequest(rate, size, scale));
  if (cohorts.length > 1)
    estimates.push(
      estimateRequest(
        rate,
        {
          textBytes: requests.mergeTextBytes,
          imageTokens: 0,
          participants: cohorts.reduce((total, size) => total + size.participants, 0),
          outputAllowance: Math.max(...cohorts.map((size) => size.outputAllowance)),
        },
        scale,
        cohorts.reduce((total, size) => total + size.outputAllowance, 0),
      ),
    );
  const sum = (key: keyof (typeof estimates)[number]): number =>
    estimates.reduce((total, estimate) => total + estimate[key], 0);
  // Each request's cost is a whole number of micro-dollars, so rounding the sum to the nearest one
  // only removes the addition's float noise.
  const expectedCostUsd = Math.round(sum("expectedCostUsd") * 1e6) / 1e6;
  const worstCaseCostUsd = Math.round(sum("worstCaseCostUsd") * 1e6) / 1e6;
  return {
    inputTokens: sum("inputTokens"),
    expectedOutputTokens: sum("expectedOutputTokens"),
    ...admitted(expectedCostUsd, worstCaseCostUsd),
    requests: estimates.map((estimate) =>
      admitted(estimate.expectedCostUsd, estimate.worstCaseCostUsd),
    ),
  };
}

const admitted = (expectedCostUsd: number, worstCaseCostUsd: number): RequestCost => ({
  expectedCostUsd,
  worstCaseCostUsd,
  admittedCostUsd: Math.min(worstCaseCostUsd, roundUp(expectedCostUsd * ADMISSION_MARGIN)),
});

/** The numbers a cost refusal reports. */
export interface RefusedAnalysisCost {
  expectedCostUsd: number;
  worstCaseCostUsd: number;
  maxCostUsd: number;
}

/** A cost refusal in plain words, and the command that runs the analysis under a cap that admits it. */
export interface CostRefusal {
  /** The costs, the cap and that no request was sent, ending in the lead-in to `command`. */
  text: string;
  /** `analyze` with `--max-cost` at the worst case rounded up to a whole dollar, at least 1. */
  command: string;
}

/**
 * Words a cost refusal. `runFlags` are the `analyze` flags that select the run, such as
 * `--run <id>`. `cli` prefixes a humanish command: the CLI passes `cli` from
 * src/cli/invocation.ts, and the Observer, which cannot read the install, a bare `humanish`.
 * This module keeps only type imports, so the Observer can bundle it.
 */
export function costRefusal(
  cost: RefusedAnalysisCost,
  runFlags: string,
  cli: (rest: string) => string,
): CostRefusal {
  return {
    text: `The expected cost is $${cost.expectedCostUsd.toFixed(2)} and the worst case is $${cost.worstCaseCostUsd.toFixed(2)}. With a ${MARGIN_PERCENT}% margin the expected cost is over the $${cost.maxCostUsd} cap, so no request was sent. To run it, raise the cap:`,
    command: cli(`analyze ${runFlags} --max-cost ${Math.max(1, Math.ceil(cost.worstCaseCostUsd))}`),
  };
}

/** The admission's refused cost, when it refused the analysis for its cost. */
export function refusedCost(admission: {
  error: string | null;
  estimatedCostUsd: number | null;
  worstCaseCostUsd: number | null;
  maxCostUsd: number | null;
}): RefusedAnalysisCost | undefined {
  const { error, estimatedCostUsd, worstCaseCostUsd, maxCostUsd } = admission;
  return error === "analysis_budget_exceeded" &&
    estimatedCostUsd !== null &&
    worstCaseCostUsd !== null &&
    maxCostUsd !== null
    ? { expectedCostUsd: estimatedCostUsd, worstCaseCostUsd, maxCostUsd }
    : undefined;
}
