// Zero-config ephemeral quick-run (`humanish <url> [mission]` and `humanish quick <url> [mission]`).
// Drives the target URL via the production `execution.target: "local-cdp"` substrate (zero Docker,
// zero E2B, zero files written to the current repo), auto-selects the fastest available model from
// any single API key, verifies the produced Humanish bundle, optionally runs single-key post-run
// analysis (`--analyze`), and prints a plain-English summary.

import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { Command } from "commander";

import type { CuaProvider } from "../../actors/computer-use/loop.js";
import { PARTICIPANT_VENDORS } from "../../actors/computer-use/providers.js";
import { isReasoningEffort, type ReasoningEffort } from "../../actors/reasoning-effort.js";
import { redactText } from "../../evidence/redaction.js";
import { openTarget } from "../../observer/render.js";
import { loadRunBundle } from "../../run/locate.js";
import { estimateActorCost } from "../../run/pricing.js";
import { runStudyWith } from "../../run-study.js";
import { isLoopbackUrl } from "../../study/parse/subject.js";
import { PERSONA_ID_PATTERN, resolveCommittedPersonasForCwd } from "../../study/persona-resolve.js";
import { STUDY_SCHEMA, type StudyConfig } from "../../study/types.js";
import { findLocalBrowser } from "../../substrates/local-cdp/browser.js";
import { validateLocalCdpEntryUrlAsync } from "../../substrates/local-cdp/trust.js";
import { verifyRun } from "../../verify/verify.js";
import { type CliIo, JSON_OPTION_DESCRIPTION, wantsJson, writeResult } from "../io.js";
import { selectQuickBrain, type SelectedQuickBrain } from "../quick-brain.js";
import { prepareQuickRunCacheDir } from "../quick-run-cache.js";
import {
  QUICK_RUN_SCHEMA,
  extractClosingSummary,
  formatQuickRunHuman,
  runQuickPostAnalysis,
  wrapQuickProvider,
  type QuickRunResult,
} from "../quick-run-format.js";
import { beginRunSignalPhase } from "./run-signals.js";

const DEFAULT_MISSION =
  "Try this web app as a first-time user. Complete the primary workflow visible on screen, verify whether controls behave as expected, and report what worked plus any broken buttons, dead ends, or workarounds you discovered.";

const DEFAULT_MAX_USD = 0.5;
const DEFAULT_TIMEOUT_SEC = 90;
const MAX_TURNS_CEILING = 200;
const INTEGER_TOKEN = /^\d+$/;
const DECIMAL_TOKEN = /^\d+(?:\.\d+)?$/;

export interface QuickRunOptions {
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly persona?: string;
  readonly turns?: string;
  readonly analyze?: boolean;
  readonly instant?: boolean;
  readonly maxUsd?: string;
  readonly timeout?: string;
  readonly open?: boolean;
  readonly json?: boolean;
}

/** True when the first CLI word looks like a target URL or localhost port shorthand. */
export function isQuickRunUrlArg(value: string): boolean {
  const trimmed = value.trim();
  if (/^https?:\/\/\S+/i.test(trimmed)) return true;
  if (/^(?:localhost|127\.0\.0\.1|\[::1\]):\d{2,5}(?:\/\S*)?$/i.test(trimmed)) return true;
  if (/^:\d{2,5}(?:\/\S*)?$/.test(trimmed)) return true;
  return false;
}

