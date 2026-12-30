import type { StudyTask } from "../tasks.js";
import { DEVICE_PRESET_NAMES, isDevicePresetName } from "../device-presets.js";
import type {
  DwellWindow,
  StopConditionPrimitive,
  StopWhen,
  StopWhenRule,
} from "../../actors/stop-conditions.js";
import { isReasoningEffort, reasoningEffortNames } from "../../actors/reasoning-effort.js";
import { isMaxOutputTokens } from "../../actors/output-token-limit.js";
import { waitFieldsReason } from "../../actors/computer-use/wait.js";
import {
  PARTICIPANT_VENDOR_NAMES,
  isParticipantVendor,
} from "../../actors/computer-use/providers.js";
import { isHttpUrl } from "./subject.js";
import { entryCredentialReason, urlCredentialReason } from "./url-credentials.js";
import {
  registeredComputerUseActors,
  registeredScriptedBrowserActors,
  registeredTerminalActors,
} from "../routing.js";
import { invalid, str } from "./values.js";
import type { StudyActor, StudyParticipantEntry, StudyParseFailure } from "../types.js";
import { isRecord } from "../../run/type-guards.js";
import { scanEncodedText } from "../../evidence/encoded-text.js";
import { isStartAfterMs, startAfterMessage, windowReason } from "../arrivals.js";
import { parseParticipantFiles } from "../desktop-files.js";
import { parseClock } from "./clock.js";

// A participant id interpolates into its evidence paths (screenshots/<id>/, actors/<id>.json), so
// it must be a public-safe path token, same shape as a study id.
export const PARTICIPANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export const PARTICIPANT_ID_MAX_CHARS = 40;

const METADATA_MAX_CHARS = 80;

// Actor ids humanish no longer registers. Rejecting them at parse keeps a study that names one
// from running on a route that ignores actor.type, such as a this-repo dry run.
const REMOVED_ACTOR_TYPES: ReadonlySet<string> = new Set(["pi-agent-core", "claude-agent-sdk"]);

// Only actors of a run kind a route dispatches. codex-app-server is registered but declares only
// the "code" run kind, which no study route runs, so naming it would lead to the same dead end.
function routableActorTypes(): string[] {
  return [
    ...registeredComputerUseActors(),
    ...registeredScriptedBrowserActors(),
    ...registeredTerminalActors(),
  ];
}

/** An actor's `type`, which a study route must run. `path` names the actor in messages. */
export function parseActorType(
  entry: Record<string, unknown>,
  path: string,
): { ok: true; value: string } | StudyParseFailure {
  const type = str(entry.type);
  if (!type) {
    return invalid(`${path}.type is required.`);
  }
  if (REMOVED_ACTOR_TYPES.has(type)) {
    return invalid(
      `${path}.type "${type}" is no longer a humanish actor. Use an actor a study route runs (one of: ${routableActorTypes().join(", ")}). To drive a study with a signed-in Claude Code, use type: local-agent with localAgent: claude.`,
    );
  }
  return { ok: true, value: type };
}

/**
 * A persona id. It names the persona file `humanish/personas/<id>.yaml`, and the run records it, so
 * text verify would flag, as written or encoded, is refused here: redacting it would name a
 * different file.
 */
function parsePersonaId(
  raw: unknown,
  path: string,
): { ok: true; value: string | undefined } | StudyParseFailure {
  if (raw !== undefined && typeof raw !== "string") {
    const scalar = typeof raw === "number" || typeof raw === "boolean" ? String(raw) : undefined;
    const read =
      scalar !== undefined
        ? `${typeof raw} ${scalar}`
        : raw === null
          ? "an empty value"
          : Array.isArray(raw)
            ? "a list"
            : "a mapping";
    const example = scalar ?? "weekend-planner";
    return invalid(
      `\`${path}\` must be a persona id written as text, and YAML read it as ${read}. Put the id in quotes, such as persona: "${example}", or remove the line.`,
    );
  }
  const persona = str(raw);
  if (persona !== undefined && scanEncodedText(persona).sensitive) {
    return invalid(
      `\`${path}\` looks like a secret or a local path, and the run records it. A persona id names the persona file humanish/personas/<id>.yaml: use a plain file name such as skeptical-shopper, and put the persona's details in that file.`,
    );
  }
  return { ok: true, value: persona };
}

