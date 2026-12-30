import type { CuaAction, CuaSafetyCheck, CuaTurn } from "./loop.js";
import type { ReasoningEffort } from "../reasoning-effort.js";
import { isJpegBuffer, jpegSize, screenJpeg } from "./screen-jpeg.js";
import { screenSize } from "./zoom-view.js";
import { isFiniteNumber, isNonNegativeSafeInteger, isRecord } from "../../run/type-guards.js";

// The Google Gemini 4 computer-use wire format over the Gemini API generateContent endpoint
// (`tools: [{ computerUse: { environment: "ENVIRONMENT_BROWSER", excludedPredefinedFunctions } }]`).
// Pure mapping between Gemini's normalized 0..999 computer-use function calls and Humanish's
// provider-neutral CuaAction and CuaTurn types, with no network or key access.

/** Thinking levels Gemini 4 computer-use models document. */
export const GEMINI_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"] as const;
export type GeminiEffort = (typeof GEMINI_EFFORTS)[number];

/** Per-model documented thinking levels for listed Gemini 4 computer-use models. */
export const GEMINI_MODEL_EFFORTS = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-helium": ["minimal", "low", "medium", "high", "xhigh"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
} as const satisfies Record<string, readonly GeminiEffort[]>;

/** Default model when a study selects vendor `google` without naming a model. */
export const DEFAULT_GEMINI_CU_MODEL = "gemini-helium";

/** Default effort sent when the study declares none. */
export const DEFAULT_GEMINI_CU_EFFORT: GeminiEffort = "low";

/** Default maxOutputTokens per turn (includes thinking tokens). */
export const DEFAULT_GEMINI_MAX_OUTPUT_TOKENS = 8192;

/** Closing account output limit. */
const CLOSING_OUTPUT_LIMIT = 4096;

/** Fallback viewport dimensions when a frame has no readable dimensions. */
const FALLBACK_WIDTH = 1440;
const FALLBACK_HEIGHT = 900;

/** Default browser scroll distance in pixels, matching Google's browser computer-use contract. */
const DEFAULT_SCROLL_PX = 300;

/**
 * Predefined browser functions excluded from Gemini's computerUse tool: direct URL navigation
 * bypasses study destination policy, and stateful key_down/key_up have no CuaAction equivalent.
 */
export const GEMINI_EXCLUDED_FUNCTIONS = ["navigate", "key_down", "key_up"] as const;

/** Wire key for the Gemini content speaker (`user` or `model`), kept out of identifier spellings. */
const SPEAKER_KEY = "role";

/** What one Gemini functionCall maps to: executable desktop actions, or why it was rejected. */
export type GeminiActionMapping =
  | { readonly actions: readonly CuaAction[] }
  | { readonly rejected: string };

/** One Gemini functionCall emitted by a model turn. */
export interface GeminiFunctionCall {
  readonly id?: string;
  readonly name: string;
  /** Batch action indices in `turn.actions` corresponding to this call. */
  readonly positions: readonly number[];
  /** Safety check id emitted for this call when confirmation was requested. */
  readonly safetyCheckId?: string;
  /** Rejection reason when the call was invalid and not executed. */
  readonly rejected?: string;
}

export interface ParsedGeminiResponse {
  readonly turn: CuaTurn;
  /** The verbatim model content object (preserving thoughtSignature on every part). */
  readonly modelContent: Record<string, unknown> | undefined;
  readonly calls: readonly GeminiFunctionCall[];
  readonly finishReason: string | undefined;
  /** Present when the reply's billing metadata is outside the rate table. */
  readonly unpricedReason?: string;
}

/** Read PNG or JPEG dimensions from raw image bytes. */
export function frameDimensions(bytes: Buffer | undefined): { width: number; height: number } {
  const png = screenSize(bytes);
  if (png !== undefined) return png;
  const jpeg = jpegSize(bytes);
  if (jpeg !== undefined) return jpeg;
  return { width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT };
}

/** Denormalize a Gemini 0..999 coordinate to integer viewport pixels. */
export function denormalizeCoord(value: unknown, extent: number): number {
  if (!isFiniteNumber(value)) return 0;
  const clamped = Math.max(0, Math.min(999, value));
  return Math.max(0, Math.min(extent - 1, Math.round((clamped / 1000) * extent)));
}

