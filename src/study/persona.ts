import { EMAIL_ADDRESS } from "../comms/extract.js";
import { redactEncodedText } from "../evidence/encoded-text.js";
import { digestText, redactText } from "../evidence/redaction.js";
import type { ActorPersonaRef } from "../actors/contract.js";
import { isRecord } from "../run/type-guards.js";

type PersonaLevel = "low" | "medium" | "high";
type DomainFamiliarity = "everyday";
export const PERSONA_BACKGROUND_MAX_BYTES = 32 * 1024;
const PERSONA_COMPILER_VERSION = 4;
const MAX_WRITING_SAMPLES = 8;
const WRITING_SAMPLE_MAX_CHARS = 280;
const KNOWLEDGE_BOUNDARY_MAX_CHARS = 280;

export class PersonaConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersonaConfigError";
  }
}

export interface ResolvedPersona {
  id: string;
  name: string;
  summary?: string;
  background?: string;
  /** Digest of the source file, when resolved from disk. */
  sourceDigest?: string;
  traits: {
    patience?: PersonaLevel;
    skill?: PersonaLevel;
    accessibilityNeeds?: string;
    domainFamiliarity?: DomainFamiliarity;
  };
  knowledgeBoundary?: string;
  constraints: string[];
  /** Messages the person typed before, about other things; absent when the file sets none. */
  writingSamples?: string[];
}

export interface PersonaDirectives {
  frictionTolerance: string;
  skillBias: string;
  accessibilityBehavior?: string;
  domainFamiliarity?: string;
  knowledgeBoundary?: string;
  constraints: string[];
  /** Directives included in the prompt, not proof of behavioral adherence. */
  traitsApplied: string[];
}

const LEVELS: PersonaLevel[] = ["low", "medium", "high"];
const DOMAIN_FAMILIARITY_LEVELS: readonly DomainFamiliarity[] = ["everyday"];
/** The fields a persona file can set; any other warns and is not sent. The study file reference lists each. */
export const PERSONA_FIELDS = new Set([
  "schema",
  "id",
  "name",
  "summary",
  "background",
  "traits",
  "knowledge_boundary",
  "constraints",
  "writing_samples",
]);
/** The traits under `traits:` that become directives; any other warns and is not sent. */
export const TRAIT_FIELDS = new Set([
  "patience",
  "technical_confidence",
  "accessibility_needs",
  "domain_familiarity",
]);

function cleanText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
    .replace(/HUMANISH_ACTOR_(?:VERDICT|NONCE)/gi, "HUMANISH_ACTOR_[neutralized]")
    .trim();
}