/**
 * Why an actor's `model` is refused, or undefined. The provider is asked for the model and its trace
 * records the name, so redacting it would ask for another model. Text verify would flag, as written
 * or encoded, is refused instead. runStudy asks this of a config built without parseStudy too.
 */
export function actorModelReason(raw: unknown, path: string): string | undefined {
  const model = str(raw);
  if (model === undefined || !scanEncodedText(model).sensitive) return undefined;
  return `\`${path}.model\` looks like a secret or a local path, and the run records it. Set the model id your provider lists, or leave \`${path}.model\` out to use the default.`;
}

/** An actor's keys other than `type`. */
type ActorFields = Omit<StudyActor, "type">;

/**
 * Every actor key other than `type`. The parser reads them after the participant entries, so a file
 * with errors in both reports the entry first.
 */
export function parseActorFields(
  entry: Record<string, unknown>,
  path: string,
): { ok: true; value: ActorFields } | StudyParseFailure {
  const actor: ActorFields = {};
  const persona = parsePersonaId(entry.persona, `${path}.persona`);
  if (!persona.ok) return persona;
  if (persona.value !== undefined) actor.persona = persona.value;
  const mission = str(entry.mission);
  if (mission) actor.mission = mission;
  const typing = parseTyping(entry.typing);
  if (!typing.ok) return typing;
  if (typing.value !== undefined) actor.typing = typing.value;
  const modelReason = actorModelReason(entry.model, path);
  if (modelReason) return invalid(modelReason);
  const model = str(entry.model);
  if (model) actor.model = model;
  if (entry.provider !== undefined) {
    if (!isParticipantVendor(entry.provider))
      return invalid(
        `${path}.provider must be one of: ${PARTICIPANT_VENDOR_NAMES.join(", ")} (the vendor of a model humanish does not list yet).`,
      );
    actor.provider = entry.provider;
  }
  if (entry.maxOutputTokens !== undefined) {
    if (!isMaxOutputTokens(entry.maxOutputTokens))
      return invalid(`${path}.maxOutputTokens must be a positive safe integer.`);
    actor.maxOutputTokens = entry.maxOutputTokens;
  }
  const waitReason = waitFieldsReason(entry, `${path}.`);
  if (waitReason) return invalid(waitReason);
  if (typeof entry.maxWaitMs === "number") actor.maxWaitMs = entry.maxWaitMs;
  if (typeof entry.idleWaitMs === "number") actor.idleWaitMs = entry.idleWaitMs;
  const clock = parseClock(entry.clock, `${path}.clock`);
  if (!clock.ok) return clock;
  if (clock.value !== undefined) actor.clock = clock.value;
  const localAgent = str(entry.localAgent);
  if (entry.localAgent !== undefined) {
    if (localAgent !== "codex" && localAgent !== "claude") {
      return invalid(
        `${path}.localAgent must be "codex" or "claude" (the locally signed-in CLI that drives the study).`,
      );
    }
    actor.localAgent = localAgent;
  }
  if (entry.reasoningEffort !== undefined) {
    if (!isReasoningEffort(entry.reasoningEffort)) {
      return invalid(
        `${path}.reasoningEffort must be one of: ${reasoningEffortNames()}. Support is model-dependent: a level a listed participant model does not accept is refused here, and any other model refuses it on its first turn; humanish never downgrades a level.`,
      );
    }
    actor.reasoningEffort = entry.reasoningEffort;
  }
  if (entry.serviceTier !== undefined) {
    if (entry.serviceTier !== "fast" && entry.serviceTier !== "ultrafast")
      return invalid(
        `${path}.serviceTier must be "fast" or "ultrafast" (OpenAI Fast or Ultrafast mode, OpenAI models only), or left out for the standard tier.`,
      );
    actor.serviceTier = entry.serviceTier;
  }
  const stopWhenResult = parseStopWhen(entry.stopWhen, `${path}.stopWhen`);
  if (!stopWhenResult.ok) return stopWhenResult;
  if (stopWhenResult.value !== undefined) actor.stopWhen = stopWhenResult.value;
  const dwellResult = parseDwell(entry.dwell, `${path}.dwell`);
  if (!dwellResult.ok) return dwellResult;
  if (dwellResult.value !== undefined) actor.dwell = dwellResult.value;
  const tasksResult = parseTasks(entry.tasks, `${path}.tasks`);
  if (!tasksResult.ok) return tasksResult;
  if (tasksResult.value !== undefined) actor.tasks = tasksResult.value;
  return { ok: true, value: actor };
}