const KEY_NAME_MAP: Readonly<Record<string, string>> = {
  control: "Control",
  ctrl: "Control",
  command: "Meta",
  cmd: "Meta",
  meta: "Meta",
  super: "Meta",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  enter: "Enter",
  return: "Enter",
  escape: "Escape",
  esc: "Escape",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  tab: "Tab",
  space: "Space",
  " ": "Space",
  up: "ArrowUp",
  arrowup: "ArrowUp",
  down: "ArrowDown",
  arrowdown: "ArrowDown",
  left: "ArrowLeft",
  arrowleft: "ArrowLeft",
  right: "ArrowRight",
  arrowright: "ArrowRight",
  pageup: "PageUp",
  page_up: "PageUp",
  pagedown: "PageDown",
  page_down: "PageDown",
  home: "Home",
  end: "End",
};

function normalizeKeyName(raw: string): string {
  const key = raw.trim();
  return KEY_NAME_MAP[key.toLowerCase()] ?? key;
}

function parseKeys(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map(normalizeKeyName);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    return value
      .split(/\+(?!$)/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .map(normalizeKeyName);
  }
  return [];
}

function bareActionName(name: string): string {
  const idx = name.lastIndexOf(":");
  return idx >= 0 ? name.slice(idx + 1) : name;
}

const ok = (...actions: CuaAction[]): GeminiActionMapping => ({ actions });
const rej = (reason: string): GeminiActionMapping => ({ rejected: reason });

function requireCoords(
  name: string,
  rawArgs: Record<string, unknown>,
  width: number,
  height: number,
): { x: number; y: number } | string {
  if (!isFiniteNumber(rawArgs.x) || !isFiniteNumber(rawArgs.y)) {
    return `${name} requires finite numeric x and y coordinates.`;
  }
  return { x: denormalizeCoord(rawArgs.x, width), y: denormalizeCoord(rawArgs.y, height) };
}

function mapTypeAction(
  name: string,
  rawArgs: Record<string, unknown>,
  width: number,
  height: number,
): GeminiActionMapping {
  const hasX = rawArgs.x !== undefined;
  const hasY = rawArgs.y !== undefined;
  if (name === "type_text_at" && (!isFiniteNumber(rawArgs.x) || !isFiniteNumber(rawArgs.y))) {
    return rej("type_text_at requires finite numeric x and y coordinates.");
  }
  if ((hasX || hasY) && (!isFiniteNumber(rawArgs.x) || !isFiniteNumber(rawArgs.y))) {
    return rej(`${name} received incomplete or non-numeric coordinates.`);
  }
  if (typeof rawArgs.text !== "string") {
    return rej(`${name} requires a string text argument.`);
  }
  const actions: CuaAction[] = [];
  if (isFiniteNumber(rawArgs.x) && isFiniteNumber(rawArgs.y)) {
    actions.push({
      kind: "click",
      x: denormalizeCoord(rawArgs.x, width),
      y: denormalizeCoord(rawArgs.y, height),
      button: "left",
    });
  }
  if (rawArgs.clear_before_typing === true) {
    actions.push({ kind: "keypress", keys: ["Control", "a"] });
    actions.push({ kind: "keypress", keys: ["Backspace"] });
  }
  if (rawArgs.text.length > 0) actions.push({ kind: "type", text: rawArgs.text });
  if (rawArgs.press_enter === true) {
    actions.push({ kind: "keypress", keys: ["Enter"] });
  }
  return actions.length > 0 ? { actions } : rej(`${name} produced no text or keystroke to send.`);
}

function mapDragAction(
  rawArgs: Record<string, unknown>,
  width: number,
  height: number,
): GeminiActionMapping {
  const startX = isFiniteNumber(rawArgs.start_x) ? rawArgs.start_x : rawArgs.x;
  const startY = isFiniteNumber(rawArgs.start_y) ? rawArgs.start_y : rawArgs.y;
  const endX = isFiniteNumber(rawArgs.end_x) ? rawArgs.end_x : rawArgs.destination_x;
  const endY = isFiniteNumber(rawArgs.end_y) ? rawArgs.end_y : rawArgs.destination_y;
  if (
    !isFiniteNumber(startX) ||
    !isFiniteNumber(startY) ||
    !isFiniteNumber(endX) ||
    !isFiniteNumber(endY)
  ) {
    return rej("drag_and_drop requires finite start and destination coordinates.");
  }
  return ok({
    kind: "drag",
    path: [
      { x: denormalizeCoord(startX, width), y: denormalizeCoord(startY, height) },
      { x: denormalizeCoord(endX, width), y: denormalizeCoord(endY, height) },
    ],
  });
}

