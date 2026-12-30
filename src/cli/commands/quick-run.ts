// Zero-config ephemeral quick-run (`humanish <url> [mission]` and `humanish quick <url> [mission]`).
// Drives the target URL via the production `execution.target: "local-cdp"` substrate (zero Docker,
// zero E2B, zero files written to the current repo), auto-selects the fastest available model from
// any single API key, verifies the produced Humanish bundle, optionally runs single-key post-run
// analysis (`--analyze`), and prints a plain-English summary.

import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";

import type { CuaProvider } from "../../actors/computer-use/loop.js";
import { PARTICIPANT_VENDORS } from "../../actors/computer-use/providers.js";
import { redactText } from "../../evidence/redaction.js";
import { openTarget } from "../../observer/render.js";
import { registerRunShutdownCleanup } from "../../run/active-runs.js";
import { loadRunBundle } from "../../run/locate.js";
import { estimateActorCost } from "../../run/pricing.js";
import { runStudyWith } from "../../run-study.js";
import { PERSONA_ID_PATTERN, resolveCommittedPersonasForCwd } from "../../study/persona-resolve.js";
import { STUDY_SCHEMA, type StudyConfig } from "../../study/types.js";
import { findLocalBrowser } from "../../substrates/local-cdp/browser.js";
import { validateLocalCdpEntryUrlAsync } from "../../substrates/local-cdp/trust.js";
import { verifyRun, type VerifyResult } from "../../verify/verify.js";
import { checkLoopbackTcpReachable } from "../dev-server-probe.js";
import { type CliIo, JSON_OPTION_DESCRIPTION, wantsJson, writeResult } from "../io.js";
import { selectQuickBrain, type SelectedQuickBrain } from "../quick-brain.js";
import {
  DEFAULT_MAX_RETAINED_QUICK_RUNS,
  cleanupEmptyQuickRunWrapper,
  prepareQuickRunCacheDir,
  pruneRetainedQuickRuns,
} from "../quick-run-cache.js";
import {
  QUICK_RUN_SCHEMA,
  combineQuickRunCost,
  extractClosingSummary,
  formatQuickRunHuman,
  resolveFinalQuickObserverPath,
  resolveQuickRunError,
  runQuickPostAnalysis,
  scrubQuickRunText,
  wrapQuickProvider,
  type QuickRunAnalysisSummary,
  type QuickRunResult,
} from "../quick-run-format.js";
import {
  DEFAULT_MAX_USD,
  DEFAULT_MISSION,
  DEFAULT_TIMEOUT_SEC,
  MAX_TURNS_CEILING,
  parseQuickRunInput,
  type ParsedQuickRunInput,
  type QuickRunOptions,
} from "../quick-run-url.js";
import { beginRunSignalPhase, handOverRunSignals } from "./run-signals.js";

export type { QuickRunOptions };

function mintQuickRunId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + "Z";
  const suffix = randomBytes(3).toString("hex");
  return `quick-${stamp}-${suffix}`;
}

async function hasPersonasDirectory(cwd: string): Promise<boolean> {
  for (const rel of [
    path.join("humanish", "personas"),
    path.join(".humanish", "local", "personas"),
  ]) {
    const info = await stat(path.join(cwd, rel)).catch(() => null);
    if (info?.isDirectory()) return true;
  }
  return false;
}

async function resolveQuickPersona(
  cwd: string,
  rawPersona: string | undefined,
): Promise<{
  readonly label?: string;
  readonly promptContext?: string;
  readonly warning?: string;
}> {
  const trimmed = rawPersona?.trim();
  if (!trimmed) return {};
  if (PERSONA_ID_PATTERN.test(trimmed)) {
    try {
      const resolved = await resolveCommittedPersonasForCwd(cwd, [trimmed], { required: false });
      const found = resolved.personas.get(trimmed);
      if (found !== undefined) {
        const parts = [`Persona: ${found.name} (${found.id}).`];
        if (found.background) parts.push(found.background);
        return { label: found.id, promptContext: parts.join("\n") };
      }
    } catch {
      // Fall back to inline persona framing when cwd has no readable persona directory.
    }
    if (await hasPersonasDirectory(cwd)) {
      return {
        label: trimmed,
        promptContext: `Persona: ${trimmed}. Approach the app with this perspective and expectations.`,
        warning: `Persona id "${trimmed}" was not found under humanish/personas/; using it as an inline persona description.`,
      };
    }
  }
  return {
    label: trimmed,
    promptContext: `Persona: ${trimmed}. Approach the app with this perspective and expectations.`,
  };
}