/** How a participant list's messages name the list and each entry in it. */
export interface ParticipantPaths {
  readonly list: string;
  readonly entry: (index: number) => string;
}

/**
 * Parse a participant list into a fan-out roster (computer-use E2B route): `participants` in a
 * study, `actors[0].lanes` in the v2 file migrate reads, each named in messages by `paths`.
 * Structural only: each entry is `{ id?, actorType?, surface?, caseGroup?, persona?, device?,
 * instruction?, target?, entry?, host?, startAfterMs?, endAfterMs?, windDownMs?, idleWaitMs?, maxSessionMs?, clock?, reasoningEffort?, stopWhen?, dwell?, files? }`.
 * Participant ids (when declared) must be public-safe path tokens and unique; grouping metadata
 * must be public-safe tokens; a device must be a known preset name. The
 * route-scoped cross-validation (device XOR raw resolution, targets, the participant bound) runs in parseStudy
 * where the route is known.
 */
export function parseParticipantEntries(
  raw: unknown,
  paths: ParticipantPaths,
): { ok: true; value: StudyParticipantEntry[] | undefined } | StudyParseFailure {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return invalid(
      `${paths.list} must be a non-empty array of participant objects ({ id?, actorType?, surface?, caseGroup?, persona?, device?, instruction?, target?, entry?, host?, startAfterMs?, endAfterMs?, windDownMs?, idleWaitMs?, maxSessionMs?, clock?, reasoningEffort?, stopWhen?, dwell?, files? }) when set.`,
    );
  }
  const entries: StudyParticipantEntry[] = [];
  const seenIds = new Set<string>();
  for (const [entryIndex, entry] of raw.entries()) {
    if (!isRecord(entry)) {
      return invalid(
        `${paths.entry(entryIndex)} must be an object ({ id?, actorType?, surface?, caseGroup?, persona?, device?, instruction?, target?, entry?, host?, startAfterMs?, endAfterMs?, windDownMs?, idleWaitMs?, maxSessionMs?, clock?, reasoningEffort?, stopWhen?, dwell?, files? }).`,
      );
    }
    const parsedEntry: StudyParticipantEntry = {};
    const id = str(entry.id);
    if (id !== undefined) {
      if (!PARTICIPANT_ID_PATTERN.test(id) || id.length > PARTICIPANT_ID_MAX_CHARS) {
        return invalid(
          `${paths.entry(entryIndex)}.id must be a public-safe token matching ${PARTICIPANT_ID_PATTERN} and at most ${PARTICIPANT_ID_MAX_CHARS} chars (it names the participant's evidence paths); got "${id}".`,
        );
      }
      if (seenIds.has(id)) {
        return invalid(`${paths.list} ids must be unique (duplicate "${id}").`);
      }
      seenIds.add(id);
      parsedEntry.id = id;
    }
    const device = str(entry.device);
    if (device !== undefined) {
      if (!isDevicePresetName(device)) {
        return invalid(
          `${paths.entry(entryIndex)}.device must be one of: ${DEVICE_PRESET_NAMES.join(", ")}.`,
        );
      }
      parsedEntry.device = device;
    }
    const persona = parsePersonaId(entry.persona, `${paths.entry(entryIndex)}.persona`);
    if (!persona.ok) return persona;
    if (persona.value !== undefined) parsedEntry.persona = persona.value;
    const actorType = parseEntryMetadata(entry.actorType, `${paths.entry(entryIndex)}.actorType`);
    if (!actorType.ok) return actorType;
    if (actorType.value !== undefined) parsedEntry.actorType = actorType.value;
    const surface = parseEntryMetadata(entry.surface, `${paths.entry(entryIndex)}.surface`);
    if (!surface.ok) return surface;
    if (surface.value !== undefined) parsedEntry.surface = surface.value;
    const caseGroup = parseEntryMetadata(entry.caseGroup, `${paths.entry(entryIndex)}.caseGroup`);
    if (!caseGroup.ok) return caseGroup;
    if (caseGroup.value !== undefined) parsedEntry.caseGroup = caseGroup.value;
    const instruction = str(entry.instruction);
    if (instruction !== undefined) parsedEntry.instruction = instruction;
    const stopWhenResult = parseStopWhen(entry.stopWhen, `${paths.entry(entryIndex)}.stopWhen`);
    if (!stopWhenResult.ok) return stopWhenResult;
    if (stopWhenResult.value !== undefined) parsedEntry.stopWhen = stopWhenResult.value;
    const dwellResult = parseDwell(entry.dwell, `${paths.entry(entryIndex)}.dwell`);
    if (!dwellResult.ok) return dwellResult;
    if (dwellResult.value !== undefined) parsedEntry.dwell = dwellResult.value;
    if (entry.reasoningEffort !== undefined) {
      if (!isReasoningEffort(entry.reasoningEffort)) {
        return invalid(
          `${paths.entry(entryIndex)}.reasoningEffort must be one of: ${reasoningEffortNames()}. Support is model-dependent: a level a listed participant model does not accept is refused here, and any other model refuses it on its first turn; humanish never downgrades a level.`,
        );
      }
      parsedEntry.reasoningEffort = entry.reasoningEffort;
    }
    const target = str(entry.target);
    if (target !== undefined) {
      if (!isHttpUrl(target)) {
        return invalid(`${paths.entry(entryIndex)}.target must be an absolute http(s) URL.`);
      }
      const credential = urlCredentialReason(`${paths.entry(entryIndex)}.target`, target);
      if (credential) return invalid(credential);
      parsedEntry.target = target;
    }
    const files = parseParticipantFiles(entry.files, `${paths.entry(entryIndex)}.files`);
    if (!files.ok) return files;
    if (files.value !== undefined) parsedEntry.files = files.value;
    // `entry` is shape-captured here; the same-origin-with-serve.url check needs serve context, so
    // it runs in sharedWorldValidationReason (where the route + serve.url are known).
    const entryPath = str(entry.entry);
    if (entryPath !== undefined) {
      const credential = entryCredentialReason(`${paths.entry(entryIndex)}.entry`, entryPath);
      if (credential) return invalid(credential);
      parsedEntry.entry = entryPath;
    }
    // `host` marks the designated host on the external-public shared-world route; the
    // exactly-one-host check runs in externalPublicSharedWorldValidationReason (route context).
    if (entry.host !== undefined) {
      if (typeof entry.host !== "boolean") {
        return invalid(
          `${paths.entry(entryIndex)}.host must be a boolean (marks the designated host participant on the external-public shared-world route).`,
        );
      }
      if (entry.host) parsedEntry.host = true;
    }
    if (entry.startAfterMs !== undefined) {
      if (!isStartAfterMs(entry.startAfterMs))
        return invalid(startAfterMessage(`${paths.entry(entryIndex)}.startAfterMs`));
      parsedEntry.startAfterMs = entry.startAfterMs;
    }
    const window = windowReason(
      {
        ...parsedEntry,
        endAfterMs: entry.endAfterMs,
        maxSessionMs: entry.maxSessionMs,
        windDownMs: entry.windDownMs,
      },
      paths.entry(entryIndex),
    );
    if (window !== undefined) return invalid(window);
    if (typeof entry.endAfterMs === "number") parsedEntry.endAfterMs = entry.endAfterMs;
    if (typeof entry.maxSessionMs === "number") parsedEntry.maxSessionMs = entry.maxSessionMs;
    if (typeof entry.windDownMs === "number") parsedEntry.windDownMs = entry.windDownMs;
    // Checked against actor.maxWaitMs once the actor is read (waitLimitValidationReason).
    const idleWait = waitFieldsReason(
      { idleWaitMs: entry.idleWaitMs },
      `${paths.entry(entryIndex)}.`,
    );
    if (idleWait) return invalid(idleWait);
    if (typeof entry.idleWaitMs === "number") parsedEntry.idleWaitMs = entry.idleWaitMs;
    const clock = parseClock(entry.clock, `${paths.entry(entryIndex)}.clock`);
    if (!clock.ok) return clock;
    if (clock.value !== undefined) parsedEntry.clock = clock.value;
    entries.push(parsedEntry);
  }
  return { ok: true, value: entries };
}

