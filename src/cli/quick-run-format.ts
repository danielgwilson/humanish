// Formatting, closing-summary extraction, and result types for zero-config quick-runs.

import path from "node:path";
import type { ActorTokenUsage, ActorTrace } from "../actors/contract.js";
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
import type { SelectedQuickBrain } from "./quick-brain.js";

export const QUICK_RUN_SCHEMA = "humanish.quick-run-result.v1" as const;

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
  readonly steps: number;
  readonly outcome?: string;
  readonly summary?: string;
  readonly findings: string[];
  readonly detours: string[];
  readonly cacheDir?: string;
  readonly bundleDir?: string;
  readonly observerPath?: string;
  readonly verify?: {
    readonly ok: boolean;
    readonly shareSafety: VerifyResult["shareSafety"]["status"];
    readonly reasons?: string[];
  };
  readonly analysis?: {
    readonly ok: boolean;
    readonly provider: string;
    readonly model: string;
    readonly findingsCount: number;
    readonly artifactPath?: string;
    readonly headlines?: string[];
    readonly error?: string;
  };
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}

/** Extract a plain-English summary and bullet findings from the finished participant trace. */
export function extractClosingSummary(trace: ActorTrace | undefined): {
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
  if (findings.length === 0 && summary) {
    for (const sentence of summary.split(/(?<=[.!?])\s+/)) {
      if (
        /\b(broken|did nothing|does nothing|nothing happened|nothing changed|no effect|didn't|did not|unresponsive|workaround|bug|issue|error|fail|stuck|truncat|swapped|reversed|instead|enter)\b/i.test(
          sentence,
        )
      ) {
        findings.push(sentence.trim());
      }
    }
  }
  return { summary, findings: [...new Set(findings)].slice(0, 8) };
}

