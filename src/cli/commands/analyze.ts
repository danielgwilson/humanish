import {
  analysisRequestsText,
  autoSelectAnalysisProvider,
  autoSelectAnalysisProviderFromNames,
  resolveAutomaticAnalysis,
  DEFAULT_ANALYSIS_EFFORT,
  DEFAULT_ANALYSIS_MODEL,
  DEFAULT_ANALYSIS_TIMEOUT_MS,
  DEFAULT_ANTHROPIC_ANALYSIS_MODEL,
  DEFAULT_AUTO_GEMINI_ANALYSIS_MODEL,
  DEFAULT_GEMINI_ANALYSIS_MODEL,
  type AutoSelectedAnalysisProvider,
} from "../../analysis/automatic-config.js";
import { Command, Option } from "commander";
import { isReasoningEffort } from "../../actors/reasoning-effort.js";
import { listAvailableModelKeyNames, MODEL_API_KEYS } from "../../keys/key-resolution.js";
import { forTerminal } from "../../routes/terminal/encoding.js";
import {
  analyzeRun,
  correctAnalysis,
  dryRunBundleRefusal,
  showAnalysis,
} from "../../analysis/service.js";
import { admissionRule } from "../../analysis/admission.js";
import type { AnalysisAdmission } from "../../analysis/execute.js";
import {
  ANTHROPIC_ANALYSIS_MODELS,
  GEMINI_ANALYSIS_MODELS,
  SUPPORTED_ANALYSIS_MODELS,
  analysisProviderForModel,
} from "../../analysis/models.js";
import { CODEX_ANALYSIS_MODEL } from "../../analysis/codex-config.js";
import { listAnalyses } from "../../analysis/store.js";
import { listAnalysisExecutions } from "../../analysis/store-executions.js";
import { resolveRunPath } from "../../run/locate.js";
import {
  type CliIo,
  CWD_OPTION_DESCRIPTION,
  discoverCliKeys,
  JSON_OPTION_DESCRIPTION,
  RUN_OPTION_DESCRIPTION,
  writeResult,
  humanError,
  wantsJson,
} from "../io.js";
import {
  type AnalysisFindings,
  analysisFindings,
  missingRunFindings,
  readRunAnalysis,
} from "../findings.js";
import { formatFindings } from "../findings-text.js";
import { resolvePhysicalCwd } from "../../run/paths.js";

/** Commander may collect a shared flag on the parent; only explicit values override leaf defaults. */
function analysisSelection<T extends { cwd: string; run: string }>(
  options: T,
  command: Command,
): T {
  const parent = command.parent;
  const selected = { ...options };
  for (const key of ["cwd", "run"] as const) {
    if (
      parent?.getOptionValueSource(key) === "cli" &&
      command.getOptionValueSource(key) !== "cli"
    ) {
      selected[key] = parent.getOptionValue(key) as T[typeof key];
    }
  }
  return selected;
}