/**
 * The researcher's protocol. Each task carries what the participant is asked to do and, optionally,
 * the observation that proves it happened, reusing `stopWhen`, so a criterion is exactly as
 * expressive as a stop condition and an author who knows one knows the other.
 *
 * A task with no `success` is allowed on purpose: some things you ask a participant to do (think
 * aloud, say what confused you) are not observable, and the funnel reports them as unmeasurable
 * rather than quietly counting them failed.
 */
function parseTasks(
  raw: unknown,
  field: string,
): { ok: true; value: StudyTask[] | undefined } | StudyParseFailure {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw) || raw.length === 0) {
    return invalid(`\`${field}\` must be a non-empty list of tasks when set.`);
  }
  const tasks: StudyTask[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    if (!isRecord(entry)) return invalid(`each \`${field}\` entry must be a mapping.`);
    const id = str(entry.id);
    if (id === undefined || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
      return invalid(`\`${field}[${index}].id\` must be a short id like "sign-up".`);
    }
    if (seen.has(id))
      return invalid(
        `\`${field}\` has a duplicate task id "${id}"; ids appear in evidence and must be unique.`,
      );
    seen.add(id);
    const goal = str(entry.goal);
    if (goal === undefined) {
      return invalid(
        `\`${field}[${index}].goal\` is required: what the participant is asked to do, in their own words.`,
      );
    }
    const successResult = parseStopWhen(entry.success, `${field}[${index}].success`);
    if (!successResult.ok) return successResult;
    tasks.push({
      id,
      goal,
      ...(successResult.value === undefined ? {} : { success: successResult.value }),
    });
  }
  return { ok: true, value: tasks };
}