/** Detect common UI control bypasses reported across participant actions and summary prose. */
export function detectDetours(trace: ActorTrace | undefined, summary: string): string[] {
  const actions = (trace?.items ?? [])
    .filter((item) => item.kind === "ui_action" && typeof item.title === "string")
    .map((item) => item.title!);
  const pressedEnter = actions.some((title) => /keypress.*enter/i.test(title));
  if (
    pressedEnter &&
    /\bsave\b/i.test(summary) &&
    /\benter\b/i.test(summary) &&
    /(did nothing|didn't|did not|unresponsive|broken|workaround|instead)/i.test(summary)
  ) {
    return ["Unresponsive Save control bypassed via Enter key workaround"];
  }
  return [];
}

function formatVerifyClarity(verify: NonNullable<QuickRunResult["verify"]>): string {
  const status = verify.ok ? "passed" : "failed";
  const note =
    verify.shareSafety === "local_only" && verify.reasons?.includes("RAW_SCREENSHOTS")
      ? " (unredacted screenshots)"
      : "";
  return `${status} (${verify.shareSafety})${note}`;
}

/** Render a plain-English terminal summary for one zero-config quick-run result. */
export function formatQuickRunHuman(result: QuickRunResult): string {
  const lines: string[] = [];
  if (!result.ok && result.error) {
    lines.push(`humanish quick-run failed: ${result.error.message}`);
    if (result.cacheDir) lines.push(`cache:    ${result.cacheDir}`);
    return `${lines.join("\n")}\n`;
  }

  const costText =
    result.estimatedCostUsd === null ? "unpriced" : `~$${result.estimatedCostUsd.toFixed(4)}`;
  lines.push("");
  lines.push(
    `humanish quick-run complete (${result.wallTimeSec.toFixed(1)}s, ${result.steps} steps, ${costText})`,
  );
  if (result.brain) {
    lines.push(
      `brain:    ${result.brain.model} (${result.brain.vendor}, ${result.inputMode}) via ${result.brain.keyName}`,
    );
  }
  lines.push(`target:   ${result.url}`);
  if (result.persona) lines.push(`persona:  ${result.persona}`);
  if (result.outcome) lines.push(`outcome:  ${result.outcome}`);

  if (result.detours.length > 0) {
    lines.push("");
    lines.push("Detours detected:");
    for (const item of result.detours) lines.push(`  - ${item}`);
  }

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
      lines.push(
        `Analysis (${result.analysis.provider} ${result.analysis.model}): ${result.analysis.findingsCount} finding${result.analysis.findingsCount === 1 ? "" : "s"}`,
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

  lines.push("");
  if (result.verify) {
    lines.push(
      `verify:   ${formatVerifyClarity(result.verify)} -> humanish verify --cwd ${result.cacheDir}`,
    );
  }
  if (result.observerPath) lines.push(`observer: ${result.observerPath}`);
  lines.push("reopen:   humanish observe --latest-quick");
  if (result.cacheDir) {
    lines.push(`bundle:   ${result.bundleDir ?? result.cacheDir} (0 repo files written)`);
  }
  return `${lines.join("\n")}\n`;
}

/** Wrap a CuaProvider to enforce optional `--turns` limits and emit turn progress callbacks. */
export function wrapQuickProvider(
  inner: CuaProvider,
  options: {
    readonly maxTurns?: number;
    readonly onStep: (stepNum: number, actions: readonly string[], note?: string) => void;
  },
): {
  provider: CuaProvider;
  getUsage: () => ActorTokenUsage;
  getActionCount: () => number;
} {
  const usage: ActorTokenUsage = {};
  let turnCount = 0;
  let actionCount = 0;

  const addUsage = (u: CuaTurn["usage"]) => {
    if (!u) return;
    usage.input = (usage.input ?? 0) + (u.input ?? 0);
    usage.output = (usage.output ?? 0) + (u.output ?? 0);
    if (u.cachedInput !== undefined) {
      usage.cachedInput = (usage.cachedInput ?? 0) + u.cachedInput;
    }
    if (u.cacheWriteInput !== undefined) {
      usage.cacheWriteInput = (usage.cacheWriteInput ?? 0) + u.cacheWriteInput;
    }
  };

  const provider: CuaProvider = {
    id: inner.id,
    ...(inner.version === undefined ? {} : { version: inner.version }),
    ...(inner.modelSettings === undefined ? {} : { modelSettings: inner.modelSettings }),
    capabilities: inner.capabilities,
    ...(inner.requiresFrame === undefined ? {} : { requiresFrame: inner.requiresFrame }),
    ...(inner.outputLimitRetry === undefined ? {} : { outputLimitRetry: inner.outputLimitRetry }),
    ...(inner.batchFailure === undefined ? {} : { batchFailure: inner.batchFailure }),
    ...(inner.batchScreenshots === undefined ? {} : { batchScreenshots: inner.batchScreenshots }),
    get interactionUsageIncomplete() {
      return inner.interactionUsageIncomplete ?? false;
    },
    get conversation() {
      return (
        inner.conversation ?? {
          mode: "explicit_context" as const,
          explicitReason: "stateless_api" as const,
          summarizedTurns: 0,
          requests: [],
        }
      );
    },
    async nextTurn(
      req: CuaTurnRequest,
      signal: AbortSignal,
      spend?: CuaSpendGate,
    ): Promise<CuaTurn> {
      if (options.maxTurns !== undefined && turnCount >= options.maxTurns) {
        return {
          actions: [],
          pendingSafetyChecks: [],
          done: true,
          message: `Stopped after reaching the quick-run turn limit (${options.maxTurns} turns).`,
        };
      }
      turnCount += 1;
      const turn = await inner.nextTurn(req, signal, spend);
      addUsage(turn.usage);
      actionCount += turn.actions.length;
      const labels = turn.actions.map((action) => {
        if (action.kind === "click") return `click(${action.x},${action.y})`;
        if (action.kind === "type") return `type(${action.text.length} chars)`;
        if (action.kind === "keypress") return `keypress(${action.keys.join("+")})`;
        return action.kind;
      });
      options.onStep(turnCount, labels, turn.done ? "finished" : undefined);
      return turn;
    },
    ...(inner.debrief
      ? {
          debrief: async (req: CuaTurnRequest, signal: AbortSignal) => {
            const turn = await inner.debrief!(req, signal);
            addUsage(turn.usage);
            return turn;
          },
        }
      : {}),
    ...(inner.requestImpressions
      ? {
          requestImpressions: async (req: CuaTurnRequest, signal: AbortSignal) => {
            const turn = await inner.requestImpressions!(req, signal);
            addUsage(turn.usage);
            return turn;
          },
        }
      : {}),
    close: () => (inner.close ? inner.close() : Promise.resolve()),
  };

  return {
    provider,
    getUsage: () => ({ ...usage }),
    getActionCount: () => actionCount,
  };
}

function analysisConfigForBrain(brain: SelectedQuickBrain, maxCostUsd: number): AnalysisConfig {
  const cap = Math.max(1, maxCostUsd);
  if (brain.vendor === "google") {
    return {
      provider: "gemini",
      model: DEFAULT_AUTO_GEMINI_ANALYSIS_MODEL,
      question: null,
      maxCostUsd: cap,
      timeoutMs: DEFAULT_ANALYSIS_TIMEOUT_MS,
      maxOutputTokens: DEFAULT_ANALYSIS_MAX_OUTPUT_TOKENS,
    };
  }
  if (brain.vendor === "anthropic") {
    return {
      provider: "anthropic",
      model: DEFAULT_ANTHROPIC_ANALYSIS_MODEL,
      question: null,
      maxCostUsd: cap,
      timeoutMs: DEFAULT_ANALYSIS_TIMEOUT_MS,
      maxOutputTokens: DEFAULT_ANALYSIS_MAX_OUTPUT_TOKENS,
    };
  }
  return {
    model: DEFAULT_ANALYSIS_MODEL,
    reasoningEffort: DEFAULT_ANALYSIS_EFFORT,
    question: null,
    maxCostUsd: cap,
    timeoutMs: DEFAULT_ANALYSIS_TIMEOUT_MS,
    maxOutputTokens: DEFAULT_ANALYSIS_MAX_OUTPUT_TOKENS,
  };
}

/** Run optional single-key post-run analysis (`--analyze`) on a completed quick-run bundle. */
export async function runQuickPostAnalysis(
  cacheDir: string,
  runId: string,
  brain: SelectedQuickBrain,
  maxUsd: number,
  log: (line: string) => void,
): Promise<NonNullable<QuickRunResult["analysis"]>> {
  const analysisConfig = analysisConfigForBrain(brain, maxUsd);
  const analysisProviderName = analysisConfig.provider ?? "openai";
  log(`running post-run analysis (${analysisProviderName} ${analysisConfig.model})...`);
  const analyzed = await analyzeRun(
    cacheDir,
    runId,
    { config: analysisConfig, preferLargerOutput: true },
    { apiKey: brain.apiKey },
  );
  if (!analyzed.ok) {
    return {
      ok: false,
      provider: analysisProviderName,
      model: analysisConfig.model,
      findingsCount: 0,
      error: analyzed.error?.message ?? "Analysis failed.",
    };
  }
  const prepared = await resolveRunPath(cacheDir, runId).catch(() => null);
  const loadedAnalysis = prepared ? await loadAnalysis(prepared).catch(() => null) : null;
  const foundList = loadedAnalysis?.analysis?.result?.findings ?? [];
  return {
    ok: true,
    provider: analysisProviderName,
    model: analysisConfig.model,
    findingsCount: foundList.length,
    ...(analyzed.artifactPath === undefined
      ? {}
      : { artifactPath: path.resolve(cacheDir, analyzed.artifactPath) }),
    headlines: foundList
      .slice(0, 5)
      .map((item) => (item.headline ?? item.title).trim())
      .filter(Boolean),
  };
}