export function registerAnalyzeCommand(parent: Command, io: CliIo): void {
  const analyze = parent
    .command("analyze")
    .enablePositionalOptions()
    .description(
      "Analyze retained participant evidence into versioned findings. Selected text and captures go to the chosen remote analyst. Opening Observer never starts analysis.",
    )
    .summary("Analyze a live run into evidence-linked findings.")
    .option("--run <id>", RUN_OPTION_DESCRIPTION, "latest")
    .option("--cwd <path>", CWD_OPTION_DESCRIPTION, ".")
    .option(
      "--provider <name>",
      "Analyst: openai, gemini (or google; sends evidence and captures to Google), anthropic (sends evidence and captures to Anthropic), or restricted codex account. When omitted with no --model, selects from whichever API key is present.",
    )
    .option(
      "--max-cost <usd>",
      `Required for OpenAI, Gemini and Anthropic, also with --dry-run: an analysis is refused before it sends anything if ${admissionRule("this")}. It does not limit billing. Unsupported for Codex.`,
    )
    .option(
      "--model <id>",
      `OpenAI: ${SUPPORTED_ANALYSIS_MODELS.join(", ")} (${DEFAULT_ANALYSIS_MODEL} at ${DEFAULT_ANALYSIS_EFFORT} effort). Gemini: ${GEMINI_ANALYSIS_MODELS.join(", ")} (${DEFAULT_GEMINI_ANALYSIS_MODEL} with --provider gemini, ${DEFAULT_AUTO_GEMINI_ANALYSIS_MODEL} when auto-selected). Anthropic: ${ANTHROPIC_ANALYSIS_MODELS.join(", ")} (${DEFAULT_ANTHROPIC_ANALYSIS_MODEL}). Codex: ${CODEX_ANALYSIS_MODEL} at low effort.`,
    )
    .option(
      "--reasoning-effort <level>",
      `OpenAI reasoning.effort, Gemini thinking level or Anthropic effort, from none, minimal, low, medium, high, xhigh and max; each model takes only the levels its provider documents for it, and others are refused before any request. When omitted: ${DEFAULT_ANALYSIS_EFFORT} for the default OpenAI analyst, high with --model, --provider gemini or --provider anthropic. Unsupported for Codex.`,
    )
    .option(
      "--question <text>",
      "Additional reviewer question; does not change participant instructions.",
    )
    .option(
      "--timeout-ms <ms>",
      "Request timeout, at most 600000 ms.",
      String(DEFAULT_ANALYSIS_TIMEOUT_MS),
    )
    .option(
      "--max-output-tokens <n>",
      "OpenAI, Gemini or Anthropic response-token limit including reasoning, 256–32768. Omit for a limit sized to the participants and effort. Unsupported for Codex.",
    )
    .option(
      "--video-analysis",
      "Use native MP4 video and audio analysis when a participant recording is present (sends evidence to Google gemini-helium when a Gemini key is available and --provider is omitted, or uses OpenAI gpt-6.3-astra video_read with --provider openai).",
    )
    .option(
      "--no-video-analysis",
      "Disable native MP4 video analysis and analyze discrete screenshots and transcript entries only.",
    )
    .option(
      "--dry-run",
      "Capture and validate local input and estimate admission; no request or analysis artifact.",
    )
    .option(
      "--rerun",
      "Create a new immutable version even when the same input and configuration were analyzed.",
    )
    .option("--json", JSON_OPTION_DESCRIPTION)
    .action((options, command) => handleAnalyze(io, options, command));
  analyze
    .command("list")
    .description("List immutable analysis versions, including failed attempts.")
    .option("--run <id>", RUN_OPTION_DESCRIPTION, "latest")
    .option("--cwd <path>", CWD_OPTION_DESCRIPTION, ".")
    .option("--json", JSON_OPTION_DESCRIPTION)
    .action((options, command) => handleAnalyzeList(io, options, command));
  analyze
    .command("show")
    .description(
      "Print a run's analysis findings with the evidence each one cites. --json prints the validated analysis record and its correction history. Defaults to the latest usable version.",
    )
    .option("--run <id>", RUN_OPTION_DESCRIPTION, "latest")
    .option("--id <id>", "Exact analysis version.")
    .option("--cwd <path>", CWD_OPTION_DESCRIPTION, ".")
    .option("--json", JSON_OPTION_DESCRIPTION)
    .action((options, command) => handleAnalyzeShow(io, options, command));
  analyze
    .command("correct")
    .description(
      "Append a human review note bound to one exact finding version; original claims remain intact.",
    )
    .option("--run <id>", RUN_OPTION_DESCRIPTION, "latest")
    .option("--cwd <path>", CWD_OPTION_DESCRIPTION, ".")
    .requiredOption("--analysis <id>", "Analysis version to review.")
    .requiredOption("--finding <id>", "Finding to review.")
    .addOption(
      new Option("--status <status>", "Review disposition.")
        .choices(["confirmed", "dismissed", "amended"])
        .makeOptionMandatory(),
    )
    .requiredOption("--reason <text>", "Why this disposition is supported.")
    .option("--claim <text>", "Replacement claim, required only for amended findings.")
    .option("--json", JSON_OPTION_DESCRIPTION)
    .action((options, command) => handleAnalyzeCorrect(io, options, command));
}