/** The longest `actor.typing` text, the length init allows a mission. */
const TYPING_MAX_CHARS = 4_000;

/** Words a study author writes meaning "no paragraph", which would otherwise be sent as one. */
const TYPING_OFF_WORDS = new Set(["no", "off", "false", "none"]);

/**
 * Why an `actor.typing` value cannot be sent, or null. parseStudy (after trimming) and the
 * computer-use and shared-world planners (for a library config) share it, so both refuse the
 * same values.
 */
export function typingValueReason(value: unknown): string | null {
  if (value === undefined || value === false) return null;
  if (typeof value === "string" && TYPING_OFF_WORDS.has(value.trim().toLowerCase()))
    return `\`actor.typing\` is "${value.trim()}", which would be sent to each participant as its paragraph on typing. Write \`typing: false\` to send no paragraph.`;
  if (typeof value !== "string" || value.trim() === "" || value.length > TYPING_MAX_CHARS)
    return `\`actor.typing\` must be false, to leave out the paragraph on typing, or the text that replaces it, at most ${TYPING_MAX_CHARS.toLocaleString("en-US")} characters. Leave it out to use the built-in paragraph.`;
  return null;
}

/** `false`, or the paragraph that replaces the built-in one, trimmed as the mission is. */
function parseTyping(
  raw: unknown,
): { ok: true; value: string | false | undefined } | StudyParseFailure {
  const value = typeof raw === "string" ? raw.trim() : raw;
  const reason = typingValueReason(value);
  if (reason) return invalid(reason);
  return { ok: true, value: value as string | false | undefined };
}

/** The bounds a dwell window must sit inside: at least one frame, at most an hour. */
const DWELL_MIN_MS = 1_000;

const DWELL_MAX_MS = 3_600_000;

const DWELL_DEFAULT_EVERY_MS = 10_000;

function parseDwell(
  raw: unknown,
  field: string,
): { ok: true; value: DwellWindow | undefined } | StudyParseFailure {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return invalid(`${field} must be an object with ms (and optional when, everyMs, then).`);
  const entry = raw as Record<string, unknown>;
  const ms = entry.ms;
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < DWELL_MIN_MS || ms > DWELL_MAX_MS) {
    return invalid(
      `${field}.ms must be an integer between ${DWELL_MIN_MS} and ${DWELL_MAX_MS} milliseconds.`,
    );
  }
  const everyMs = entry.everyMs === undefined ? DWELL_DEFAULT_EVERY_MS : entry.everyMs;
  if (
    typeof everyMs !== "number" ||
    !Number.isInteger(everyMs) ||
    everyMs < DWELL_MIN_MS ||
    everyMs > ms
  ) {
    return invalid(`${field}.everyMs must be an integer between ${DWELL_MIN_MS} and ${field}.ms.`);
  }
  const then = entry.then === undefined ? "continue" : entry.then;
  if (then !== "continue" && then !== "stop")
    return invalid(`${field}.then must be "continue" or "stop".`);
  const whenResult = parseStopWhen(entry.when, `${field}.when`);
  if (!whenResult.ok) return whenResult;
  return {
    ok: true,
    value: {
      ...(whenResult.value === undefined ? {} : { when: whenResult.value }),
      ms,
      everyMs,
      // oxlint-disable-next-line unicorn/no-thenable -- `then` is the documented dwell field of a study
      then,
    },
  };
}