/** Legacy short fields keep their bounds, but every discarded value is diagnosed. */
export function parseResolvedPersona(
  raw: unknown,
  fallback: { id: string; name: string },
  warnings: string[] = [],
): ResolvedPersona {
  const record = isRecord(raw) ? raw : {};
  const traits = isRecord(record.traits) ? record.traits : {};
  if (!isRecord(raw)) warnings.push("Persona must be a mapping; using the legacy defaults.");
  for (const field of Object.keys(record)) {
    if (!PERSONA_FIELDS.has(field))
      warnings.push(
        `Unsupported persona field ${redactText(JSON.stringify(field))}; it is not sent to the participant. Use background for relevant context.`,
      );
  }
  for (const field of Object.keys(traits)) {
    if (!TRAIT_FIELDS.has(field))
      warnings.push(
        `Unsupported persona trait ${redactText(JSON.stringify(field))}; it is not sent to the participant.`,
      );
  }
  const short = (
    value: unknown,
    max: number,
    field: string,
    advice = "move detailed context to background",
  ): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
      warnings.push(`${field} must be text; ignored.`);
      return undefined;
    }
    const cleaned = cleanText(value).replace(/\s+/g, " ");
    if (!cleaned) return undefined;
    // Counted and cut by code point, so an emoji or another character outside the Basic
    // Multilingual Plane is never split into half a surrogate pair.
    const points = [...cleaned];
    if (points.length <= max) return cleaned;
    warnings.push(`${field} exceeds ${max} characters and was shortened; ${advice}.`);
    return `${points.slice(0, max - 1).join("")}…`;
  };
  let background: string | undefined;
  if (record.background !== undefined) {
    if (typeof record.background !== "string")
      throw new PersonaConfigError("Persona background must be text.");
    background = cleanText(record.background);
    if (!background) throw new PersonaConfigError("Persona background must not be empty.");
    if (
      Buffer.byteLength(record.background, "utf8") > PERSONA_BACKGROUND_MAX_BYTES ||
      Buffer.byteLength(background, "utf8") > PERSONA_BACKGROUND_MAX_BYTES
    ) {
      throw new PersonaConfigError(
        `Persona background exceeds ${PERSONA_BACKGROUND_MAX_BYTES} UTF-8 bytes; shorten it explicitly. No background was truncated.`,
      );
    }
  }
  const level = (field: string): PersonaLevel | undefined => {
    const value = traits[field];
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : undefined;
    if (LEVELS.includes(normalized as PersonaLevel)) return normalized as PersonaLevel;
    if (value !== undefined)
      warnings.push(
        `traits.${field} must be low, medium or high; ${background ? "ignored" : "using medium"}.`,
      );
    return background ? undefined : "medium";
  };
  if (record.traits !== undefined && !isRecord(record.traits))
    warnings.push("Persona traits must be a mapping; invalid traits ignored.");
  if (
    background &&
    Object.keys(traits).some((field) => field === "patience" || field === "technical_confidence")
  ) {
    warnings.push(
      "Background and explicit trait directives are both sent to the participant. Review the brief for conflicting instructions; prose conflicts are not automatically detected.",
    );
  }
  let accessibilityNeeds = short(traits.accessibility_needs, 80, "traits.accessibility_needs");
  if (
    accessibilityNeeds &&
    /^(none[ _-]declared|none|not[ _-]applicable)$/i.test(accessibilityNeeds)
  )
    accessibilityNeeds = undefined;
  if (record.constraints !== undefined && !Array.isArray(record.constraints))
    warnings.push("Persona constraints must be a list; ignored.");
  const allConstraints = Array.isArray(record.constraints) ? record.constraints : [];
  if (allConstraints.length > 8)
    warnings.push(
      "Only the first eight persona constraints are used; move detailed context to background.",
    );
  const constraints = allConstraints
    .slice(0, 8)
    .map((value) => short(value, 160, "constraint"))
    .filter((value): value is string => value !== undefined);
  const writingSamples = parseWritingSamples(record.writing_samples, warnings, (value, field) =>
    short(
      value,
      WRITING_SAMPLE_MAX_CHARS,
      field,
      "a sample is one short message, so pick a shorter one",
    ),
  );
  const domainFamiliarity = parseDomainFamiliarity(traits.domain_familiarity, warnings);
  const knowledgeBoundary = parseKnowledgeBoundary(record.knowledge_boundary, warnings);
  const patience = level("patience"),
    skill = level("technical_confidence");
  const summary = short(record.summary, 280, "summary");
  return {
    id: short(record.id, 120, "id") ?? fallback.id,
    name: short(record.name, 120, "name") ?? fallback.name,
    ...(summary === undefined ? {} : { summary }),
    ...(background === undefined ? {} : { background }),
    traits: {
      ...(patience === undefined ? {} : { patience }),
      ...(skill === undefined ? {} : { skill }),
      ...(accessibilityNeeds === undefined ? {} : { accessibilityNeeds }),
      ...(domainFamiliarity === undefined ? {} : { domainFamiliarity }),
    },
    ...(knowledgeBoundary === undefined ? {} : { knowledgeBoundary }),
    constraints,
    ...(writingSamples.length ? { writingSamples } : {}),
  };
}

function parseDomainFamiliarity(value: unknown, warnings: string[]): DomainFamiliarity | undefined {
  if (value === undefined) return undefined;
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : undefined;
  if (
    normalized !== undefined &&
    DOMAIN_FAMILIARITY_LEVELS.includes(normalized as DomainFamiliarity)
  ) {
    return normalized as DomainFamiliarity;
  }
  warnings.push("traits.domain_familiarity must be everyday; ignored.");
  return undefined;
}

function parseKnowledgeBoundary(value: unknown, warnings: string[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    warnings.push("knowledge_boundary must be text; ignored.");
    return undefined;
  }
  const cleaned = cleanText(value);
  if (!cleaned) return undefined;
  // Redact before folding newlines (so wrapped multiline base64 is detected) and again after
  // folding whitespace (before truncating, so truncation never strips secret delimiters).
  const redactedRaw = redactEncodedText(cleaned);
  const folded = redactedRaw.replace(/\s+/g, " ");
  const safe = redactEncodedText(folded);
  if (redactedRaw !== cleaned || safe !== folded) {
    warnings.push(
      "knowledge_boundary held text the run's evidence redacts (a key, token, credential URL or local path); it was redacted before sending.",
    );
  }
  const points = [...safe];
  if (points.length <= KNOWLEDGE_BOUNDARY_MAX_CHARS) return safe;
  warnings.push(
    `knowledge_boundary exceeds ${KNOWLEDGE_BOUNDARY_MAX_CHARS} characters and was shortened; move detailed context to background.`,
  );
  return `${points.slice(0, KNOWLEDGE_BOUNDARY_MAX_CHARS - 1).join("")}…`;
}