const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

function mapScrollAction(
  name: string,
  rawArgs: Record<string, unknown>,
  width: number,
  height: number,
): GeminiActionMapping {
  const hasX = rawArgs.x !== undefined;
  const hasY = rawArgs.y !== undefined;
  if ((hasX || hasY) && (!isFiniteNumber(rawArgs.x) || !isFiniteNumber(rawArgs.y))) {
    return rej(`${name} received incomplete or non-numeric coordinates.`);
  }
  const dir =
    rawArgs.direction === undefined
      ? "down"
      : typeof rawArgs.direction === "string"
        ? rawArgs.direction.toLowerCase()
        : "";
  if (!SCROLL_DIRECTIONS.has(dir)) {
    return rej(`${name} direction must be up, down, left or right.`);
  }
  const x = isFiniteNumber(rawArgs.x) ? denormalizeCoord(rawArgs.x, width) : Math.round(width / 2);
  const y = isFiniteNumber(rawArgs.y)
    ? denormalizeCoord(rawArgs.y, height)
    : Math.round(height / 2);
  const mag = isFiniteNumber(rawArgs.magnitude_in_pixels)
    ? Math.abs(rawArgs.magnitude_in_pixels)
    : isFiniteNumber(rawArgs.magnitude)
      ? Math.round((Math.abs(rawArgs.magnitude) / 1000) * height)
      : DEFAULT_SCROLL_PX;
  const dx = dir === "left" ? -mag : dir === "right" ? mag : 0;
  const dy = dir === "up" ? -mag : dir === "down" ? mag : 0;
  return ok({ kind: "scroll", x, y, dx, dy });
}

/**
 * Map one Gemini 4 `computerUse` functionCall to executable CuaActions or a rejection reason.
 * Coordinates arrive on Gemini's 0..999 normalized grid and are mapped to `width x height`.
 */
export function geminiActionToCua(
  rawName: string,
  rawArgs: Record<string, unknown>,
  width: number,
  height: number,
): GeminiActionMapping {
  const name = bareActionName(rawName);
  switch (name) {
    case "click":
    case "click_at": {
      const pt = requireCoords(name, rawArgs, width, height);
      return typeof pt === "string" ? rej(pt) : ok({ kind: "click", ...pt, button: "left" });
    }
    case "double_click":
    case "double_click_at": {
      const pt = requireCoords(name, rawArgs, width, height);
      return typeof pt === "string" ? rej(pt) : ok({ kind: "double_click", ...pt });
    }
    case "triple_click":
    case "triple_click_at": {
      const pt = requireCoords(name, rawArgs, width, height);
      return typeof pt === "string" ? rej(pt) : ok({ kind: "triple_click", ...pt });
    }
    case "right_click":
    case "right_click_at": {
      const pt = requireCoords(name, rawArgs, width, height);
      return typeof pt === "string" ? rej(pt) : ok({ kind: "click", ...pt, button: "right" });
    }
    case "middle_click":
    case "middle_click_at": {
      const pt = requireCoords(name, rawArgs, width, height);
      return typeof pt === "string" ? rej(pt) : ok({ kind: "click", ...pt, button: "middle" });
    }
    case "mouse_down":
    case "mouse_up": {
      const kind = name === "mouse_down" ? "mouse_down" : "mouse_up";
      if (rawArgs.x === undefined && rawArgs.y === undefined) return ok({ kind, button: "left" });
      const pt = requireCoords(name, rawArgs, width, height);
      return typeof pt === "string" ? rej(pt) : ok({ kind, button: "left", ...pt });
    }
    case "move":
    case "hover_at": {
      const pt = requireCoords(name, rawArgs, width, height);
      return typeof pt === "string" ? rej(pt) : ok({ kind: "move", ...pt });
    }
    case "type":
    case "type_text_at":
      return mapTypeAction(name, rawArgs, width, height);
    case "drag_and_drop":
      return mapDragAction(rawArgs, width, height);
    case "scroll":
    case "scroll_at":
    case "scroll_document":
      return mapScrollAction(name, rawArgs, width, height);
    case "press_key":
    case "hotkey":
    case "key_combination": {
      const keys = parseKeys(rawArgs.keys ?? rawArgs.key);
      return keys.length > 0 ? ok({ kind: "keypress", keys }) : rej(`${name} requires keys.`);
    }
    case "key_down":
    case "key_up":
      return rej(`${name} is not supported; use hotkey or press_key instead.`);
    case "wait":
    case "wait_5_seconds": {
      if (name === "wait_5_seconds") return ok({ kind: "wait", ms: 5000 });
      if (
        rawArgs.seconds !== undefined &&
        (!isFiniteNumber(rawArgs.seconds) || rawArgs.seconds <= 0)
      ) {
        return rej("wait seconds must be a positive finite number.");
      }
      const secs = isFiniteNumber(rawArgs.seconds) ? rawArgs.seconds : 1;
      return ok({ kind: "wait", ms: Math.max(100, Math.round(secs * 1000)) });
    }
    case "take_screenshot":
    case "open_web_browser":
      return ok({ kind: "screenshot" });
    case "go_back":
      return ok({ kind: "keypress", keys: ["Alt", "ArrowLeft"] });
    case "go_forward":
      return ok({ kind: "keypress", keys: ["Alt", "ArrowRight"] });
    case "navigate":
    case "search":
      return rej(`${name} is disabled to keep participants on study-declared destinations.`);
    default:
      return rej(`Unknown computer-use action "${name}".`);
  }
}