/** Normalize `:3099` or `localhost:3099` into a full `http://` URL; null if invalid. */
export function normalizeQuickRunUrl(raw: string): string | null {
  const trimmed = raw.trim();
  let candidate = trimmed;
  if (/^:\d{2,5}(?:\/\S*)?$/.test(trimmed)) {
    candidate = `http://localhost${trimmed}`;
  } else if (/^(?:localhost|127\.0\.0\.1|\[::1\]):\d{2,5}(?:\/\S*)?$/i.test(trimmed)) {
    candidate = `http://${trimmed}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Strip embedded URL userinfo and redact sensitive tokens before echoing a rejected target URL. */
function sanitizeRejectedUrl(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/i, "$1[REDACTED]@");
  try {
    const parsed = new URL(stripped);
    if (parsed.username !== "" || parsed.password !== "") {
      parsed.username = "";
      parsed.password = "";
    }
    return redactText(parsed.toString());
  } catch {
    return redactText(stripped);
  }
}

function mintQuickRunId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + "Z";
  const suffix = randomBytes(3).toString("hex");
  return `quick-${stamp}-${suffix}`;
}

function probeTcpHost(host: string, port: number, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (err: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(err);
    };
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      done(`Timed out after ${timeoutMs}ms waiting for ${host}:${port} to accept connections.`);
    }, timeoutMs);
    timer.unref?.();
    socket.once("connect", () => done(null));
    socket.once("error", (err) => done(err.message));
  });
}

/**
 * Connection-only TCP readiness check for loopback targets before launching Chromium so dead dev
 * servers fail fast without sending an HTTP GET that could consume a one-time application link.
 */
async function checkLoopbackReachable(
  targetUrl: string,
  timeoutMs = 2_500,
): Promise<string | null> {
  const parsed = new URL(targetUrl);
  const port = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (host.toLowerCase() === "localhost") {
    const startedAt = Date.now();
    const ipv4Err = await probeTcpHost("127.0.0.1", port, timeoutMs);
    if (ipv4Err === null) return null;
    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining >= 50) {
      const ipv6Err = await probeTcpHost("::1", port, remaining);
      if (ipv6Err === null) return null;
    }
    return `Could not reach ${targetUrl}: ${ipv4Err}`;
  }
  const err = await probeTcpHost(host, port, timeoutMs);
  return err === null ? null : `Could not reach ${targetUrl}: ${err}`;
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
  url: string,
  mission: string,
  personaContext: string | undefined,
): string {
  return [
    `You are testing the web app at ${url} as a candid first-time user.`,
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

interface ParsedQuickRunInput {
  readonly url: string;
  readonly loopback: boolean;
  readonly mission: string;
  readonly paced: boolean;
  readonly inputMode: "paced" | "instant";
  readonly effort?: ReasoningEffort;
  readonly turns?: number;
  readonly maxUsd: number;
  readonly timeoutSec: number;
}

type QuickRunInputParse =
  | { readonly ok: true; readonly parsed: ParsedQuickRunInput }
  | { readonly ok: false; readonly url: string; readonly code: string; readonly message: string };

function parseQuickRunInput(
  rawUrl: string,
  rawMission: string | undefined,
  options: QuickRunOptions,
): QuickRunInputParse {
  const mission = rawMission?.trim() ? rawMission.trim() : DEFAULT_MISSION;
  const paced = options.instant !== true;
  const inputMode = paced ? "paced" : "instant";
  const normalizedUrl = normalizeQuickRunUrl(rawUrl);
  if (!normalizedUrl) {
    const safeUrl = sanitizeRejectedUrl(rawUrl);
    return {
      ok: false,
      url: safeUrl,
      code: "HUMANISH_QUICK_INVALID_URL",
      message: `Invalid target URL "${safeUrl}". Pass an http:// or https:// URL without embedded credentials (for example http://localhost:3000).`,
    };
  }

  let parsedEffort: ReasoningEffort | undefined;
  if (options.effort !== undefined) {
    if (!isReasoningEffort(options.effort)) {
      return {
        ok: false,
        url: normalizedUrl,
        code: "HUMANISH_QUICK_INVALID_OPTION",
        message: `Unsupported --effort "${options.effort}".`,
      };
    }
    parsedEffort = options.effort;
  }

  let parsedTurns: number | undefined;
  if (options.turns !== undefined) {
    const token = options.turns.trim();
    const parsed = INTEGER_TOKEN.test(token) ? Number(token) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TURNS_CEILING) {
      return {
        ok: false,
        url: normalizedUrl,
        code: "HUMANISH_QUICK_INVALID_OPTION",
        message: `--turns must be a whole number between 1 and ${MAX_TURNS_CEILING}.`,
      };
    }
    parsedTurns = parsed;
  }

  let maxUsd = DEFAULT_MAX_USD;
  if (options.maxUsd !== undefined) {
    const token = options.maxUsd.trim();
    maxUsd = DECIMAL_TOKEN.test(token) ? Number(token) : Number.NaN;
    if (!Number.isFinite(maxUsd) || maxUsd <= 0 || maxUsd > 25) {
      return {
        ok: false,
        url: normalizedUrl,
        code: "HUMANISH_QUICK_INVALID_OPTION",
        message: "--max-usd must be greater than 0 and at most 25.",
      };
    }
  }

  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  if (options.timeout !== undefined) {
    const token = options.timeout.trim();
    timeoutSec = INTEGER_TOKEN.test(token) ? Number(token) : Number.NaN;
    if (!Number.isSafeInteger(timeoutSec) || timeoutSec < 10 || timeoutSec > 600) {
      return {
        ok: false,
        url: normalizedUrl,
        code: "HUMANISH_QUICK_INVALID_OPTION",
        message: "--timeout must be a whole number between 10 and 600 seconds.",
      };
    }
  }

  return {
    ok: true,
    parsed: {
      url: normalizedUrl,
      loopback: isLoopbackUrl(normalizedUrl),
      mission,
      paced,
      inputMode,
      ...(parsedEffort === undefined ? {} : { effort: parsedEffort }),
      ...(parsedTurns === undefined ? {} : { turns: parsedTurns }),
      maxUsd,
      timeoutSec,
    },
  };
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
    mission: partial.mission,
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

