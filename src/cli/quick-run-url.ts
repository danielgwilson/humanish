// URL parsing, display scrubbing, and CLI option validation for zero-config quick-runs.

import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import { isReasoningEffort, type ReasoningEffort } from "../actors/reasoning-effort.js";
import { redactEncodedText } from "../evidence/encoded-text.js";
import { redactText } from "../evidence/redaction.js";
import { isLoopbackUrl } from "../study/parse/subject.js";
import {
  BUILT_IN_EVERYDAY_USER_PERSONA,
  personaToDirectives,
  type ResolvedPersona,
} from "../study/persona.js";
import { PERSONA_ID_PATTERN, resolveCommittedPersonasForCwd } from "../study/persona-resolve.js";
import { STUDY_SCHEMA, type StudyConfig } from "../study/types.js";
import type { SelectedQuickBrain } from "./quick-brain.js";
import { scrubQuickRunText, type QuickRunAnalysisSummary } from "./quick-run-format.js";

export const DEFAULT_MISSION =
  "Try this web app as a first-time user. Complete the primary workflow visible on screen, verify whether controls behave as expected, and report what worked plus any broken buttons, dead ends, or workarounds you discovered.";

export const DEFAULT_MAX_USD = 0.5;
export const DEFAULT_TIMEOUT_SEC = 90;
export const MAX_TURNS_CEILING = 200;

const INTEGER_TOKEN = /^\d+$/;
const DECIMAL_TOKEN = /^\d+(?:\.\d+)?$/;

export interface QuickRunOptions {
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly persona?: string;
  readonly turns?: string;
  readonly analyze?: boolean;
  readonly voice?: boolean;
  readonly instant?: boolean;
  readonly maxUsd?: string;
  readonly timeout?: string;
  readonly open?: boolean;
  readonly json?: boolean;
}