const DECLINED_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "LANGUAGE",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
  "ESCALATION",
  "PUP_LIMITED_DISABLED",
]);

const CUT_OFF_REASONS = new Set(["MAX_TOKENS", "CONTINUATION"]);

const ALLOWED_SAFETY_DECISIONS = new Set(["allowed", "regular"]);
const STANDARD_GEMINI_TIERS = new Set([
  "standard",
  "unspecified",
  "service_tier_unspecified",
  "service_tier_standard",
]);

const isTokenCount = (value: unknown): value is number =>
  isNonNegativeSafeInteger(value) && value <= 1e12;

function usageOf(
  root: Record<string, unknown>,
  parts: readonly unknown[],
): { usage: CuaTurn["usage"] | undefined; unpricedReason?: string } {
  const usage = isRecord(root.usageMetadata) ? root.usageMetadata : undefined;
  if (usage === undefined) return { usage: undefined };

  const tier =
    typeof root.serviceTier === "string"
      ? root.serviceTier
      : typeof usage.serviceTier === "string"
        ? usage.serviceTier
        : undefined;
  const normalizedTier = tier?.trim().toLowerCase();
  const unpricedReason =
    normalizedTier !== undefined && !STANDARD_GEMINI_TIERS.has(normalizedTier)
      ? `The reply was served on Gemini tier "${tier}", which the rate table does not price.`
      : undefined;

  const prompt = isTokenCount(usage.promptTokenCount) ? usage.promptTokenCount : undefined;
  if (prompt === undefined) {
    return { usage: undefined, ...(unpricedReason ? { unpricedReason } : {}) };
  }

  const optCount = (key: string): { present: boolean; value: number | undefined } => {
    if (usage[key] === undefined) return { present: false, value: 0 };
    return { present: true, value: isTokenCount(usage[key]) ? usage[key] : undefined };
  };
  const toolPrompt = optCount("toolUsePromptTokenCount");
  const candidates = optCount("candidatesTokenCount");
  const thoughts = optCount("thoughtsTokenCount");
  const cached = optCount("cachedContentTokenCount");
  const cacheWrite = optCount(
    usage.cachedContentWriteTokenCount !== undefined
      ? "cachedContentWriteTokenCount"
      : "cacheCreationTokenCount",
  );
  const total = optCount("totalTokenCount");
  if (
    toolPrompt.value === undefined ||
    candidates.value === undefined ||
    thoughts.value === undefined ||
    cached.value === undefined ||
    cacheWrite.value === undefined ||
    total.value === undefined
  ) {
    return { usage: undefined, ...(unpricedReason ? { unpricedReason } : {}) };
  }

  const input = prompt + toolPrompt.value;
  const output = candidates.value + thoughts.value;
  // Cached and cache-write counts are subsets of promptTokenCount, never toolUsePromptTokenCount.
  if (cached.value + cacheWrite.value > prompt) {
    return { usage: undefined, ...(unpricedReason ? { unpricedReason } : {}) };
  }
  if (total.present && total.value !== input + output) {
    return { usage: undefined, ...(unpricedReason ? { unpricedReason } : {}) };
  }
  // Never fabricate output=0 when neither candidatesTokenCount nor thoughtsTokenCount was reported,
  // unless totalTokenCount explicitly confirms zero output tokens on an empty response.
  const hasVisibleOrCallPart = parts.some(
    (part) =>
      isRecord(part) &&
      part.thought !== true &&
      (part.text !== undefined || part.functionCall !== undefined),
  );
  if (!candidates.present && !thoughts.present) {
    if (!total.present || total.value !== input || parts.length > 0) {
      return { usage: undefined, ...(unpricedReason ? { unpricedReason } : {}) };
    }
  } else if (!candidates.present && hasVisibleOrCallPart && !total.present) {
    return { usage: undefined, ...(unpricedReason ? { unpricedReason } : {}) };
  }

  return {
    usage: {
      input,
      output,
      ...(cached.value > 0 ? { cachedInput: cached.value } : {}),
      ...(cacheWrite.value > 0 ? { cacheWriteInput: cacheWrite.value } : {}),
      // Preserve unsupported Gemini tiers under a Gemini-scoped tag so the pricing table leaves
      // them declared-absent instead of applying standard rates (even for "flex" or "priority").
      ...(unpricedReason === undefined
        ? {}
        : { serviceTier: `gemini:${normalizedTier || "unknown"}` }),
    },
    ...(unpricedReason === undefined ? {} : { unpricedReason }),
  };
}

