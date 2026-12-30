// Formatting, closing-summary extraction, provider turn wrapping, and post-run analysis for
// zero-config quick-runs.

import path from "node:path";
import type { ActorTokenUsage, ActorTrace } from "../actors/contract.js";
import { ComputerUseAdmissionLimitError } from "../actors/computer-use/admission-limit.js";
import type {
  CuaProvider,
  CuaSpendGate,
  CuaTurn,
  CuaTurnRequest,
} from "../actors/computer-use/loop.js";
import type { ReasoningEffort } from "../actors/reasoning-effort.js";
import {
  DEFAULT_ANALYSIS_EFFORT,
  DEFAULT_ANALYSIS_MODEL,
  DEFAULT_ANALYSIS_TIMEOUT_MS,
  DEFAULT_ANTHROPIC_ANALYSIS_MODEL,
  DEFAULT_AUTO_GEMINI_ANALYSIS_MODEL,
} from "../analysis/automatic-config.js";
import { loadAnalysis } from "../analysis/load.js";
import { DEFAULT_ANALYSIS_MAX_OUTPUT_TOKENS } from "../analysis/output-limit.js";
import { analyzeRun } from "../analysis/service.js";
import type { AnalysisConfig } from "../analysis/types.js";
import { resolveRunPath } from "../run/locate.js";
import type { VerifyResult } from "../verify/verify.js";
import { cwdFlag } from "./findings.js";
import type { SelectedQuickBrain } from "./quick-brain.js";

export const QUICK_RUN_SCHEMA = "humanish.quick-run-result.v1" as const;

export interface QuickRunAnalysisSummary {
  readonly ok: boolean;
  readonly provider: string;
  readonly model: string;
  readonly findingsCount: number;
  readonly estimatedCostUsd: number | null;
  readonly dispatched: boolean;
  readonly artifactPath?: string;
  readonly headlines?: string[];
  readonly error?: string;
}

export interface QuickRunResult {
  readonly schema: typeof QUICK_RUN_SCHEMA;
  readonly ok: boolean;
  readonly runId: string;
  readonly url: string;
  readonly mission: string;
  readonly persona?: string;
  readonly brain?: {
    readonly vendor: string;
    readonly model: string;
    readonly effort: ReasoningEffort;
    readonly keyName: string;
    readonly keySource: string;
  };
  readonly inputMode: "paced" | "instant";
  readonly wallTimeSec: number;
  readonly estimatedCostUsd: number | null;
  readonly participantCostUsd?: number | null;
  readonly steps: number;
  readonly outcome?: string;
  readonly summary?: string;
  readonly findings: string[];
  readonly warnings?: string[];
  readonly cacheDir?: string;
  readonly bundleDir?: string;
  readonly observerPath?: string;
  readonly verify?: {
    readonly ok: boolean;
    readonly shareSafety: VerifyResult["shareSafety"]["status"];
    readonly reasons?: string[];
  };
  readonly analysis?: QuickRunAnalysisSummary;
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}

/**
 * Extract structured findings (debrief friction reports and non-liked impressions) plus a
 * plain-English closing summary from the participant trace without guessing findings from prose.
 */
export function extractClosingSummary(
  trace: Pick<ActorTrace, "debrief" | "impressions" | "items" | "reason"> | undefined,
): {
  summary: string;
  findings: string[];
} {
  if (!trace) return { summary: "", findings: [] };
  const findings: string[] = [];
  if (trace.debrief?.report) {
    for (const line of trace.debrief.report.frictionReports ?? []) {
      if (line.trim()) findings.push(line.trim());
    }
  }
  if (trace.impressions && trace.impressions.status === "collected") {
    for (const item of trace.impressions.items) {
      if (item.kind !== "liked" && item.text.trim()) {
        findings.push(`[${item.kind}] ${item.text.trim()}`);
      }
    }
  }
  const summaryParts: string[] = [];
  if (trace.debrief?.report?.summary) summaryParts.push(trace.debrief.report.summary.trim());
  const messages = trace.items
    .filter((item) => item.kind === "message" && typeof item.text === "string" && item.text.trim())
    .map((item) => item.text!.trim());
  if (summaryParts.length === 0 && messages.length > 0) {
    summaryParts.push(messages.at(-1)!);
  }
  if (summaryParts.length === 0 && trace.reason) {
    summaryParts.push(trace.reason.trim());
  }
  const summary = summaryParts.join(" ").trim();
  return { summary, findings: [...new Set(findings)].slice(0, 8) };
}