export interface ParsedQuickRunInput {
  readonly rawUrl: string;
  readonly navigationUrl: string;
  readonly displayUrl: string;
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
  | {
      readonly ok: false;
      readonly url: string;
      readonly navigationUrl?: string;
      readonly code: string;
      readonly message: string;
    };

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
  const schemeEnd = candidate.indexOf("://");
  if (schemeEnd !== -1) {
    const withoutQuery = candidate.slice(schemeEnd + 3).replace(/[?#].*$/, "");
    const firstSlash = withoutQuery.indexOf("/");
    const authority = firstSlash === -1 ? withoutQuery : withoutQuery.slice(0, firstSlash);
    if (authority.includes("@")) return null;
    // Reject ambiguous `user:digits/part@host` credential shapes before URL strips default ports (:80, :443).
    if (
      firstSlash !== -1 &&
      /^[^/@:\s]+:\d+$/.test(authority) &&
      !/^(?:localhost|127\.0\.0\.1|\[::1\]):/i.test(authority) &&
      /^\/[^/@]+@[^/@]+/.test(withoutQuery.slice(firstSlash))
    ) {
      return null;
    }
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

/**
 * Scrub a valid navigation URL down to origin + path (stripping query strings, fragments, and
 * userinfo) so private query parameters or one-time tokens never reach model prompts, terminal
 * logs, or JSON result envelopes.
 */
function scrubUrlForDisplay(validUrl: string): string {
  const parsed = new URL(validUrl);
  return redactText(`${parsed.origin}${parsed.pathname}`);
}

/** Omit rejected URLs containing `@` or ambiguous authority syntax so credentials or query params never echo. */
function sanitizeRejectedUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("@")) return "[redacted-url]";
  const withoutQuery = trimmed.replace(/[?#].*$/, "");
  const schemeEnd = withoutQuery.indexOf("://");
  if (schemeEnd === -1) {
    const firstSlash = withoutQuery.indexOf("/");
    const authority = firstSlash === -1 ? withoutQuery : withoutQuery.slice(0, firstSlash);
    if (authority.includes(":")) return "[redacted-url]";
    return redactText(withoutQuery);
  }
  try {
    const parsed = new URL(withoutQuery);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return redactText(parsed.toString());
  } catch {
    return "[redacted-url]";
  }
}

/** Validate and normalize raw quick-run arguments and numeric option bounds. */
export function parseQuickRunInput(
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
  const displayUrl = scrubUrlForDisplay(normalizedUrl);

  let parsedEffort: ReasoningEffort | undefined;
  if (options.effort !== undefined) {
    if (!isReasoningEffort(options.effort)) {
      return {
        ok: false,
        url: displayUrl,
        navigationUrl: normalizedUrl,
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
        url: displayUrl,
        navigationUrl: normalizedUrl,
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
        url: displayUrl,
        navigationUrl: normalizedUrl,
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
        url: displayUrl,
        navigationUrl: normalizedUrl,
        code: "HUMANISH_QUICK_INVALID_OPTION",
        message: "--timeout must be a whole number between 10 and 600 seconds.",
      };
    }
  }

  return {
    ok: true,
    parsed: {
      rawUrl: rawUrl.trim(),
      navigationUrl: normalizedUrl,
      displayUrl,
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

function buildQuickInstructions(
  displayUrl: string,
  mission: string,
  personaContext: string | undefined,
  voice = false,
): string {
  return [
    `You are testing the web app at ${displayUrl} as a candid first-time user.`,
    ...(personaContext === undefined ? [] : [personaContext]),
    `Mission: ${mission}`,
    ...(voice
      ? ["Speak your observations aloud briefly as you inspect the page and verify each step."]
      : []),
    "Verify every action visually on screen before assuming it worked. If a button or control appears unresponsive, notice it explicitly and try a natural workaround (such as pressing Enter) to see whether the feature works another way.",
    "When finished, stop and give a concise plain-English summary of what worked, every bug or friction point observed, and any workaround you used.",
  ].join("\n");
}

/** Build the local-cdp `StudyConfig` driven by a zero-config quick-run. */
export function buildQuickStudyConfig(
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
      mission: buildQuickInstructions(
        input.displayUrl,
        scrub(input.mission),
        safePersona,
        brain.voice === true,
      ),
    },
    caps: { maxUsd: input.maxUsd },
    policies: input.loopback ? {} : { allowPublicTargets: true },
    review: { analysis: false },
  };
}

/** Drop study-manifest boilerplate warnings that do not apply to ephemeral quick-runs. */
export function filterQuickStudyWarnings(warnings: readonly string[]): string[] {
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
export function scrubAnalysisSummary(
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

const QUICK_PERSONA_DIRS = [
  path.join("humanish", "personas"),
  path.join(".humanish", "local", "personas"),
] as const;

async function hasPersonasDirectory(cwd: string): Promise<boolean> {
  for (const rel of QUICK_PERSONA_DIRS) {
    const info = await stat(path.join(cwd, rel)).catch(() => null);
    if (info?.isDirectory()) return true;
  }
  return false;
}

type LocalPersonaProbe =
  | { readonly status: "found" | "missing" }
  | { readonly status: "error"; readonly message: string };

async function inspectLocalPersonaFile(cwd: string, personaId: string): Promise<LocalPersonaProbe> {
  for (const rel of QUICK_PERSONA_DIRS) {
    for (const ext of [".yaml", ".yml"]) {
      const candidate = path.join(cwd, rel, `${personaId}${ext}`);
      try {
        await lstat(candidate);
        return { status: "found" };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        const detail = redactText(error instanceof Error ? error.message : String(error));
        return {
          status: "error",
          message: `Persona ${personaId}: could not access ${path.join(rel, `${personaId}${ext}`)} (${detail}).`,
        };
      }
    }
  }
  return { status: "missing" };
}

/** Format a resolved persona for quick-run, appending opt-in familiarity and boundary directives. */
function formatQuickPersonaPrompt(persona: ResolvedPersona): string {
  const directives = personaToDirectives(persona);
  const parts = [`Persona: ${persona.name} (${persona.id}).`];
  if (persona.background) parts.push(persona.background);
  if (directives.domainFamiliarity) parts.push(directives.domainFamiliarity);
  if (directives.knowledgeBoundary) parts.push(redactEncodedText(directives.knowledgeBoundary));
  return parts.join("\n");
}

export type QuickPersonaResolution =
  | {
      readonly ok: true;
      readonly label?: string;
      readonly promptContext?: string;
      readonly warning?: string;
    }
  | {
      readonly ok: false;
      readonly code: "HUMANISH_QUICK_INVALID_PERSONA";
      readonly message: string;
    };

/** Resolve an optional `--persona` flag from local persona files, built-in presets, or inline text. */
export async function resolveQuickPersona(
  cwd: string,
  rawPersona: string | undefined,
): Promise<QuickPersonaResolution> {
  const trimmed = rawPersona?.trim();
  if (!trimmed) return { ok: true };
  if (PERSONA_ID_PATTERN.test(trimmed)) {
    const probe = await inspectLocalPersonaFile(cwd, trimmed);
    if (probe.status === "error") {
      return { ok: false, code: "HUMANISH_QUICK_INVALID_PERSONA", message: probe.message };
    }
    if (probe.status === "found") {
      try {
        const resolved = await resolveCommittedPersonasForCwd(cwd, [trimmed], { required: true });
        const found = resolved.personas.get(trimmed);
        if (found === undefined) {
          return {
            ok: false,
            code: "HUMANISH_QUICK_INVALID_PERSONA",
            message: `Persona ${trimmed}: local persona file could not be resolved.`,
          };
        }
        const quickWarnings = resolved.warnings.filter((item) => {
          const body = item.includes(": ") ? item.slice(item.indexOf(": ") + 2) : item;
          return (
            body.startsWith("traits.domain_familiarity") || body.startsWith("knowledge_boundary")
          );
        });
        return {
          ok: true,
          label: found.id,
          promptContext: formatQuickPersonaPrompt(found),
          ...(quickWarnings.length ? { warning: quickWarnings.join(" ") } : {}),
        };
      } catch (error) {
        const rawMessage = redactText(error instanceof Error ? error.message : String(error));
        const message = rawMessage.includes(trimmed)
          ? rawMessage
          : `Persona ${trimmed}: ${rawMessage}`;
        return {
          ok: false,
          code: "HUMANISH_QUICK_INVALID_PERSONA",
          message,
        };
      }
    }
    if (trimmed === BUILT_IN_EVERYDAY_USER_PERSONA.id) {
      return {
        ok: true,
        label: BUILT_IN_EVERYDAY_USER_PERSONA.id,
        promptContext: formatQuickPersonaPrompt(BUILT_IN_EVERYDAY_USER_PERSONA),
      };
    }
    if (await hasPersonasDirectory(cwd)) {
      return {
        ok: true,
        label: trimmed,
        promptContext: `Persona: ${trimmed}. Approach the app with this perspective and expectations.`,
        warning: `Persona id "${trimmed}" was not found under humanish/personas/ or .humanish/local/personas/; using it as an inline persona description.`,
      };
    }
  }
  return {
    ok: true,
    label: trimmed,
    promptContext: `Persona: ${trimmed}. Approach the app with this perspective and expectations.`,
  };
}