/**
 * Provider-independent pre-validation so invalid flags (such as `--max-cost nonsense`) fail
 * immediately without reading key files or invoking key discovery.
 */
function hasValidProviderIndependentOptions(options: {
  provider?: string;
  maxCost?: string;
  question?: string;
  timeoutMs: string;
  maxOutputTokens?: string;
  reasoningEffort?: string;
}): boolean {
  const timeout = Number(options.timeoutMs);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 600_000) return false;
  if (options.question !== undefined && options.question.length > 4000) return false;
  if (options.provider === "codex") return true;
  const maxCost = Number(options.maxCost);
  if (!Number.isFinite(maxCost) || maxCost <= 0 || maxCost > 1000) return false;
  if (options.maxOutputTokens !== undefined) {
    const tokens = Number(options.maxOutputTokens);
    if (!Number.isSafeInteger(tokens) || tokens < 256 || tokens > 32_768) return false;
  }
  if (options.reasoningEffort !== undefined && !isReasoningEffort(options.reasoningEffort)) {
    return false;
  }
  return true;
}

async function selectAnalyzeProvider(
  io: CliIo,
  options: {
    cwd: string;
    provider?: string;
    model?: string;
    maxCost?: string;
    question?: string;
    timeoutMs: string;
    maxOutputTokens?: string;
    reasoningEffort?: string;
    dryRun?: boolean;
  },
  explicitVideoAnalysis?: boolean,
): Promise<{
  readonly chosenProvider: string | undefined;
  readonly chosenModel: string | undefined;
  readonly keysDiscovered: boolean;
  readonly autoSelected: AutoSelectedAnalysisProvider | undefined;
  readonly autoSelectionEligible: boolean;
}> {
  let chosenProvider = options.provider;
  let chosenModel = options.model;
  let keysDiscovered = false;
  let autoSelected: AutoSelectedAnalysisProvider | undefined;
  const autoSelectionEligible = options.provider === undefined && options.model === undefined;

  if (autoSelectionEligible && hasValidProviderIndependentOptions(options)) {
    const preferGeminiVideo = (
      names: ReadonlySet<string>,
    ): AutoSelectedAnalysisProvider | undefined => {
      if (explicitVideoAnalysis === true) {
        if (names.has("GEMINI_API_KEY")) {
          return {
            provider: "gemini",
            model: DEFAULT_AUTO_GEMINI_ANALYSIS_MODEL,
            keyName: "GEMINI_API_KEY",
          };
        }
        if (names.has("GOOGLE_API_KEY")) {
          return {
            provider: "gemini",
            model: DEFAULT_AUTO_GEMINI_ANALYSIS_MODEL,
            keyName: "GOOGLE_API_KEY",
          };
        }
      }
      return autoSelectAnalysisProviderFromNames(names);
    };
    if (options.dryRun === true) {
      // Check key availability by name only (no values loaded, no keyDiscovery call, no `gh` spawn)
      // so dry-run estimates match the vendor live analysis will select.
      const availableNames = await listAvailableModelKeyNames(options.cwd, process.env);
      autoSelected = preferGeminiVideo(availableNames);
    } else {
      // Discover stored model keys first so a saved OPENAI_API_KEY takes precedence over an ambient
      // GOOGLE_API_KEY or ANTHROPIC_API_KEY set for another tool, while single-key Gemini or
      // Anthropic setups still auto-select cleanly (and explicit --video-analysis prefers Gemini).
      await discoverCliKeys({ io, cwd: options.cwd, only: MODEL_API_KEYS });
      keysDiscovered = true;
      const present = new Set<string>();
      for (const name of [
        "OPENAI_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "ANTHROPIC_API_KEY",
      ]) {
        if ((process.env[name]?.trim() ?? "") !== "") present.add(name);
      }
      autoSelected =
        explicitVideoAnalysis === true
          ? preferGeminiVideo(present)
          : autoSelectAnalysisProvider(process.env);
    }
    if (autoSelected !== undefined && autoSelected.provider !== "openai") {
      chosenProvider = autoSelected.provider;
      chosenModel = autoSelected.model;
    }
  } else if (options.provider === undefined && options.model !== undefined) {
    const inferred = analysisProviderForModel(options.model);
    if (inferred !== undefined && inferred !== "openai") {
      chosenProvider = inferred;
    }
  }

  return { chosenProvider, chosenModel, keysDiscovered, autoSelected, autoSelectionEligible };
}

