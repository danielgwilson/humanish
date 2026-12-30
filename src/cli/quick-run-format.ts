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
import type { AnalysisArtifact, AnalysisConfig } from "../analysis/types.js";
import { redactText } from "../evidence/redaction.js";
import { renderObserver } from "../observer/render.js";
import { resolveRunPath } from "../run/locate.js";
import type { VerifyResult } from "../verify/verify.js";
import { cwdFlag } from "./findings.js";
import { cli } from "./invocation.js";
import type { SelectedQuickBrain } from "./quick-brain.js";

export const QUICK_RUN_SCHEMA = "humanish.quick-run-result.v1" as const;

export interface QuickRunAnalysisSummary {
  readonly ok: boolean;
  readonly status?: AnalysisArtifact["status"];
  readonly provider: string;
  readonly model: string;
  readonly findingsCount: number;
  readonly estimatedCostUsd: number | null;
  readonly dispatched: boolean;
  readonly artifactPath?: string;
  readonly headlines?: string[];
  readonly warnings?: string[];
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
    readonly voice?: boolean;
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
  readonly recordingPath?: string;
  readonly audioPath?: string;
  readonly ffmpegMissing?: boolean;
  readonly audioHint?: string;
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
  if (!cacheDir) return cli("verify");
  const flag = cwdFlag(cacheDir);
  return flag ? cli(`verify${flag}`) : cli(`verify --cwd ${cacheDir}`);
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
    const modeLabel = result.brain.voice
      ? `${result.brain.vendor}, voice, ${result.inputMode}`
      : `${result.brain.vendor}, ${result.inputMode}`;
    lines.push(`brain:    ${result.brain.model} (${modeLabel}) via ${result.brain.keyName}`);
  }
  lines.push(`target:   ${result.url}`);
  if (result.persona) lines.push(`persona:  ${result.persona}`);
  if (result.outcome) lines.push(`outcome:  ${result.outcome}`);
  if (result.recordingPath) lines.push(`video:    ${result.recordingPath}`);
  if (result.audioPath) lines.push(`audio:    ${result.audioPath}`);
  if (result.audioHint) lines.push(`hint:     ${result.audioHint}`);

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
      const statusLabel = result.analysis.status === "partial" ? ", partial coverage" : "";
      lines.push(
        `Analysis (${result.analysis.provider} ${result.analysis.model}${statusLabel}, ${analysisCost}): ${result.analysis.findingsCount} finding${result.analysis.findingsCount === 1 ? "" : "s"}`,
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
    lines.push(`reopen:   ${cli("observe --latest-quick")}`);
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
  let pendingUsage = false;

  const recordUsage = (turn: CuaTurn) => {
    const pending = turn.providerRequestPending === true;
    const u = turn.usage;
    if (pending) pendingUsage = true;
    if (pending && u === undefined) return;
    if (
      !u ||
      typeof u.input !== "number" ||
      !Number.isFinite(u.input) ||
      typeof u.output !== "number" ||
      !Number.isFinite(u.output)
    ) {
      usageComplete = false;
      return;
    }
    if (!pending) pendingUsage = false;
    usage.input = (usage.input ?? 0) + u.input;
    usage.output = (usage.output ?? 0) + u.output;
    if (u.cachedInput !== undefined) {
      usage.cachedInput = (usage.cachedInput ?? 0) + u.cachedInput;
    }
    if (u.cacheWriteInput !== undefined) {
      usage.cacheWriteInput = (usage.cacheWriteInput ?? 0) + u.cacheWriteInput;
    }
  };

  const dispatchTurn = async (invoke: () => Promise<CuaTurn>): Promise<CuaTurn> => {
    if (options.maxTurns !== undefined && turnCount >= options.maxTurns) {
      throw new ComputerUseAdmissionLimitError();
    }
    turnCount += 1;
    try {
      const turn = await invoke();
      recordUsage(turn);
      return turn;
    } catch (error) {
      usageComplete = false;
      throw error;
    }
  };

  const nextTurn = async (
    req: CuaTurnRequest,
    signal: AbortSignal,
    spend?: CuaSpendGate,
  ): Promise<CuaTurn> => {
    const turn = await dispatchTurn(() => inner.nextTurn(req, signal, spend));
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
    ? (req: CuaTurnRequest, signal: AbortSignal): Promise<CuaTurn> =>
        dispatchTurn(() => inner.debrief!(req, signal))
    : undefined;

  const requestImpressions = inner.requestImpressions
    ? (req: CuaTurnRequest, signal: AbortSignal): Promise<CuaTurn> =>
        dispatchTurn(() => inner.requestImpressions!(req, signal))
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
    isUsageComplete: () => usageComplete && !pendingUsage,
    getActionCount: () => actionCount,
  };
}