function parseWritingSamples(
  value: unknown,
  warnings: string[],
  short: (value: unknown, field: string) => string | undefined,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push("Persona writing_samples must be a list of short messages; ignored.");
    return [];
  }
  if (value.length > MAX_WRITING_SAMPLES)
    warnings.push(
      `writing_samples has ${value.length} entries; only the first ${MAX_WRITING_SAMPLES} are sent to the participant.`,
    );
  return value.slice(0, MAX_WRITING_SAMPLES).flatMap((entry, index) => {
    const field = `writing_samples[${index + 1}]`;
    const sample = short(entry, field);
    if (sample === undefined) return [];
    const holds = identifiersIn(sample);
    if (holds.length)
      warnings.push(
        `${field} looks like it holds ${holds.join("; ")}. The participant reads the sample as written, so replace it with a made-up value.`,
      );
    return [sample];
  });
}

// Seven digits, each apart from the next by at most one space, dot, dash or slash. It cannot tell
// a phone number from an order or card number, and a date with a four-digit year matches too.
const LONG_NUMBER = /\d(?:[ ./-]?\d){6}/;

/** What a sample copied from a real user may still hold. Only the last is redacted from the run's evidence. */
function identifiersIn(sample: string): string[] {
  return [
    ...(EMAIL_ADDRESS.test(sample) ? ["an email address"] : []),
    ...(LONG_NUMBER.test(sample) ? ["a long number, such as a phone, order or card number"] : []),
    ...(redactEncodedText(sample) !== sample
      ? ["text the run's evidence redacts (a key, a token or a file path)"]
      : []),
  ];
}

const FRICTION_TOLERANCE: Record<PersonaLevel, string> = {
  low: "You are impatient: if you hit repeated friction or stop making progress toward your goal, you are likely to stop. Describe what you actually encountered.",
  medium:
    "You have moderate patience: you will work through some friction, but may stop if further effort no longer seems worthwhile.",
  high: "You are determined: you are willing to spend effort on recovery when the goal matters to you, but may stop at an unrecoverable dead-end.",
};
const SKILL_BIAS: Record<PersonaLevel, string> = {
  low: "You are not technically confident and generally rely on familiar, visible controls. Describe confusion only when you actually encounter it.",
  medium:
    "You have moderate technical confidence and generally use straightforward paths through the product.",
  high: "You are technically confident and comfortable with keyboard shortcuts and advanced options on the surfaces this product gives you.",
};
// Opt-in everyday-user familiarity directive: steers participants away from encyclopedic recall
// and toward plausible first-try guesses, hints, and exploration without naming any product domain.
const DOMAIN_FAMILIARITY_DIRECTIVE: Record<DomainFamiliarity, string> = {
  everyday:
    "You are acting as an ordinary everyday person trying this site for the first time, not an AI trying to get 100% right. You know household mainstream culture, everyday words, and common patterns. You do not know obscure trivia, niche references, specialist terms, or hidden shortcuts. Never jump straight to an expert answer from tiny ambiguous clues or encyclopedic memory. Wait until something is genuinely unmistakable to an ordinary person. When something looks vaguely familiar, take a plausible imperfect first try like a real person would; if you are wrong or unsure, explore more, open help or hints, or move on.",
};