type SafetyDecisionResult =
  | { readonly kind: "allow" }
  | { readonly kind: "confirm"; readonly check: CuaSafetyCheck }
  | { readonly kind: "block"; readonly category: string };

function inspectSafetyDecision(
  rawDecision: unknown,
  callId: string | undefined,
  callIndex: number,
  usedIds: Set<string>,
): SafetyDecisionResult {
  if (rawDecision === undefined) return { kind: "allow" };
  if (!isRecord(rawDecision)) {
    const category =
      typeof rawDecision === "string" && rawDecision.trim().length > 0
        ? rawDecision.trim()
        : "safety_blocked";
    return { kind: "block", category };
  }
  const decision = typeof rawDecision.decision === "string" ? rawDecision.decision : "";
  if (decision === "require_confirmation") {
    const baseId = callId ?? `gemini_safety_${callIndex + 1}`;
    let uniqueId = baseId;
    for (let suffix = 2; usedIds.has(uniqueId); suffix += 1) {
      uniqueId = `${baseId}_${suffix}`;
    }
    usedIds.add(uniqueId);
    return {
      kind: "confirm",
      check: {
        id: uniqueId,
        code: "require_confirmation",
        message:
          typeof rawDecision.explanation === "string" && rawDecision.explanation.length > 0
            ? rawDecision.explanation
            : "Gemini computer_use requested confirmation before executing this action.",
      },
    };
  }
  if (ALLOWED_SAFETY_DECISIONS.has(decision)) return { kind: "allow" };
  return { kind: "block", category: decision || "safety_blocked" };
}

/**
 * Parse a Gemini `generateContent` response into a provider-neutral CuaTurn,
 * preserving the verbatim model `content` (including `thoughtSignature`) for multi-turn replay.
 */