async function handleAnalyze(
  io: CliIo,
  options: {
    cwd: string;
    run: string;
    provider?: string;
    maxCost?: string;
    model?: string;
    question?: string;
    timeoutMs: string;
    maxOutputTokens?: string;
    reasoningEffort?: string;
    videoAnalysis?: boolean;
    dryRun?: boolean;
    rerun?: boolean;
  },
  command: Command,
): Promise<void> {
  const videoAnalysisSource = command.getOptionValueSource("videoAnalysis");
  const explicitVideoAnalysis = videoAnalysisSource === "cli" ? options.videoAnalysis : undefined;
  const { chosenProvider, chosenModel, keysDiscovered, autoSelected, autoSelectionEligible } =
    await selectAnalyzeProvider(io, options, explicitVideoAnalysis);
  const selected = resolveAutomaticAnalysis({
    ...(chosenProvider === undefined ? {} : { provider: chosenProvider }),
    ...(chosenModel === undefined ? {} : { model: chosenModel }),
    ...(options.question === undefined ? {} : { question: options.question }),
    timeoutMs: Number(options.timeoutMs),
    ...(chosenProvider === "codex" && options.maxCost === undefined
      ? {}
      : { maxCostUsd: Number(options.maxCost) }),
    ...(options.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: Number(options.maxOutputTokens) }),
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
    ...(explicitVideoAnalysis === undefined ? {} : { videoAnalysis: explicitVideoAnalysis }),
  });
  if (!selected.ok || !selected.config) {
    const refusal = await dryRunBundleRefusal(
      await resolvePhysicalCwd(options.cwd),
      options.run,
      options.dryRun === true,
    );
    if (refusal) {
      writeResult(command, io, refusal, (value) => humanError(value.error));
      io.setExitCode(2);
      return;
    }
    const result = {
      schema: "humanish.analyze-result.v1",
      ok: false,
      run: options.run,
      dryRun: options.dryRun === true,
      reused: false,
      warnings: [],
      error: {
        code: "ANALYSIS_CONFIG_INVALID",
        message: selected.ok ? "Analysis is disabled." : selected.message,
      },
    };
    writeResult(command, io, result, (value) => humanError(value.error));
    io.setExitCode(2);
    return;
  }
  // Only a live API analysis sends a provider key. A dry run and the Codex account analyst
  // read no provider key, so they skip discovery and its `gh auth token` spawn.
  if (!keysDiscovered && options.dryRun !== true && selected.config.provider !== "codex") {
    await discoverCliKeys({ io, cwd: options.cwd, only: MODEL_API_KEYS });
  }
  if (autoSelectionEligible && autoSelected !== undefined) {
    io.writeErr(
      `Analyst: ${autoSelected.provider} ${selected.config.model} (from ${autoSelected.keyName})\n`,
    );
  }
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  process.once("SIGINT", cancel);
  try {
    const rawResult = await analyzeRun(
      options.cwd,
      options.run,
      {
        config: selected.config,
        preferLargerOutput: selected.preferLargerOutput === true,
        videoAnalysisAutoTier: {
          ...(options.provider !== undefined
            ? { explicitProvider: options.provider }
            : autoSelected !== undefined
              ? { explicitProvider: autoSelected.provider }
              : {}),
          ...(options.model === undefined ? {} : { explicitModel: options.model }),
          ...(options.reasoningEffort === undefined
            ? {}
            : { explicitEffort: options.reasoningEffort }),
          ...(explicitVideoAnalysis === undefined ? {} : { videoAnalysis: explicitVideoAnalysis }),
        },
        ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
        ...(options.rerun === undefined ? {} : { rerun: options.rerun }),
      },
      {
        signal: controller.signal,
        onProgress: (progress) =>
          io.writeErr(
            `Analysis ${progress.phase}: ${progress.evidenceCount} evidence items, ${progress.captureCount} captures.\n`,
          ),
      },
    );
    const result =
      autoSelectionEligible && rawResult.error?.code === "ANALYSIS_API_KEY_MISSING"
        ? {
            ...rawResult,
            error: {
              code: rawResult.error.code,
              message:
                "Set OPENAI_API_KEY, GEMINI_API_KEY (or GOOGLE_API_KEY), or ANTHROPIC_API_KEY to run analysis. --dry-run checks admission without a key or provider request.",
            },
          }
        : rawResult;
    writeResult(command, io, result, (value) => {
      if (value.ok && value.dryRun && selected.config?.provider === "codex")
        return "Local evidence and configuration passed admission. Codex CLI, login and model access were not checked. Dollar cost and output-token ceiling are unknown. No provider request sent.\n";
      if (value.ok && value.dryRun) return admittedDryRunText(value.admission);
      const lines: string[] = [];
      if (value.artifactPath)
        lines.push(
          `${value.reused ? "Reused" : "Saved"} ${value.status} analysis: ${value.artifactPath}`,
        );
      if (value.executionReceiptPath)
        lines.push(`Execution receipt: ${value.executionReceiptPath}`);
      if (value.rejectedOutputPath)
        lines.push(`Rejected output, kept locally for diagnosis: ${value.rejectedOutputPath}`);
      if (value.usage) {
        lines.push(
          `Recorded attempt usage${value.usage.usageComplete ? "" : " (incomplete)"}: ${value.usage.inputTokens ?? "unknown"} input tokens, ${value.usage.outputTokens ?? "unknown"} output tokens.`,
        );
        lines.push(
          `Estimated attempt cost: ${value.usage.estimatedCostUsd === null ? "unknown" : `$${value.usage.estimatedCostUsd}`}.`,
        );
      }
      if (value.reused) lines.push("No new request sent.");
      lines.push(...value.warnings);
      const stdout = lines.length === 0 ? "" : forTerminal(lines.join("\n") + "\n");
      // A failed analysis keeps its artifact and usage lines on stdout; the error goes to stderr.
      if (value.ok) return stdout;
      const error = value.error ?? { message: "Analysis unavailable." };
      return { ...(stdout ? { stdout } : {}), error };
    });
    io.setExitCode(result.ok ? 0 : 2);
  } finally {
    process.removeListener("SIGINT", cancel);
  }
}