function analysisConfigForBrain(brain: SelectedQuickBrain, maxCostUsd: number): AnalysisConfig {
  if (brain.vendor === "google") {
    return {
      provider: "gemini",
      model: DEFAULT_AUTO_GEMINI_ANALYSIS_MODEL,
      question: null,
      maxCostUsd,
      timeoutMs: DEFAULT_ANALYSIS_TIMEOUT_MS,
      maxOutputTokens: DEFAULT_ANALYSIS_MAX_OUTPUT_TOKENS,
    };
  }
  if (brain.vendor === "anthropic") {
    return {
      provider: "anthropic",
      model: DEFAULT_ANTHROPIC_ANALYSIS_MODEL,
      question: null,
      maxCostUsd,
      timeoutMs: DEFAULT_ANALYSIS_TIMEOUT_MS,
      maxOutputTokens: DEFAULT_ANALYSIS_MAX_OUTPUT_TOKENS,
    };
  }
  return {
    model: DEFAULT_ANALYSIS_MODEL,
    reasoningEffort: DEFAULT_ANALYSIS_EFFORT,
    question: null,
    maxCostUsd,
    timeoutMs: DEFAULT_ANALYSIS_TIMEOUT_MS,
    maxOutputTokens: DEFAULT_ANALYSIS_MAX_OUTPUT_TOKENS,
  };
}

/**
 * Scrub full navigation URLs (including shorthand spellings carrying query/fragment/userinfo)
 * and detected secrets from text before prompts, logs, or outputs without mutating clean URLs.
 */