export function parseGeminiResponse(
  raw: unknown,
  width: number,
  height: number,
): ParsedGeminiResponse {
  const root = isRecord(raw) ? raw : {};
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  const candidate = isRecord(candidates[0]) ? candidates[0] : undefined;
  const finishReason =
    candidate !== undefined && typeof candidate.finishReason === "string"
      ? candidate.finishReason
      : undefined;
  const content =
    candidate !== undefined && isRecord(candidate.content) ? candidate.content : undefined;
  const parts = Array.isArray(content?.parts) ? content.parts : [];

  const reasoningParts: string[] = [];
  const messageParts: string[] = [];
  const actions: CuaAction[] = [];
  const calls: GeminiFunctionCall[] = [];
  const safetyChecks: CuaSafetyCheck[] = [];
  const usedSafetyIds = new Set<string>();
  let rejectedProposal: CuaTurn["rejectedProposal"];
  let safetyBlockedCategory: string | undefined;

  for (const rawPart of parts) {
    if (!isRecord(rawPart)) continue;
    if (rawPart.thought === true && typeof rawPart.text === "string" && rawPart.text.trim()) {
      reasoningParts.push(rawPart.text.trim());
      continue;
    }
    if (typeof rawPart.text === "string" && rawPart.text.trim()) {
      messageParts.push(rawPart.text.trim());
      continue;
    }
    if (!isRecord(rawPart.functionCall)) continue;
    const fc = rawPart.functionCall;
    const name = typeof fc.name === "string" ? fc.name : "";
    const id = typeof fc.id === "string" ? fc.id : undefined;
    const args = isRecord(fc.args) ? fc.args : {};
    const intent = typeof args.intent === "string" && args.intent.trim() ? args.intent.trim() : "";
    if (intent && reasoningParts.length === 0) reasoningParts.push(intent);

    const safetyResult = inspectSafetyDecision(
      args.safety_decision,
      id,
      calls.length,
      usedSafetyIds,
    );
    if (safetyResult.kind === "block") {
      safetyBlockedCategory = safetyResult.category;
      break;
    }
    const safetyCheckId = safetyResult.kind === "confirm" ? safetyResult.check.id : undefined;
    if (safetyResult.kind === "confirm") safetyChecks.push(safetyResult.check);

    if (rejectedProposal !== undefined) {
      calls.push({ ...(id === undefined ? {} : { id }), name, positions: [] });
      continue;
    }
    const mapped = geminiActionToCua(name, args, width, height);
    if ("rejected" in mapped) {
      rejectedProposal = { reason: mapped.rejected };
      calls.push({
        ...(id === undefined ? {} : { id }),
        name,
        positions: [actions.length],
        rejected: mapped.rejected,
        ...(safetyCheckId === undefined ? {} : { safetyCheckId }),
      });
      continue;
    }
    const start = actions.length;
    actions.push(...mapped.actions);
    const positions = mapped.actions.map((_, offset) => start + offset);
    calls.push({
      ...(id === undefined ? {} : { id }),
      name,
      positions,
      ...(safetyCheckId === undefined ? {} : { safetyCheckId }),
    });
  }

  const blockReason = isRecord(root.promptFeedback) ? root.promptFeedback.blockReason : undefined;
  const promptBlocked = blockReason !== undefined;
  const refusedByFinish = finishReason !== undefined && DECLINED_REASONS.has(finishReason);
  const emptyStop = finishReason === "STOP" && calls.length === 0 && messageParts.length === 0;
  const interruption: CuaTurn["interruption"] = promptBlocked
    ? "refused"
    : safetyBlockedCategory !== undefined
      ? "refused"
      : candidate === undefined || finishReason === undefined
        ? "unexpected_status"
        : refusedByFinish
          ? "refused"
          : CUT_OFF_REASONS.has(finishReason)
            ? "output_limit"
            : content === undefined || finishReason !== "STOP"
              ? "unexpected_status"
              : emptyStop
                ? "incomplete"
                : undefined;
  const refusalCategory =
    promptBlocked && typeof blockReason === "string"
      ? blockReason
      : safetyBlockedCategory !== undefined
        ? safetyBlockedCategory
        : refusedByFinish
          ? finishReason
          : undefined;

  const { usage, unpricedReason } = usageOf(root, parts);
  const responseId = typeof root.responseId === "string" ? root.responseId : undefined;
  const effectiveActions = interruption === undefined ? actions : [];
  const effectiveCalls = interruption === undefined ? calls : [];
  const effectiveSafetyChecks = interruption === undefined ? safetyChecks : [];
  const turn: CuaTurn = {
    actions: effectiveActions,
    pendingSafetyChecks: effectiveSafetyChecks,
    done:
      interruption === undefined && effectiveCalls.length === 0 && rejectedProposal === undefined,
    ...(interruption === undefined && rejectedProposal !== undefined ? { rejectedProposal } : {}),
    ...(interruption === undefined ? {} : { interruption }),
    ...(refusalCategory === undefined ? {} : { refusalCategory }),
    ...(responseId === undefined ? {} : { responseId }),
    ...(reasoningParts.length > 0 ? { reasoning: reasoningParts.join("\n") } : {}),
    ...(messageParts.length > 0 ? { message: messageParts.join("\n") } : {}),
    ...(usage === undefined ? {} : { usage }),
  };

  return {
    turn,
    modelContent: interruption === undefined ? content : undefined,
    calls: effectiveCalls,
    finishReason,
    ...(unpricedReason === undefined ? {} : { unpricedReason }),
  };
}