async function handleAnalyzeList(
  io: CliIo,
  options: { cwd: string; run: string },
  command: Command,
): Promise<void> {
  options = analysisSelection(options, command);
  const prepared = await resolveRunPath(await resolvePhysicalCwd(options.cwd), options.run).catch(
    () => null,
  );
  const versions = prepared ? await listAnalyses(prepared) : [];
  const executions = prepared
    ? await listAnalysisExecutions(prepared)
    : { receipts: [], warnings: [] };
  const result = {
    schema: "humanish.analysis-history.v1",
    ok: prepared !== null,
    run: options.run,
    executions: executions.receipts,
    warnings: executions.warnings,
    versions: versions.map(({ id, state, analysis, warnings }) => ({
      id,
      state,
      status: analysis?.status ?? null,
      createdAt: analysis?.createdAt ?? null,
      findings: analysis?.result?.findings.length ?? null,
      usage: analysis?.usage ?? null,
      warnings,
    })),
  };
  writeResult(command, io, result, (value) => forTerminal(JSON.stringify(value, null, 2) + "\n"));
  io.setExitCode(result.ok ? 0 : 2);
}

async function handleAnalyzeShow(
  io: CliIo,
  options: { cwd: string; run: string; id?: string },
  command: Command,
): Promise<void> {
  options = analysisSelection(options, command);
  if (wantsJson(command)) {
    const result = await showAnalysis(options.cwd, options.run, options.id);
    writeResult(command, io, result, () => "");
    io.setExitCode(result.state === "invalid" ? 2 : 0);
    return;
  }
  const source = await readRunAnalysis(options.cwd, options.run, options.id);
  const findings = source ? analysisFindings(source) : missingRunFindings(options.cwd, options.run);
  writeResult(command, io, findings, formatAnalysisShowHuman);
  // The exit code the --json form gives for the same record.
  io.setExitCode(source === null || source.loaded.state === "invalid" ? 2 : 0);
}