function buildQuickInstructions(
  displayUrl: string,
  mission: string,
  personaContext: string | undefined,
): string {
  return [
    `You are testing the web app at ${displayUrl} as a candid first-time user.`,
    ...(personaContext === undefined ? [] : [personaContext]),
    `Mission: ${mission}`,
    "Verify every action visually on screen before assuming it worked. If a button or control appears unresponsive, notice it explicitly and try a natural workaround (such as pressing Enter) to see whether the feature works another way.",
    "When finished, stop and give a concise plain-English summary of what worked, every bug or friction point observed, and any workaround you used.",
  ].join("\n");
}

function createStandardProvider(brain: SelectedQuickBrain): CuaProvider {
  return PARTICIPANT_VENDORS[brain.vendor].create({
    apiKey: brain.apiKey,
    model: brain.model,
    reasoningEffort: brain.effort,
    maxOutputTokens: brain.vendor === "openai" ? 4096 : 8192,
  });
}

function failQuickRun(
  command: Command,
  io: CliIo,
  partial: {
    url: string;
    mission: string;
    inputMode: "paced" | "instant";
    wallStartMs: number;
    runId?: string;
    cacheDir?: string;
  },
  code: string,
  message: string,
): void {
  const result: QuickRunResult = {
    schema: QUICK_RUN_SCHEMA,
    ok: false,
    runId: partial.runId ?? "not-created",
    url: partial.url,
    mission: redactText(partial.mission),
    inputMode: partial.inputMode,
    wallTimeSec: Number(((Date.now() - partial.wallStartMs) / 1000).toFixed(2)),
    estimatedCostUsd: null,
    steps: 0,
    findings: [],
    ...(partial.cacheDir === undefined ? {} : { cacheDir: partial.cacheDir }),
    error: { code, message: redactText(message) },
  };
  writeResult(command, io, result, formatQuickRunHuman);
  io.setExitCode(2);
}

function buildQuickStudyConfig(
  input: ParsedQuickRunInput,
  brain: SelectedQuickBrain,
  personaContext: string | undefined,
  participantTimeoutMs: number,
): StudyConfig {
  const scrub = (text: string) =>
    scrubQuickRunText(text, input.navigationUrl, input.displayUrl, input.rawUrl);
  const safePersona = personaContext === undefined ? undefined : scrub(personaContext);
  return {
    schema: STUDY_SCHEMA,
    id: "quick-run",
    route: "computer-use",
    subject: { source: "app-url", appUrl: input.navigationUrl },
    execution: {
      target: "local-cdp",
      timeoutMs: participantTimeoutMs,
      pointer: input.paced ? "glide" : "jump",
      desktop: { resolution: [1440, 900] },
    },
    actor: {
      type: "computer-use",
      provider: brain.vendor,
      model: brain.model,
      reasoningEffort: brain.effort,
      mission: buildQuickInstructions(input.displayUrl, scrub(input.mission), safePersona),
    },
    caps: { maxUsd: input.maxUsd },
    policies: input.loopback ? {} : { allowPublicTargets: true },
    review: { analysis: false },
  };
}

/** Drop study-manifest boilerplate warnings that do not apply to ephemeral quick-runs. */
function filterQuickStudyWarnings(warnings: readonly string[]): string[] {
  return warnings.filter(
    (warning) =>
      !warning.includes("study show quick-run") &&
      !warning.includes("policies.redactScreenshots") &&
      !warning.includes("gitignored .humanish/") &&
      !warning.includes("Observer renders verified local evidence artifacts") &&
      !warning.includes("Before filing public feedback"),
  );
}