function formatVerifyClarity(verify: NonNullable<QuickRunResult["verify"]>): string {
  const status = verify.ok ? "passed" : "failed";
  const note =
    verify.shareSafety === "local_only" && verify.reasons?.includes("RAW_SCREENSHOTS")
      ? " (unredacted screenshots)"
      : "";
  return `${status} (${verify.shareSafety})${note}`;
}

function formatVerifyCommand(cacheDir: string | undefined): string {
  if (!cacheDir) return "humanish verify";
  const flag = cwdFlag(cacheDir);
  return flag ? `humanish verify${flag}` : `humanish verify --cwd ${cacheDir}`;
}

/** Render a plain-English terminal summary for one zero-config quick-run result. */
export function formatQuickRunHuman(result: QuickRunResult): string {
  const lines: string[] = [];
  const costText =
    result.estimatedCostUsd === null ? "unpriced" : `~$${result.estimatedCostUsd.toFixed(4)}`;

  if (!result.ok && result.error) {
    lines.push(`humanish quick-run failed: ${result.error.message}`);
    if (result.bundleDir === undefined) {
      if (result.cacheDir) lines.push(`cache:    ${result.cacheDir}`);
      return `${lines.join("\n")}\n`;
    }
    lines.push(`session:  ${result.wallTimeSec.toFixed(1)}s, ${result.steps} steps, ${costText}`);
  } else {
    lines.push("");
    lines.push(
      `humanish quick-run complete (${result.wallTimeSec.toFixed(1)}s, ${result.steps} steps, ${costText})`,
    );
  }

  if (result.brain) {
    lines.push(
      `brain:    ${result.brain.model} (${result.brain.vendor}, ${result.inputMode}) via ${result.brain.keyName}`,
    );
  }
  lines.push(`target:   ${result.url}`);
  if (result.persona) lines.push(`persona:  ${result.persona}`);
  if (result.outcome) lines.push(`outcome:  ${result.outcome}`);

  if (result.findings.length > 0) {
    lines.push("");
    lines.push("Findings:");
    for (const item of result.findings) lines.push(`  - ${item}`);
  } else if (result.summary) {
    lines.push("");
    lines.push(`Summary: ${result.summary}`);
  }

  if (result.analysis) {
    lines.push("");
    if (result.analysis.ok) {
      const analysisCost =
        result.analysis.estimatedCostUsd === null
          ? "unpriced"
          : `~$${result.analysis.estimatedCostUsd.toFixed(4)}`;
      lines.push(
        `Analysis (${result.analysis.provider} ${result.analysis.model}, ${analysisCost}): ${result.analysis.findingsCount} finding${result.analysis.findingsCount === 1 ? "" : "s"}`,
      );
      for (const headline of result.analysis.headlines ?? []) {
        lines.push(`  - ${headline}`);
      }
      if (result.analysis.artifactPath) {
        lines.push(`analysis: ${result.analysis.artifactPath}`);
      }
    } else if (result.analysis.error) {
      lines.push(
        `Analysis (${result.analysis.provider} ${result.analysis.model}) failed: ${result.analysis.error}`,
      );
    }
  }

  if (result.warnings && result.warnings.length > 0) {
    lines.push("");
    for (const warning of result.warnings) lines.push(`warning:  ${warning}`);
  }

  lines.push("");
  if (result.verify) {
    lines.push(
      `verify:   ${formatVerifyClarity(result.verify)} -> ${formatVerifyCommand(result.cacheDir)}`,
    );
  }
  if (result.observerPath) lines.push(`observer: ${result.observerPath}`);
  if (result.bundleDir) {
    lines.push("reopen:   humanish observe --latest-quick");
    lines.push(`bundle:   ${result.bundleDir} (0 repo files written)`);
  } else if (result.cacheDir) {
    lines.push(`cache:    ${result.cacheDir}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Wrap a CuaProvider via a transparent Proxy so every provider property and capability (such as
 * `requireReportedUsageForSpendCap`, `requestPolicy`, `executionProfile`, and `conversation`)
 * stays intact while enforcing `--turns` through `ComputerUseAdmissionLimitError`.
 */
export function wrapQuickProvider(
  inner: CuaProvider,
  options: {
    readonly maxTurns?: number;
    readonly onStep: (stepNum: number, actions: readonly string[], note?: string) => void;
  },
): {
  provider: CuaProvider;
  getUsage: () => ActorTokenUsage;
  isUsageComplete: () => boolean;
  getActionCount: () => number;
} {
  const usage: ActorTokenUsage = {};
  let turnCount = 0;
  let actionCount = 0;
  let usageComplete = true;

  const recordUsage = (u: CuaTurn["usage"]) => {
    if (!u) {
      usageComplete = false;
      return;
    }
    usage.input = (usage.input ?? 0) + (u.input ?? 0);
    usage.output = (usage.output ?? 0) + (u.output ?? 0);
    if (u.cachedInput !== undefined) {
      usage.cachedInput = (usage.cachedInput ?? 0) + u.cachedInput;
    }
    if (u.cacheWriteInput !== undefined) {
      usage.cacheWriteInput = (usage.cacheWriteInput ?? 0) + u.cacheWriteInput;
    }
  };

  const nextTurn = async (
    req: CuaTurnRequest,
    signal: AbortSignal,
    spend?: CuaSpendGate,
  ): Promise<CuaTurn> => {
    if (options.maxTurns !== undefined && turnCount >= options.maxTurns) {
      throw new ComputerUseAdmissionLimitError();
    }
    turnCount += 1;
    const turn = await inner.nextTurn(req, signal, spend);
    recordUsage(turn.usage);
    actionCount += turn.actions.length;
    const labels = turn.actions.map((action) => {
      if (action.kind === "click") return `click(${action.x},${action.y})`;
      if (action.kind === "type") return `type(${action.text.length} chars)`;
      if (action.kind === "keypress") return `keypress(${action.keys.join("+")})`;
      return action.kind;
    });
    options.onStep(turnCount, labels, turn.done ? "finished" : undefined);
    return turn;
  };

  const debrief = inner.debrief
    ? async (req: CuaTurnRequest, signal: AbortSignal): Promise<CuaTurn> => {
        const turn = await inner.debrief!(req, signal);
        recordUsage(turn.usage);
        return turn;
      }
    : undefined;

  const requestImpressions = inner.requestImpressions
    ? async (req: CuaTurnRequest, signal: AbortSignal): Promise<CuaTurn> => {
        const turn = await inner.requestImpressions!(req, signal);
        recordUsage(turn.usage);
        return turn;
      }
    : undefined;

  const provider = new Proxy(inner, {
    get(target, prop) {
      if (prop === "nextTurn") return nextTurn;
      if (prop === "debrief") return debrief;
      if (prop === "requestImpressions") return requestImpressions;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    provider,
    getUsage: () => ({ ...usage }),
    isUsageComplete: () => usageComplete,
    getActionCount: () => actionCount,
  };
}

function analysisConfigForBrain(
  brain: SelectedQuickBrain,
  maxCostUsd: number,
  timeoutMs: number,
): AnalysisConfig {
  const boundedTimeout = Math.max(1, Math.min(DEFAULT_ANALYSIS_TIMEOUT_MS, Math.floor(timeoutMs)));
  if (brain.vendor === "google") {
    return {
      provider: "gemini",
      model: DEFAULT_AUTO_GEMINI_ANALYSIS_MODEL,
      question: null,
      maxCostUsd,
      timeoutMs: boundedTimeout,
      maxOutputTokens: DEFAULT_ANALYSIS_MAX_OUTPUT_TOKENS,
    };
  }
  if (brain.vendor === "anthropic") {
    return {
      provider: "anthropic",
      model: DEFAULT_ANTHROPIC_ANALYSIS_MODEL,
      question: null,
      maxCostUsd,
      timeoutMs: boundedTimeout,
      maxOutputTokens: DEFAULT_ANALYSIS_MAX_OUTPUT_TOKENS,
    };
  }
  return {
    model: DEFAULT_ANALYSIS_MODEL,
    reasoningEffort: DEFAULT_ANALYSIS_EFFORT,
    question: null,
    maxCostUsd,
    timeoutMs: boundedTimeout,
    maxOutputTokens: DEFAULT_ANALYSIS_MAX_OUTPUT_TOKENS,
  };
}

/**
 * Run optional single-key post-run analysis (`--analyze`) under the remaining `--max-usd`
 * admission budget and remaining `--timeout` deadline. Admission caps check expected cost before
 * dispatch and are not a provider billing guarantee.
 */
export async function runQuickPostAnalysis(args: {
  readonly cacheDir: string;
  readonly runId: string;
  readonly brain: SelectedQuickBrain;
  readonly maxUsd: number;
  readonly participantCostUsd: number | null;
  readonly deadlineMs: number;
  readonly log: (line: string) => void;
}): Promise<QuickRunAnalysisSummary> {
  const { cacheDir, runId, brain, maxUsd, participantCostUsd, deadlineMs, log } = args;
  const previewConfig = analysisConfigForBrain(brain, maxUsd, DEFAULT_ANALYSIS_TIMEOUT_MS);
  const analysisProviderName = previewConfig.provider ?? "openai";
  const model = previewConfig.model;

  if (participantCostUsd === null) {
    return {
      ok: false,
      provider: analysisProviderName,
      model,
      findingsCount: 0,
      estimatedCostUsd: null,
      dispatched: false,
      error:
        "Cannot establish the remaining --max-usd budget for post-run analysis because participant cost is unknown.",
    };
  }

  const remainingBudgetUsd = Number((maxUsd - participantCostUsd).toFixed(4));
  if (remainingBudgetUsd <= 0) {
    return {
      ok: false,
      provider: analysisProviderName,
      model,
      findingsCount: 0,
      estimatedCostUsd: 0,
      dispatched: false,
      error: `The $${maxUsd.toFixed(2)} --max-usd limit was already reached by participant spend ($${participantCostUsd.toFixed(4)}). Raise --max-usd to include post-run analysis.`,
    };
  }

  const remainingTimeoutMs = Math.floor(deadlineMs - Date.now());
  if (remainingTimeoutMs < 1_000) {
    return {
      ok: false,
      provider: analysisProviderName,
      model,
      findingsCount: 0,
      estimatedCostUsd: 0,
      dispatched: false,
      error: "The --timeout deadline elapsed before post-run analysis could start.",
    };
  }

  const analysisConfig = analysisConfigForBrain(brain, remainingBudgetUsd, remainingTimeoutMs);
  log(
    `running post-run analysis (${analysisProviderName} ${model}, remaining admission budget $${remainingBudgetUsd.toFixed(4)})...`,
  );
  const analyzed = await analyzeRun(
    cacheDir,
    runId,
    { config: analysisConfig, preferLargerOutput: true },
    { apiKey: brain.apiKey },
  );
  const dispatched = analyzed.usage?.dispatched === true;
  const estimatedCostUsd = !dispatched
    ? 0
    : analyzed.usage?.usageComplete === true
      ? analyzed.usage.estimatedCostUsd
      : null;

  if (!analyzed.ok) {
    return {
      ok: false,
      provider: analysisProviderName,
      model,
      findingsCount: 0,
      estimatedCostUsd,
      dispatched,
      error: analyzed.error?.message ?? "Analysis failed.",
    };
  }

  const prepared = await resolveRunPath(cacheDir, runId).catch(() => null);
  const loadedAnalysis = prepared ? await loadAnalysis(prepared).catch(() => null) : null;
  if (
    prepared === null ||
    loadedAnalysis === null ||
    loadedAnalysis.state !== "ready" ||
    loadedAnalysis.analysis?.result === null ||
    loadedAnalysis.analysis?.result === undefined
  ) {
    return {
      ok: false,
      provider: analysisProviderName,
      model,
      findingsCount: 0,
      estimatedCostUsd,
      dispatched,
      ...(analyzed.artifactPath === undefined
        ? {}
        : { artifactPath: path.resolve(cacheDir, analyzed.artifactPath) }),
      error: "Analysis finished, but the saved analysis artifact could not be read.",
    };
  }

  const foundList = loadedAnalysis.analysis.result.findings;
  return {
    ok: true,
    provider: analysisProviderName,
    model,
    findingsCount: foundList.length,
    estimatedCostUsd,
    dispatched,
    ...(analyzed.artifactPath === undefined
      ? {}
      : { artifactPath: path.resolve(cacheDir, analyzed.artifactPath) }),
    headlines: foundList
      .slice(0, 5)
      .map((item) => (item.headline ?? item.title).trim())
      .filter(Boolean),
  };
}