export function scrubQuickRunText(
  text: string,
  navigationUrl?: string,
  displayUrl?: string,
  rawUrl?: string,
): string {
  let cleaned = text;
  if (navigationUrl !== undefined && displayUrl !== undefined) {
    if (navigationUrl !== displayUrl) {
      cleaned = cleaned.split(navigationUrl).join(displayUrl);
    }
    try {
      const parsed = new URL(navigationUrl);
      const originPattern = parsed.origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      cleaned = cleaned.replace(
        new RegExp(`(${originPattern}[^\\s"'<>?#)]*)[?#][^\\s"'<>)]*`, "g"),
        "$1",
      );
    } catch {
      // Leave cleaned as-is when navigationUrl is not parseable.
    }
  }
  const trimmedRaw = rawUrl?.trim();
  if (trimmedRaw && displayUrl !== undefined) {
    if (trimmedRaw !== displayUrl && /[?#@]/.test(trimmedRaw)) {
      const escapedRaw = trimmedRaw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      cleaned = cleaned.replace(
        new RegExp(`(?<![A-Za-z0-9:/._@-])${escapedRaw}`, "g"),
        () => displayUrl,
      );
    }
    const shortMatch = /^((?:localhost|127\.0\.0\.1|\[::1\])?:\d{2,5})/i.exec(trimmedRaw);
    if (shortMatch !== null) {
      const authorityPattern = shortMatch[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      cleaned = cleaned.replace(
        new RegExp(`(${authorityPattern}[^\\s"'<>?#)]*)[?#][^\\s"'<>)]*`, "gi"),
        "$1",
      );
    }
  }
  return redactText(cleaned);
}

/** Compute a quick-run's structured error envelope when the run, verification, or analysis failed. */
export function resolveQuickRunError(args: {
  readonly runOk: boolean;
  readonly interrupted: boolean;
  readonly signalInterrupted?: boolean;
  readonly outcomeError?: { readonly code: string; readonly message: string };
  readonly verifyOk: boolean;
  readonly analysisOk: boolean;
  readonly analysisError?: string;
  readonly navigationUrl?: string;
  readonly displayUrl?: string;
  readonly rawUrl?: string;
}): QuickRunResult["error"] {
  if (args.runOk) return undefined;
  const scrub = (msg: string) =>
    scrubQuickRunText(msg, args.navigationUrl, args.displayUrl, args.rawUrl);
  if (args.signalInterrupted) {
    const detail = args.outcomeError?.message ? ` (${scrub(args.outcomeError.message)})` : "";
    return {
      code: "HUMANISH_RUN_INTERRUPTED",
      message: `Quick-run was interrupted before finishing${detail}.`,
    };
  }
  if (args.outcomeError !== undefined) {
    return { code: args.outcomeError.code, message: scrub(args.outcomeError.message) };
  }
  if (args.interrupted) {
    return {
      code: "HUMANISH_RUN_INTERRUPTED",
      message: "Quick-run was interrupted before finishing.",
    };
  }
  if (!args.verifyOk) {
    return {
      code: "HUMANISH_QUICK_VERIFY_FAILED",
      message: "Quick-run bundle failed verification.",
    };
  }
  if (!args.analysisOk) {
    return {
      code: "HUMANISH_QUICK_ANALYSIS_FAILED",
      message: scrub(args.analysisError ?? "Post-run analysis failed."),
    };
  }
  return {
    code: "HUMANISH_QUICK_RUN_FAILED",
    message: "Quick-run session did not complete cleanly.",
  };
}

/** Combine participant and dispatched post-run analysis costs, preserving null when either is unknown. */
export function combineQuickRunCost(
  participantCostUsd: number | null,
  analysis: QuickRunResult["analysis"],
): number | null {
  if (analysis === undefined || !analysis.dispatched) return participantCostUsd;
  if (participantCostUsd === null || analysis.estimatedCostUsd === null) return null;
  return Number((participantCostUsd + analysis.estimatedCostUsd).toFixed(6));
}

/** Refresh and confirm the final Observer path after optional post-run analysis. */
export async function resolveFinalQuickObserverPath(args: {
  readonly cacheDir: string;
  readonly runId: string;
  readonly initialObserver:
    | { readonly ok: boolean; readonly observerPath?: string; readonly error?: { message: string } }
    | undefined;
  readonly analysisSucceeded: boolean;
  readonly warnings: string[];
}): Promise<string | undefined> {
  const { cacheDir, runId, initialObserver, analysisSucceeded, warnings } = args;
  if (analysisSucceeded) {
    const refreshed = await renderObserver(cacheDir, runId, { open: false }).catch(() => null);
    if (refreshed?.ok === true && refreshed.observerPath !== undefined) {
      return path.resolve(cacheDir, refreshed.observerPath);
    }
    warnings.push(
      `Observer HTML could not be refreshed after analysis: ${redactText(refreshed?.error?.message ?? "unknown render error")}.`,
    );
    return undefined;
  }
  if (initialObserver?.ok === true && initialObserver.observerPath !== undefined) {
    return path.resolve(cacheDir, initialObserver.observerPath);
  }
  if (initialObserver !== undefined && !initialObserver.ok) {
    warnings.push(
      `Observer HTML could not be rendered: ${redactText(initialObserver.error?.message ?? "unknown render error")}.`,
    );
  }
  return undefined;
}

/** Floor remaining spend to microdollars so rounding never raises the authorized cap. */
function remainingBudgetFloor(maxUsd: number, spentUsd: number): number {
  return Math.floor((maxUsd - spentUsd) * 1e6) / 1e6;
}

async function admitQuickPostAnalysis(args: {
  readonly cacheDir: string;
  readonly runId: string;
  readonly brain: SelectedQuickBrain;
  readonly maxUsd: number;
  readonly participantCostUsd: number | null;
  readonly signal?: AbortSignal;
}): Promise<
  | {
      readonly ok: true;
      readonly config: AnalysisConfig;
      readonly preferLargerOutput: boolean;
      readonly provider: string;
      readonly model: string;
      readonly remainingBudgetUsd: number;
      readonly worstCaseUsd: number;
    }
  | { readonly ok: false; readonly refusal: QuickRunAnalysisSummary }
> {
  const { cacheDir, runId, brain, maxUsd, participantCostUsd, signal } = args;
  const previewConfig = analysisConfigForBrain(brain, maxUsd);
  const provider = previewConfig.provider ?? "openai";
  const model = previewConfig.model;
  const refuse = (error: string, estimatedCostUsd: number | null = 0) => ({
    ok: false as const,
    refusal: {
      ok: false,
      provider,
      model,
      findingsCount: 0,
      estimatedCostUsd,
      dispatched: false,
      error,
    },
  });

  if (signal?.aborted) {
    return refuse("Post-run analysis skipped because the quick-run was cancelled.");
  }
  if (participantCostUsd === null) {
    return refuse(
      "Cannot establish the remaining --max-usd budget for post-run analysis because participant cost is unknown.",
      null,
    );
  }
  const remainingBudgetUsd = remainingBudgetFloor(maxUsd, participantCostUsd);
  if (remainingBudgetUsd <= 0) {
    return refuse(
      `The $${maxUsd.toFixed(2)} --max-usd limit was already reached by participant spend ($${participantCostUsd.toFixed(4)}). Raise --max-usd to include post-run analysis.`,
    );
  }
  const config = analysisConfigForBrain(brain, remainingBudgetUsd);
  // Try the sized output allowance first; if its worst-case cost exceeds the remaining balance,
  // fall back to the 16,384-token default allowance so tight budgets still run when they fit.
  let chosenPreferLarger = true;
  let check = await analyzeRun(
    cacheDir,
    runId,
    {
      config,
      dryRun: true,
      preferLargerOutput: true,
      allowOutputRetry: false,
      enforceWorstCaseCap: true,
    },
    ...(signal === undefined ? [] : [{ signal }]),
  );
  if (!check.ok || !check.admission?.allowed) {
    const fallback = await analyzeRun(
      cacheDir,
      runId,
      {
        config,
        dryRun: true,
        preferLargerOutput: false,
        allowOutputRetry: false,
        enforceWorstCaseCap: true,
      },
      ...(signal === undefined ? [] : [{ signal }]),
    );
    if (fallback.ok && fallback.admission?.allowed) {
      check = fallback;
      chosenPreferLarger = false;
    }
  }

  if (!check.ok || !check.admission?.allowed) {
    const worst = check.admission?.worstCaseCostUsd;
    if (
      check.admission?.error === "analysis_cost_limit_exceeded" &&
      worst !== null &&
      worst !== undefined
    ) {
      const needed = participantCostUsd + worst;
      return refuse(
        `Analysis worst-case estimate ($${worst.toFixed(4)}) exceeds the remaining $${remainingBudgetUsd.toFixed(4)} budget under --max-usd ${maxUsd}. Retry with --max-usd ${(Math.ceil(needed * 100) / 100).toFixed(2)} (admission checks estimates before dispatch, not provider billing).`,
      );
    }
    return refuse(check.error?.message ?? "Post-run analysis was refused at admission.");
  }
  const worstCaseUsd = check.admission.worstCaseCostUsd;
  if (worstCaseUsd === null || signal?.aborted) {
    return refuse(
      signal?.aborted
        ? "Post-run analysis skipped because the quick-run was cancelled."
        : "Post-run analysis was refused because worst-case cost could not be established.",
    );
  }
  return {
    ok: true,
    config,
    preferLargerOutput: chosenPreferLarger,
    provider,
    model,
    remainingBudgetUsd,
    worstCaseUsd,
  };
}

/**
 * Run optional single-key post-run analysis (`--analyze`) under the remaining `--max-usd`
 * budget with its own standard analysis timeout and Ctrl-C cancellation support. Requires the
 * pre-dispatch worst-case estimate to fit the remaining balance (not a provider billing guarantee).
 */
export async function runQuickPostAnalysis(args: {
  readonly cacheDir: string;
  readonly runId: string;
  readonly brain: SelectedQuickBrain;
  readonly maxUsd: number;
  readonly participantCostUsd: number | null;
  readonly signal?: AbortSignal;
  readonly log: (line: string) => void;
}): Promise<QuickRunAnalysisSummary> {
  const { cacheDir, runId, brain, signal, log } = args;
  const admitted = await admitQuickPostAnalysis(args);
  if (!admitted.ok) return admitted.refusal;

  const { config, preferLargerOutput, provider, model, remainingBudgetUsd, worstCaseUsd } =
    admitted;
  log(
    `running post-run analysis (${provider} ${model}, worst-case estimate $${worstCaseUsd.toFixed(4)} within $${remainingBudgetUsd.toFixed(4)} remaining)...`,
  );
  const analyzed = await analyzeRun(
    cacheDir,
    runId,
    { config, preferLargerOutput, allowOutputRetry: false, enforceWorstCaseCap: true },
    { apiKey: brain.apiKey, ...(signal === undefined ? {} : { signal }) },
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
      ...(analyzed.status === undefined ? {} : { status: analyzed.status }),
      provider,
      model,
      findingsCount: 0,
      estimatedCostUsd,
      dispatched,
      ...(analyzed.warnings.length > 0 ? { warnings: analyzed.warnings } : {}),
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
      ...(analyzed.status === undefined ? {} : { status: analyzed.status }),
      provider,
      model,
      findingsCount: 0,
      estimatedCostUsd,
      dispatched,
      ...(analyzed.artifactPath === undefined
        ? {}
        : { artifactPath: path.resolve(cacheDir, analyzed.artifactPath) }),
      ...(analyzed.warnings.length > 0 ? { warnings: analyzed.warnings } : {}),
      error: "Analysis finished, but the saved analysis artifact could not be read.",
    };
  }

  const foundList = loadedAnalysis.analysis.result.findings;
  return {
    ok: true,
    ...(analyzed.status === undefined ? {} : { status: analyzed.status }),
    provider,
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
    ...(analyzed.warnings.length > 0 ? { warnings: analyzed.warnings } : {}),
  };
}