/** Scrub full navigation URLs and secrets out of nested analysis diagnostics. */
function scrubAnalysisSummary(
  summary: QuickRunAnalysisSummary | undefined,
  input: ParsedQuickRunInput,
): QuickRunAnalysisSummary | undefined {
  if (summary === undefined) return undefined;
  const scrub = (text: string) =>
    scrubQuickRunText(text, input.navigationUrl, input.displayUrl, input.rawUrl);
  return {
    ...summary,
    ...(summary.headlines === undefined ? {} : { headlines: summary.headlines.map(scrub) }),
    ...(summary.warnings === undefined ? {} : { warnings: summary.warnings.map(scrub) }),
    ...(summary.error === undefined ? {} : { error: scrub(summary.error) }),
  };
}

/**
 * Hand off process signals from run-signals.ts (which exits immediately once no run is active)
 * to abort-only listeners kept active through post-run analysis, Observer refresh, and cache
 * pruning so Ctrl-C never terminates mid-lock or skips emitting the structured result.
 */
function handOverToAbortSignals(onSignal: () => void): () => void {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  handOverRunSignals();
  for (const sig of signals) process.on(sig, onSignal);
  return () => {
    for (const sig of signals) process.off(sig, onSignal);
  };
}

/** Execute requested post-run analysis or return an explicit failure when prerequisites are missing. */
async function maybeRunQuickAnalysis(args: {
  readonly requested: boolean;
  readonly interrupted: boolean;
  readonly verifyOk: boolean;
  readonly tracePresent: boolean;
  readonly cacheDir: string;
  readonly runId: string;
  readonly brain: SelectedQuickBrain;
  readonly maxUsd: number;
  readonly participantCostUsd: number | null;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}): Promise<QuickRunAnalysisSummary | undefined> {
  if (!args.requested || args.interrupted) return undefined;
  const provider = args.brain.vendor === "google" ? "gemini" : args.brain.vendor;
  if (!args.verifyOk) {
    return {
      ok: false,
      provider,
      model: args.brain.model,
      findingsCount: 0,
      estimatedCostUsd: 0,
      dispatched: false,
      error: "Post-run analysis skipped because bundle verification failed.",
    };
  }
  if (!args.tracePresent) {
    return {
      ok: false,
      provider,
      model: args.brain.model,
      findingsCount: 0,
      estimatedCostUsd: 0,
      dispatched: false,
      error:
        "Post-run analysis could not run because the participant trace was unavailable in the bundle.",
    };
  }
  return runQuickPostAnalysis(args);
}