/** Built-in everyday-user persona used by quick-run when no local file overrides `everyday-user`. */
export const BUILT_IN_EVERYDAY_USER_PERSONA: ResolvedPersona = {
  id: "everyday-user",
  name: "Everyday User",
  summary:
    "An ordinary first-time visitor who knows household references and common patterns, not obscure trivia or specialist shortcuts.",
  background:
    "Jordan uses everyday web apps on a laptop and is visiting this site for the first time with no specialist training in the subject. They follow what is visible on screen, take plausible first tries when something looks familiar, and use help or hints when unsure.",
  traits: { domainFamiliarity: "everyday" },
  constraints: ["Do not use real personal data.", "Do not use production accounts."],
};
function accessibilityBehavior(needs: string): string {
  if (/keyboard[ _-]first/i.test(needs))
    return "You prefer keyboard navigation, but can use a pointer when needed. Describe any difficulty you encounter switching between them.";
  if (/keyboard[ _-]only/i.test(needs))
    return "You can only use the keyboard. If an essential control has no discoverable keyboard path, describe where you could not proceed.";
  if (/terminal|output/i.test(needs))
    return "You rely on clear terminal output. Describe any difficulty understanding the output you actually encounter.";
  return `Your accessibility requirement is: ${needs}. Use the available interface within this requirement and describe any difficulty you encounter.`;
}
export function personaToDirectives(persona: ResolvedPersona): PersonaDirectives {
  const { patience, skill, accessibilityNeeds, domainFamiliarity } = persona.traits;
  const traitsApplied = [
    ...(patience ? [`patience:${patience}`] : []),
    ...(skill ? [`skill:${skill}`] : []),
  ];
  // A live participant's trace records traitsApplied as it is, and the need is free text.
  if (accessibilityNeeds)
    traitsApplied.push(`accessibility:${redactEncodedText(accessibilityNeeds)}`);
  if (domainFamiliarity) traitsApplied.push(`domain_familiarity:${domainFamiliarity}`);
  if (persona.knowledgeBoundary) traitsApplied.push("knowledge_boundary:1");
  if (persona.constraints.length) traitsApplied.push(`constraints:${persona.constraints.length}`);
  if (persona.writingSamples?.length)
    traitsApplied.push(`writing_samples:${persona.writingSamples.length}`);
  return {
    frictionTolerance: patience ? FRICTION_TOLERANCE[patience] : "",
    skillBias: skill ? SKILL_BIAS[skill] : "",
    ...(accessibilityNeeds
      ? { accessibilityBehavior: accessibilityBehavior(accessibilityNeeds) }
      : {}),
    ...(domainFamiliarity
      ? { domainFamiliarity: DOMAIN_FAMILIARITY_DIRECTIVE[domainFamiliarity] }
      : {}),
    ...(persona.knowledgeBoundary
      ? { knowledgeBoundary: `Knowledge boundary: ${persona.knowledgeBoundary}` }
      : {}),
    constraints: persona.constraints,
    traitsApplied,
  };
}
/**
 * Each sample as a JSON string, so a quote inside it cannot end it early. The sentence says "this
 * person" because a persona's name is often a role label, which reads wrongly as a writer.
 */
function writingSamplesSentence(persona: ResolvedPersona): string | undefined {
  if (!persona.writingSamples?.length) return undefined;
  const quoted = persona.writingSamples.map(
    (sample, index) => `(${index + 1}) ${JSON.stringify(sample)}`,
  );
  return `These are messages this person typed earlier, about other things; the details in them do not apply now. They show how this person writes: ${quoted.join(" ")}`;
}
export function renderPersonaPromptSection(persona: ResolvedPersona): string {
  const directives = personaToDirectives(persona);
  return [
    `Persona: ${persona.name}.`,
    persona.summary,
    persona.background ? `Background:\n${persona.background}` : undefined,
    writingSamplesSentence(persona),
    directives.frictionTolerance,
    directives.skillBias,
    directives.accessibilityBehavior,
    directives.domainFamiliarity,
    directives.knowledgeBoundary,
    persona.constraints.length
      ? `Honor these constraints: ${persona.constraints.join("; ")}.`
      : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Only the authored persona section; excludes task criteria, runtime grants and inbox URLs. With
 * `scrub`, the run's known values come out first, then keys as written or encoded. Without it, only
 * keys as written come out. A route that learns its known values later passes this brief to
 * scrubPersonaBrief, and an encoded key replaced here would cut a known value that holds one, so
 * that scrub could no longer find the value whole.
 */
export function personaBrief(
  persona: ResolvedPersona,
  scrub?: (text: string) => string,
): NonNullable<ActorPersonaRef["brief"]> {
  const original = renderPersonaPromptSection(persona),
    text = scrub === undefined ? redactText(original) : redactEncodedText(scrub(original));
  return {
    compilerVersion: PERSONA_COMPILER_VERSION,
    text,
    digest: digestText(original),
    redacted: text !== original,
    ...(persona.sourceDigest ? { sourceDigest: persona.sourceDigest } : {}),
  };
}

export function scrubPersonaBrief(
  persona: ActorPersonaRef,
  scrub: (text: string) => string,
): ActorPersonaRef {
  if (!persona.brief) return persona;
  const text = redactEncodedText(scrub(persona.brief.text));
  return {
    ...persona,
    brief: {
      ...persona.brief,
      text,
      redacted: persona.brief.redacted || text !== persona.brief.text,
    },
  };
}