function resolveQuickRunError(args: {
  readonly runOk: boolean;
  readonly outcomeError?: { readonly code: string; readonly message: string };
  readonly verifyOk: boolean;
  readonly analysisOk: boolean;
  readonly analysisError?: string;
}): QuickRunResult["error"] {
  if (args.runOk) return undefined;
  if (args.outcomeError !== undefined) {
    return {
      code: args.outcomeError.code,
      message: redactText(args.outcomeError.message),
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
      message: redactText(args.analysisError ?? "Post-run analysis failed."),
    };
  }
  return {
    code: "HUMANISH_QUICK_RUN_FAILED",
    message: "Quick-run session did not complete cleanly.",
  };
}

function combineTotalCost(
  participantCostUsd: number | null,
  analysis: QuickRunResult["analysis"],
): number | null {
  if (analysis === undefined || !analysis.dispatched) return participantCostUsd;
  if (participantCostUsd === null || analysis.estimatedCostUsd === null) return null;
  return Number((participantCostUsd + analysis.estimatedCostUsd).toFixed(6));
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
  readonly cacheDir: string;
  readonly wallStartMs: number;
  readonly options: QuickRunOptions;
  readonly log: (line: string) => void;
  readonly createProvider?: (brain: SelectedQuickBrain) => CuaProvider;
}): Promise<QuickRunResult> {
  const { input, brain, persona, runId, cacheDir, wallStartMs, options, log, createProvider } =
    args;
  const deadlineMs = wallStartMs + input.timeoutSec * 1000;
  const elapsedLabel = () => `${((Date.now() - wallStartMs) / 1000).toFixed(1)}s`;
  const baseProvider = createProvider ? createProvider(brain) : createStandardProvider(brain);
  const wrapped = wrapQuickProvider(baseProvider, {
    ...(input.turns === undefined ? {} : { maxTurns: input.turns }),
    onStep: (step, actions, note) => {
      const desc = actions.length > 0 ? actions.join(", ") : (note ?? "done");
      log(`  [turn ${step} @${elapsedLabel()}] ${desc}`);
    },
  });

  const studyConfig: StudyConfig = {
    schema: STUDY_SCHEMA,
    id: "quick-run",
    route: "computer-use",
    subject: { source: "app-url", appUrl: input.url },
    execution: {
      target: "local-cdp",
      timeoutMs: input.timeoutSec * 1000,
      pointer: input.paced ? "glide" : "jump",
      desktop: { resolution: [1440, 900] },
    },
    actor: {
      type: "computer-use",
      provider: brain.vendor,
      model: brain.model,
      reasoningEffort: brain.effort,
      mission: buildQuickInstructions(input.url, input.mission, persona.promptContext),
    },
    caps: { maxUsd: input.maxUsd },
    policies: input.loopback ? {} : { allowPublicTargets: true },
    review: { analysis: false },
  };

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

  const bundleDir = path.join(cacheDir, ".humanish", "runs", runId);
  const loaded = await loadRunBundle(cacheDir, runId).catch(() => null);
  const trace = loaded?.bundle.streams[0]?.actor;
  const { summary, findings } = extractClosingSummary(trace);
  const traceSteps = (trace?.items ?? []).filter((item) => item.kind === "ui_action").length;
  const steps = traceSteps > 0 ? traceSteps : wrapped.getActionCount();
  const participantCostUsd =
    trace?.estimatedCost !== undefined
      ? trace.estimatedCost.estimatedCostUsd
      : wrapped.isUsageComplete() && !wrapped.provider.interactionUsageIncomplete
        ? estimateActorCost(wrapped.getUsage(), brain.model).estimatedCostUsd
        : null;

  const verify = await verifyRun(cacheDir, runId);
  const verifyReasons = verify.shareSafety.reasons.map((reason) => reason.code);
  const analysisSummary =
    options.analyze === true && verify.ok
      ? await runQuickPostAnalysis({
          cacheDir,
          runId,
          brain,
          maxUsd: input.maxUsd,
          participantCostUsd,
          deadlineMs,
          log,
        })
      : undefined;

  const warnings: string[] = [
    ...(persona.warning === undefined ? [] : [persona.warning]),
    ...outcome.result.warnings,
  ];
  let observerPath: string | undefined;
  if (outcome.result.observer?.ok === true && outcome.result.observer.observerPath !== undefined) {
    observerPath = path.resolve(cacheDir, outcome.result.observer.observerPath);
  } else if (outcome.result.observer !== undefined && !outcome.result.observer.ok) {
    warnings.push(
      `Observer HTML could not be rendered: ${redactText(outcome.result.observer.error?.message ?? "unknown render error")}.`,
    );
  }

  const analysisOk = analysisSummary === undefined || analysisSummary.ok;
  const runOk = outcome.result.ok && verify.ok && analysisOk;
  const estimatedCostUsd = combineTotalCost(participantCostUsd, analysisSummary);
  const wallTimeSec = Number(((Date.now() - wallStartMs) / 1000).toFixed(2));

  const error = resolveQuickRunError({
    runOk,
    ...(outcome.result.error === undefined ? {} : { outcomeError: outcome.result.error }),
    verifyOk: verify.ok,
    analysisOk,
    ...(analysisSummary?.error === undefined ? {} : { analysisError: analysisSummary.error }),
  });

  return {
    schema: QUICK_RUN_SCHEMA,
    ok: runOk,
    runId,
    url: input.url,
    mission: input.mission,
    ...(persona.label === undefined ? {} : { persona: persona.label }),
    brain: {
      vendor: brain.vendor,
      model: brain.model,
      effort: brain.effort,
      keyName: brain.keyName,
      keySource: brain.keySource,
    },
    inputMode: input.inputMode,
    wallTimeSec,
    estimatedCostUsd,
    ...(analysisSummary !== undefined ? { participantCostUsd } : {}),
    steps,
    ...(trace?.status ? { outcome: trace.status } : {}),
    ...(summary ? { summary } : {}),
    findings,
    ...(warnings.length > 0 ? { warnings } : {}),
    cacheDir,
    ...(loaded !== null ? { bundleDir } : {}),
    ...(observerPath === undefined ? {} : { observerPath }),
    verify: {
      ok: verify.ok,
      shareSafety: verify.shareSafety.status,
      ...(verifyReasons.length > 0 ? { reasons: verifyReasons } : {}),
    },
    ...(analysisSummary === undefined ? {} : { analysis: analysisSummary }),
    ...(error === undefined ? {} : { error }),
  };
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
    failQuickRun(
      command,
      io,
      { url: parsedInput.url, mission: fallbackMission, inputMode: fallbackMode, wallStartMs },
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
      { url: input.url, mission: input.mission, inputMode: input.inputMode, wallStartMs, ...extra },
      code,
      message,
    );

  try {
    await validateLocalCdpEntryUrlAsync(input.url, !input.loopback);
  } catch (error) {
    fail("HUMANISH_QUICK_TARGET_REFUSED", error instanceof Error ? error.message : String(error));
    return;
  }

  const selected = await selectQuickBrain({
    cwd: process.cwd(),
    env: process.env,
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(input.effort === undefined ? {} : { effort: input.effort }),
  });
  if (!selected.ok) {
    fail(selected.code, selected.message);
    return;
  }
  const { brain } = selected;

  const browser = await findLocalBrowser(process.env);
  if (!browser) {
    fail(
      "HUMANISH_QUICK_BROWSER_MISSING",
      "No local Chrome or Chromium binary found. Install Chrome or Chromium, run `npx playwright-core install chromium`, or set HUMANISH_BROWSER_COMMAND.",
    );
    return;
  }

  if (input.loopback) {
    const reachError = await checkLoopbackReachable(input.url);
    if (reachError) {
      fail("HUMANISH_QUICK_TARGET_UNREACHABLE", reachError);
      return;
    }
  }

  const persona = await resolveQuickPersona(process.cwd(), options.persona);
  const runId = mintQuickRunId();
  let cacheDir: string;
  try {
    ({ cacheDir } = await prepareQuickRunCacheDir(runId, process.cwd(), process.env));
  } catch (error) {
    fail("HUMANISH_QUICK_CACHE_INVALID", error instanceof Error ? error.message : String(error));
    return;
  }

  const log = (line: string) => {
    if (!machine) io.writeErr(`${line}\n`);
  };
  if (!input.loopback) {
    const origin = new URL(input.url).origin;
    log(
      `notice: public target ${origin} (allowPublicTargets enabled; local-cdp blocks requests to private or loopback networks).`,
    );
  }
  log(
    `humanish quick-run: ${input.url} | ${brain.model} (${brain.keyName} from ${brain.keySource}) | ${input.inputMode}${input.turns === undefined ? "" : ` | max ${input.turns} turns`}`,
  );
  log(`browser: ${browser.familyLabel} (${browser.source}) | cache: ${cacheDir}`);

  // Install run-signal handlers so Ctrl-C closes local-cdp Chromium, cleans temp profiles,
  // and marks the quick-run interrupted rather than leaking session directories.
  const signals = beginRunSignalPhase(io);
  try {
    const result = await runQuickSession({
      input,
      brain,
      persona,
      runId,
      cacheDir,
      wallStartMs,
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
      "Run a zero-config ephemeral local browser study against a URL using local Chromium over CDP. Writes only to the user cache directory and leaves the current repo clean.",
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
    .option("--max-usd <usd>", "Spend cap in USD.", String(DEFAULT_MAX_USD))
    .option("--timeout <sec>", "Wall-clock timeout in seconds.", String(DEFAULT_TIMEOUT_SEC))
    .option("--open", "Open the Observer HTML in the default browser after the run.")
    .option("--no-open", "Do not open a browser after the run.")
    .option("--json", JSON_OPTION_DESCRIPTION)
    .action(
      (url: string, mission: string | undefined, options: QuickRunOptions, command: Command) =>
        executeQuickRun(io, url, mission, options, command),
    );
}