function assembleQuickRunResult(args: {
  readonly input: ParsedQuickRunInput;
  readonly brain: SelectedQuickBrain;
  readonly personaLabel?: string;
  readonly runId: string;
  readonly cacheDir: string;
  readonly bundleDir?: string;
  readonly observerPath?: string;
  readonly wallStartMs: number;
  readonly participantCostUsd: number | null;
  readonly steps: number;
  readonly outcomeStatus?: string;
  readonly outcomeOk: boolean;
  readonly outcomeError?: { readonly code: string; readonly message: string };
  readonly summary: string;
  readonly findings: string[];
  readonly warnings: string[];
  readonly verify: VerifyResult;
  readonly analysisSummary?: QuickRunAnalysisSummary;
  readonly interrupted: boolean;
  readonly signalInterrupted: boolean;
}): QuickRunResult {
  const scrub = (text: string) =>
    scrubQuickRunText(text, args.input.navigationUrl, args.input.displayUrl, args.input.rawUrl);
  const verifyReasons = args.verify.shareSafety.reasons.map((reason) => reason.code);
  const analysisOk = args.analysisSummary === undefined || args.analysisSummary.ok;
  const runOk = args.outcomeOk && args.verify.ok && analysisOk && !args.interrupted;
  const error = resolveQuickRunError({
    runOk,
    interrupted: args.interrupted,
    signalInterrupted: args.signalInterrupted,
    ...(args.outcomeError === undefined ? {} : { outcomeError: args.outcomeError }),
    verifyOk: args.verify.ok,
    analysisOk,
    ...(args.analysisSummary?.error === undefined
      ? {}
      : { analysisError: args.analysisSummary.error }),
    navigationUrl: args.input.navigationUrl,
    displayUrl: args.input.displayUrl,
    rawUrl: args.input.rawUrl,
  });
  const { apiKey: _unusedKey, ...brainSummary } = args.brain;
  return {
    schema: QUICK_RUN_SCHEMA,
    ok: runOk,
    runId: args.runId,
    url: args.input.displayUrl,
    mission: scrub(args.input.mission),
    ...(args.personaLabel === undefined ? {} : { persona: scrub(args.personaLabel) }),
    brain: brainSummary,
    inputMode: args.input.inputMode,
    wallTimeSec: Number(((Date.now() - args.wallStartMs) / 1000).toFixed(2)),
    estimatedCostUsd: combineQuickRunCost(args.participantCostUsd, args.analysisSummary),
    ...(args.analysisSummary !== undefined ? { participantCostUsd: args.participantCostUsd } : {}),
    steps: args.steps,
    ...(args.outcomeStatus ? { outcome: args.outcomeStatus } : {}),
    ...(args.summary ? { summary: scrub(args.summary) } : {}),
    findings: args.findings.map(scrub),
    ...(args.warnings.length > 0 ? { warnings: args.warnings } : {}),
    cacheDir: args.cacheDir,
    ...(args.bundleDir === undefined ? {} : { bundleDir: args.bundleDir }),
    ...(args.observerPath === undefined ? {} : { observerPath: args.observerPath }),
    verify: {
      ok: args.verify.ok,
      shareSafety: args.verify.shareSafety.status,
      ...(verifyReasons.length > 0 ? { reasons: verifyReasons } : {}),
    },
    ...(args.analysisSummary === undefined ? {} : { analysis: args.analysisSummary }),
    ...(error === undefined ? {} : { error }),
  };
}

