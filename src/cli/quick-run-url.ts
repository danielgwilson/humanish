// URL parsing, display scrubbing, and CLI option validation for zero-config quick-runs.

import { isReasoningEffort, type ReasoningEffort } from "../actors/reasoning-effort.js";
import { redactText } from "../evidence/redaction.js";
import { isLoopbackUrl } from "../study/parse/subject.js";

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