function parseStopWhen(
  raw: unknown,
  field: string,
): { ok: true; value: StopWhen | undefined } | StudyParseFailure {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!isRecord(raw)) {
    return invalid(
      `${field} must be an object ({ any: [{ id?, urlIncludes?, urlPathEquals?, textIncludes?, appStatePathEquals? }] }).`,
    );
  }
  if (!Array.isArray(raw.any) || raw.any.length === 0) {
    return invalid(`${field}.any must be a non-empty array of stop condition rules.`);
  }
  const any: StopWhenRule[] = [];
  for (const [index, entry] of raw.any.entries()) {
    if (!isRecord(entry)) {
      return invalid(
        `${field}.any[${index}] must be an object ({ id?, urlIncludes?, urlPathEquals?, textIncludes?, appStatePathEquals? }).`,
      );
    }
    const rule: StopWhenRule = {};
    const id = str(entry.id);
    if (id !== undefined) {
      if (!PARTICIPANT_ID_PATTERN.test(id) || id.length > METADATA_MAX_CHARS) {
        return invalid(
          `${field}.any[${index}].id must be a public-safe token matching ${PARTICIPANT_ID_PATTERN} and at most ${METADATA_MAX_CHARS} chars; got "${id}".`,
        );
      }
      rule.id = id;
    }
    const urlIncludes = str(entry.urlIncludes);
    if (urlIncludes !== undefined) {
      rule.urlIncludes = urlIncludes;
    }
    const urlPathEquals = str(entry.urlPathEquals);
    if (urlPathEquals !== undefined) {
      if (!urlPathEquals.startsWith("/") || urlPathEquals.startsWith("//")) {
        return invalid(
          `${field}.any[${index}].urlPathEquals must be an absolute URL path starting with one slash.`,
        );
      }
      rule.urlPathEquals = urlPathEquals;
    }
    const textIncludes = str(entry.textIncludes);
    if (textIncludes !== undefined) {
      rule.textIncludes = textIncludes;
    }
    if (entry.appStatePathEquals !== undefined) {
      const parsed = parseStopWhenAppStatePathEquals(
        entry.appStatePathEquals,
        `${field}.any[${index}].appStatePathEquals`,
      );
      if (!parsed.ok) return parsed;
      rule.appStatePathEquals = parsed.value;
    }
    if (
      rule.urlIncludes === undefined &&
      rule.urlPathEquals === undefined &&
      rule.textIncludes === undefined &&
      rule.appStatePathEquals === undefined
    ) {
      return invalid(
        `${field}.any[${index}] must declare at least one condition: urlIncludes, urlPathEquals, textIncludes, or appStatePathEquals.`,
      );
    }
    any.push(rule);
  }
  return { ok: true, value: { any } };
}

function parseStopWhenAppStatePathEquals(
  raw: unknown,
  field: string,
): { ok: true; value: { path: string; equals: StopConditionPrimitive } } | StudyParseFailure {
  if (!isRecord(raw)) {
    return invalid(`${field} must be an object ({ path, equals }).`);
  }
  const pathValue = str(raw.path);
  if (pathValue === undefined) {
    return invalid(`${field}.path is required and must be a dot-separated public-safe path.`);
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(pathValue)) {
    return invalid(`${field}.path must contain only letters, digits, underscore, dash, and dot.`);
  }
  if (!Object.prototype.hasOwnProperty.call(raw, "equals")) {
    return invalid(`${field}.equals is required.`);
  }
  const equals = raw.equals;
  if (
    equals !== null &&
    typeof equals !== "string" &&
    typeof equals !== "number" &&
    typeof equals !== "boolean"
  ) {
    return invalid(`${field}.equals must be a string, number, boolean, or null.`);
  }
  return { ok: true, value: { path: pathValue, equals } };
}

function parseEntryMetadata(
  raw: unknown,
  field: string,
): { ok: true; value: string | undefined } | StudyParseFailure {
  const value = str(raw);
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (!PARTICIPANT_ID_PATTERN.test(value) || value.length > METADATA_MAX_CHARS) {
    return invalid(
      `${field} must be a public-safe token matching ${PARTICIPANT_ID_PATTERN} and at most ${METADATA_MAX_CHARS} chars; got "${value}".`,
    );
  }
  return { ok: true, value };
}