async function runQuickSession(args: {
  readonly input: ParsedQuickRunInput;
  readonly brain: SelectedQuickBrain;
  readonly persona: {
    readonly label?: string;
    readonly promptContext?: string;
    readonly warning?: string;
  };
  readonly runId: string;
  readonly cacheRoot: string;
  readonly cacheDir: string;
  readonly wallStartMs: number;
  readonly participantTimeoutMs: number;
  readonly options: QuickRunOptions;
  readonly log: (line: string) => void;
  readonly createProvider?: (brain: SelectedQuickBrain) => CuaProvider;
}): Promise<QuickRunResult> {
  const {
    input,
    brain,
    persona,
    runId,
    cacheRoot,
    cacheDir,
    wallStartMs,
    participantTimeoutMs,
    options,
    log,
    createProvider,
  } = args;
  const elapsedLabel = () => `${((Date.now() - wallStartMs) / 1000).toFixed(1)}s`;
  const sessionAbort = new AbortController();
  let signalInterrupted = false;
  const markSignalInterrupted = () => {
    signalInterrupted = true;
    sessionAbort.abort();
  };
  const unregisterAbort = registerRunShutdownCleanup(async () => {
    markSignalInterrupted();
  });
  let releasePostRunSignals: (() => void) | undefined;

  try {
    const baseProvider = createProvider ? createProvider(brain) : createStandardProvider(brain);
    const wrapped = wrapQuickProvider(baseProvider, {
      ...(input.turns === undefined ? {} : { maxTurns: input.turns }),
      onStep: (step, actions, note) => {
        const desc = actions.length > 0 ? actions.join(", ") : (note ?? "done");
        log(`  [turn ${step} @${elapsedLabel()}] ${desc}`);
      },
    });
    const studyConfig = buildQuickStudyConfig(
      input,
      brain,
      persona.promptContext,
      participantTimeoutMs,
    );
    const outcome = await runStudyWith(studyConfig, {
      cwd: cacheDir,
      runId,
      dryRun: false,
      open: false,
      env: { ...process.env, [brain.keyName]: brain.apiKey },
      createProvider: async () => wrapped.provider,
    });
    if (outcome.route !== "computer-use") {
      throw new Error(`Unexpected study route: ${outcome.route}`);
    }
    releasePostRunSignals = handOverToAbortSignals(markSignalInterrupted);

    const bundleDir = path.join(cacheDir, ".humanish", "runs", runId);
    const loaded = await loadRunBundle(cacheDir, runId).catch(() => null);
    const trace = loaded?.bundle.streams[0]?.actor;
    const { summary, findings } = extractClosingSummary(trace);
    const traceSteps = (trace?.items ?? []).filter((item) => item.kind === "ui_action").length;
    const steps = traceSteps > 0 ? traceSteps : wrapped.getActionCount();
    const participantUsageComplete =
      wrapped.isUsageComplete() &&
      !wrapped.provider.interactionUsageIncomplete &&
      trace?.interactionUsageIncomplete !== true &&
      trace?.debrief?.usageReported !== false &&
      loaded?.bundle.cost?.fullyEstimated !== false;
    const participantCostUsd = !participantUsageComplete
      ? null
      : trace?.estimatedCost !== undefined
        ? trace.estimatedCost.estimatedCostUsd
        : estimateActorCost(wrapped.getUsage(), brain.model).estimatedCostUsd;

    const verify = await verifyRun(cacheDir, runId);
    const preAnalysisInterrupted =
      signalInterrupted ||
      sessionAbort.signal.aborted ||
      trace?.stopCause === "harness_aborted" ||
      trace?.completionReason === "harness_error";
    const rawAnalysis = await maybeRunQuickAnalysis({
      requested: options.analyze === true,
      interrupted: preAnalysisInterrupted,
      verifyOk: verify.ok,
      tracePresent: trace !== undefined,
      cacheDir,
      runId,
      brain,
      maxUsd: input.maxUsd,
      participantCostUsd,
      signal: sessionAbort.signal,
      log,
    });
    const analysisSummary = scrubAnalysisSummary(rawAnalysis, input);

    const rawWarnings: string[] = [
      ...(persona.warning === undefined ? [] : [persona.warning]),
      ...filterQuickStudyWarnings(outcome.result.warnings),
      ...(analysisSummary?.warnings ?? []),
    ];
    const observerPath = await resolveFinalQuickObserverPath({
      cacheDir,
      runId,
      initialObserver: outcome.result.observer,
      analysisSucceeded: analysisSummary?.ok === true,
      warnings: rawWarnings,
    });
    if (!sessionAbort.signal.aborted) {
      rawWarnings.push(...(await pruneRetainedQuickRuns(cacheRoot, runId)));
    }
    const warnings = rawWarnings.map((item) =>
      scrubQuickRunText(item, input.navigationUrl, input.displayUrl, input.rawUrl),
    );

    return assembleQuickRunResult({
      input,
      brain,
      ...(persona.label === undefined ? {} : { personaLabel: persona.label }),
      runId,
      cacheDir,
      ...(loaded !== null ? { bundleDir } : {}),
      ...(observerPath === undefined ? {} : { observerPath }),
      wallStartMs,
      participantCostUsd,
      steps,
      ...(trace?.status ? { outcomeStatus: trace.status } : {}),
      outcomeOk: outcome.result.ok,
      ...(outcome.result.error === undefined ? {} : { outcomeError: outcome.result.error }),
      summary,
      findings,
      warnings,
      verify,
      ...(analysisSummary === undefined ? {} : { analysisSummary }),
      interrupted: preAnalysisInterrupted || signalInterrupted || sessionAbort.signal.aborted,
      signalInterrupted,
    });
  } finally {
    releasePostRunSignals?.();
    unregisterAbort();
  }
}