/**
 * `analyze show` without --json: the findings, or why there are none and the command that gets
 * them.
 */
function formatAnalysisShowHuman(findings: AnalysisFindings): string {
  return (
    [`humanish analyze show ${findings.runId}`, "", ...formatFindings(findings)].join("\n") + "\n"
  );
}

async function handleAnalyzeCorrect(
  io: CliIo,
  options: {
    cwd: string;
    run: string;
    analysis: string;
    finding: string;
    status: "confirmed" | "dismissed" | "amended";
    reason: string;
    claim?: string;
  },
  command: Command,
): Promise<void> {
  options = analysisSelection(options, command);
  try {
    const correction = await correctAnalysis(options.cwd, options.run, {
      analysisId: options.analysis,
      findingId: options.finding,
      status: options.status,
      reason: options.reason,
      ...(options.claim === undefined ? {} : { replacementClaim: options.claim }),
    });
    writeResult(
      command,
      io,
      { schema: "humanish.analysis-correction-result.v1", ok: true, correction },
      (value) => `Saved correction ${value.correction.id}. Original analysis preserved.\n`,
    );
    io.setExitCode(0);
  } catch (error) {
    const code =
      error instanceof Error &&
      ["ANALYSIS_BUSY", "ANALYSIS_CORRECTION_HISTORY_UNAVAILABLE"].includes(error.message)
        ? error.message
        : "ANALYSIS_CORRECTION_INVALID";
    const message =
      code === "ANALYSIS_BUSY"
        ? "Another analysis or correction holds this run's lock. Retry after it finishes."
        : code === "ANALYSIS_CORRECTION_HISTORY_UNAVAILABLE"
          ? "Correction history is unavailable or full. No correction was added; existing records were preserved."
          : "Correction requires a current valid finding, a reason, and a replacement claim only for amended status. Sensitive text is rejected.";
    writeResult(
      command,
      io,
      {
        schema: "humanish.analysis-correction-result.v1",
        ok: false,
        error: { code, message },
      },
      (value) => value.error.message + "\n",
    );
    io.setExitCode(2);
  }
}

/**
 * An admitted dry run's costs: the expected cost, the worst case and the cap it was admitted
 * under. The worst case of an analysis in cohorts is every request writing its whole allowance.
 */
function admittedDryRunText(admission: AnalysisAdmission | undefined): string {
  const usd = (value: number | null | undefined): string =>
    value === null || value === undefined ? "unknown" : `$${value.toFixed(2)}`;
  const requests = analysisRequestsText(admission?.requests ?? 1);
  const writer =
    requests === undefined ? "the analyst writes its" : `every request (${requests}) writes its`;
  return `Expected cost: ${usd(admission?.estimatedCostUsd)}. Worst case: ${usd(admission?.worstCaseCostUsd)}, if ${writer} whole ${admission?.outputTokenAllowance ?? "unknown"}-token output allowance, reasoning included. Admitted under the $${admission?.maxCostUsd ?? "unknown"} cap. No request sent.\n`;
}