/** Strip opaque `thoughtSignature` strings before writing a wire capture to disk. */
export function forGeminiCapture(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map(forGeminiCapture);
  if (!isRecord(raw)) return raw;
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [
      key,
      key === "thoughtSignature" && typeof value === "string"
        ? "<signature removed>"
        : forGeminiCapture(value),
    ]),
  );
}

/** Encode a frame (PNG or JPEG) to a Gemini `inlineData` image part (always JPEG for low wire size). */
export async function geminiImagePart(
  screenshot: Buffer | undefined,
): Promise<Record<string, unknown>> {
  if (screenshot === undefined) {
    throw new Error(
      "google-gemini-cu requires observation.screenshot (it is a vision provider; pair a state-only executor with a non-vision provider)",
    );
  }
  const jpeg = isJpegBuffer(screenshot) ? screenshot : await screenJpeg(screenshot);
  return { inlineData: { mimeType: "image/jpeg", data: jpeg.toString("base64") } };
}

/** Strip `maxItems` from JSON Schema because Gemini's constrained decoder rejects nested array limits. */
function withoutArrayLimits(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutArrayLimits);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "maxItems")
      .map(([key, child]) => [key, withoutArrayLimits(child)]),
  );
}

export interface GeminiRequestSettings {
  readonly model: string;
  readonly effort: GeminiEffort;
  readonly maxOutputTokens: number;
}

/** Build a Gemini user content turn carrying `parts`. */
export function geminiUserContent(parts: readonly unknown[]): Record<string, unknown> {
  return { [SPEAKER_KEY]: "user", parts: [...parts] };
}

/** Build a Gemini `generateContent` request body for either an interactive turn or closing account. */
export function buildGeminiRequestBody(
  settings: GeminiRequestSettings,
  instructions: string,
  contents: readonly unknown[],
  closing?: { readonly schema?: Record<string, unknown> },
): Record<string, unknown> {
  const maxOutputTokens =
    closing === undefined
      ? settings.maxOutputTokens
      : Math.min(settings.maxOutputTokens, CLOSING_OUTPUT_LIMIT);
  const generationConfig: Record<string, unknown> = {
    maxOutputTokens,
    thinkingConfig: { thinkingLevel: settings.effort.toUpperCase(), includeThoughts: true },
    ...(closing?.schema === undefined
      ? {}
      : {
          responseMimeType: "application/json",
          responseJsonSchema: withoutArrayLimits(closing.schema),
        }),
  };
  return {
    systemInstruction: { parts: [{ text: instructions }] },
    contents: [...contents],
    // Keep the computerUse tool declaration in place across closing turns so multi-turn
    // functionCall/functionResponse history remains valid, while disabling calls with mode `NONE`.
    tools: [
      {
        computerUse: {
          environment: "ENVIRONMENT_BROWSER",
          excludedPredefinedFunctions: [...GEMINI_EXCLUDED_FUNCTIONS],
        },
      },
    ],
    ...(closing === undefined ? {} : { toolConfig: { functionCallingConfig: { mode: "NONE" } } }),
    generationConfig,
  };
}

export function geminiEffortOf(
  effort: ReasoningEffort | undefined,
  model: string = DEFAULT_GEMINI_CU_MODEL,
): GeminiEffort {
  if (effort === undefined) return DEFAULT_GEMINI_CU_EFFORT;
  const allowed: readonly GeminiEffort[] = Object.hasOwn(GEMINI_MODEL_EFFORTS, model)
    ? GEMINI_MODEL_EFFORTS[model as keyof typeof GEMINI_MODEL_EFFORTS]
    : GEMINI_EFFORTS;
  if ((allowed as readonly string[]).includes(effort)) return effort as GeminiEffort;
  throw new RangeError(
    `reasoningEffort "${effort}" has no Google Gemini equivalent for ${model}; use one of ${allowed.join(", ")}.`,
  );
}