type QuickPreflightResult =
  | {
      readonly ok: true;
      readonly brain: SelectedQuickBrain;
      readonly browser: { readonly familyLabel: string; readonly source: string };
      readonly persona: {
        readonly label?: string;
        readonly promptContext?: string;
        readonly warning?: string;
      };
      readonly participantTimeoutMs: number;
      readonly runId: string;
      readonly cacheRoot: string;
      readonly cacheDir: string;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

async function preflightQuickRun(
  input: ParsedQuickRunInput,
  options: QuickRunOptions,
  wallStartMs: number,
): Promise<QuickPreflightResult> {
  try {
    await validateLocalCdpEntryUrlAsync(input.navigationUrl, !input.loopback);
  } catch (error) {
    return {
      ok: false,
      code: "HUMANISH_QUICK_TARGET_REFUSED",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const selected = await selectQuickBrain({
    cwd: process.cwd(),
    env: process.env,
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(input.effort === undefined ? {} : { effort: input.effort }),
  });
  if (!selected.ok) return { ok: false, code: selected.code, message: selected.message };

  const browser = await findLocalBrowser(process.env);
  if (!browser) {
    return {
      ok: false,
      code: "HUMANISH_QUICK_BROWSER_MISSING",
      message:
        "No local Chrome or Chromium binary found. Install Chrome or Chromium, run `npx playwright-core install chromium`, or set HUMANISH_BROWSER_COMMAND.",
    };
  }

  if (input.loopback) {
    const reachError = await checkLoopbackTcpReachable(input.navigationUrl, input.displayUrl);
    if (reachError)
      return { ok: false, code: "HUMANISH_QUICK_TARGET_UNREACHABLE", message: reachError };
  }

  const persona = await resolveQuickPersona(process.cwd(), options.persona);
  const participantTimeoutMs = Math.floor(wallStartMs + input.timeoutSec * 1000 - Date.now());
  if (participantTimeoutMs < 1_000) {
    return {
      ok: false,
      code: "HUMANISH_QUICK_TIMEOUT_EXCEEDED",
      message: `The ${input.timeoutSec}s --timeout budget elapsed during preflight before the browser session started.`,
    };
  }

  const runId = mintQuickRunId();
  try {
    const { root: cacheRoot, cacheDir } = await prepareQuickRunCacheDir(
      runId,
      process.cwd(),
      process.env,
    );
    return {
      ok: true,
      brain: selected.brain,
      browser,
      persona,
      participantTimeoutMs,
      runId,
      cacheRoot,
      cacheDir,
    };
  } catch (error) {
    return {
      ok: false,
      code: "HUMANISH_QUICK_CACHE_INVALID",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Execute one zero-config local-cdp quick-run writing only into the quick-runs cache directory. */
export async function executeQuickRun(
  io: CliIo,
  rawUrl: string,
  rawMission: string | undefined,
  options: QuickRunOptions,
  command: Command,
  deps?: { readonly createProvider?: (brain: SelectedQuickBrain) => CuaProvider },
): Promise<void> {
  const wallStartMs = Date.now();
  const machine = wantsJson(command) || options.json === true;
  const fallbackMission = rawMission?.trim() ? rawMission.trim() : DEFAULT_MISSION;
  const fallbackMode = options.instant === true ? "instant" : "paced";

  const parsedInput = parseQuickRunInput(rawUrl, rawMission, options);
  if (!parsedInput.ok) {
    const safeFallbackMission = scrubQuickRunText(
      fallbackMission,
      parsedInput.navigationUrl,
      parsedInput.url,
      rawUrl,
    );
    failQuickRun(
      command,
      io,
      {
        url: parsedInput.url,
        mission: safeFallbackMission,
        inputMode: fallbackMode,
        wallStartMs,
      },
      parsedInput.code,
      parsedInput.message,
    );
    return;
  }
  const input = parsedInput.parsed;
  const fail = (code: string, message: string, extra?: { runId?: string; cacheDir?: string }) =>
    failQuickRun(
      command,
      io,
      {
        url: input.displayUrl,
        mission: scrubQuickRunText(
          input.mission,
          input.navigationUrl,
          input.displayUrl,
          input.rawUrl,
        ),
        inputMode: input.inputMode,
        wallStartMs,
        ...extra,
      },
      code,
      scrubQuickRunText(message, input.navigationUrl, input.displayUrl, input.rawUrl),
    );

  const ready = await preflightQuickRun(input, options, wallStartMs);
  if (!ready.ok) {
    fail(ready.code, ready.message);
    return;
  }
  const { brain, browser, persona, participantTimeoutMs, runId, cacheRoot, cacheDir } = ready;

  const log = (line: string) => {
    if (!machine) io.writeErr(`${line}\n`);
  };
  if (!input.loopback) {
    const origin = new URL(input.navigationUrl).origin;
    log(
      `notice: public target ${origin} (allowPublicTargets enabled; local-cdp blocks requests to private or loopback networks).`,
    );
  }
  log(
    `humanish quick-run: ${input.displayUrl} | ${brain.model} (${brain.keyName} from ${brain.keySource}) | ${input.inputMode}${input.turns === undefined ? "" : ` | max ${input.turns} turns`}`,
  );
  log(`browser: ${browser.familyLabel} (${browser.source}) | cache: ${cacheDir}`);

  // Install run-signal handlers so Ctrl-C closes local-cdp Chromium, cleans temp profiles,
  // hands over to abort-only listeners during post-run work, and marks the quick-run interrupted.
  const signals = beginRunSignalPhase(io);
  try {
    const result = await runQuickSession({
      input,
      brain,
      persona,
      runId,
      cacheRoot,
      cacheDir,
      wallStartMs,
      participantTimeoutMs,
      options,
      log,
      ...(deps?.createProvider === undefined ? {} : { createProvider: deps.createProvider }),
    });
    if (options.open === true && !machine && result.observerPath) {
      openTarget(result.observerPath);
    }
    writeResult(command, io, result, formatQuickRunHuman);
    io.setExitCode(result.ok ? 0 : 2);
  } catch (error) {
    await cleanupEmptyQuickRunWrapper(cacheDir, runId);
    fail("HUMANISH_QUICK_RUN_ERROR", error instanceof Error ? error.message : String(error), {
      runId,
      cacheDir,
    });
  } finally {
    signals.release();
  }
}

/** Register `humanish quick <url> [mission]`. */
export function registerQuickCommand(parent: Command, io: CliIo): Command {
  return parent
    .command("quick")
    .argument("<url>", "Target app URL (for example http://localhost:3000 or :3000).")
    .argument("[mission]", "Plain-English task for the participant to attempt.")
    .description(
      `Run a zero-config local browser study against a URL using local Chromium over CDP. Stores bundles under $XDG_CACHE_HOME/humanish/quick-runs (or ~/.cache/humanish/quick-runs, retaining the newest ${DEFAULT_MAX_RETAINED_QUICK_RUNS} runs) and writes zero files to the current repo.`,
    )
    .summary("Run a zero-config browser study against a URL.")
    .option("--provider <vendor>", "Override the auto-selected vendor (openai, google, anthropic).")
    .option("--model <id>", "Override the auto-selected participant model.")
    .option(
      "--effort <level>",
      "Override the reasoning effort (levels accepted by the chosen model).",
    )
    .option("--persona <persona>", "Optional persona id (from humanish/personas/) or description.")
    .option("--turns <n>", `Maximum model turns before stopping (1-${MAX_TURNS_CEILING}).`)
    .option("--analyze", "Run post-run analysis on the quick-run bundle using the active key.")
    .option(
      "--instant",
      "Disable paced human pointer glide for faster mouse jumps between targets.",
    )
    .option("--max-usd <usd>", "Combined spend cap in USD.", String(DEFAULT_MAX_USD))
    .option("--timeout <sec>", "Browser session timeout in seconds.", String(DEFAULT_TIMEOUT_SEC))
    .option("--open", "Open the Observer HTML in the default browser after the run.")
    .option("--no-open", "Do not open a browser after the run.")
    .option("--json", JSON_OPTION_DESCRIPTION)
    .action(
      (url: string, mission: string | undefined, options: QuickRunOptions, command: Command) =>
        executeQuickRun(io, url, mission, options, command),
    );
}
