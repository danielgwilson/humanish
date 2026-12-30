// Who takes part in a study: one record per participant, built from the declared roster or a count.
// Computer-use and shared-world participants share the desktop fields; each kind adds its own.

import { participantSchedule, type ParticipantSchedule } from "./arrivals.js";
import type { DwellWindow, StopWhen } from "../actors/stop-conditions.js";
import type { ReasoningEffort } from "../actors/reasoning-effort.js";
import { resolveParticipantDevice, type DevicePreset } from "./device-presets.js";
import {
  computerUseParticipantCount,
  isSharedWorldComposition,
  participantIdAt,
} from "./routing.js";
import type { StudyTask } from "./tasks.js";
import type { StudyParticipantEntry, StudyConfig, StudyParticipantFile } from "./types.js";
import {
  participantList,
  declaredParticipantCount,
  participantInstruction,
} from "./study-fields.js";

/** Who one participant is. Every route with participants carries this record. */
export interface Participant {
  /** Declared roster id, else `lane-NN` (independent participants) or `role-NN` (shared-world participants). */
  readonly id: string;
  /** 0-based position in the roster. Bundle `sim-NNN` and `stream-NNN` ids derive from it. */
  readonly index: number;
  /** `participants[i].persona ?? actor.persona`. The route compiles the committed persona file. */
  readonly personaId: string | undefined;
  /** The declared mission, actor.typing and per-participant focus. An absent mission or typing
   *  takes the route's default. */
  readonly assignment: {
    readonly mission?: string;
    readonly typing?: string | false;
    readonly focus?: string;
  };
  /** Taxonomy labels copied to the bundle and the plan table; they change no behavior. */
  readonly labels: {
    readonly actorType?: string;
    readonly surface?: string;
    readonly caseGroup?: string;
  };
}

/** A participant at a desktop: computer use and shared world. */
export interface DesktopParticipant extends Participant {
  readonly device: {
    readonly name: string;
    readonly preset: DevicePreset;
    readonly resolution: [number, number];
  };
  /** The `participants` entry's value, else actor value, else absent (the provider default is recorded in the trace). */
  readonly limits: {
    readonly stopWhen?: StopWhen;
    readonly dwell?: DwellWindow;
    readonly reasoningEffort?: ReasoningEffort;
    readonly maxOutputTokens?: number;
    /** actor.serviceTier: OpenAI Fast or Ultrafast mode on every request. */
    readonly serviceTier?: "fast" | "ultrafast";
    /** actor.maxWaitMs: the longest one wait or one turn of only waits lasts. */
    readonly maxWaitMs?: number;
    /** execution.pointer, else `jump` on a phone: how the pointer reaches each target on a
     *  desktop that can glide. */
    readonly pointer?: "glide" | "jump";
    /**
     * The participant's idleWaitMs, else actor.idleWaitMs: how long a wait with no duration lasts
     * while the participant only waits, and how often the loop looks at its screen then.
     */
    readonly idleWaitMs?: number;
    /**
     * The participant's clock.timeZone, else actor.clock.timeZone: each turn tells it the time in
     * this zone, and a hosted desktop runs its browser in it.
     */
    readonly timeZone?: string;
  };
  /**
   * When it starts and, on computer use, how its session ends: its startAfterMs, and its endAfterMs
   * or maxSessionMs with its wind-down.
   */
  readonly schedule: ParticipantSchedule;
}

/** Only independent computer-use participants consume a task protocol and their own target. */
export interface ComputerUseParticipant extends DesktopParticipant {
  readonly tasks?: readonly StudyTask[];
  /** app-url fan-out only: this participant's own entry URL; absent means the subject URL. */
  readonly targetUrl?: string;
  /** Hosted desktop only: the files copied onto it before the participant starts. */
  readonly files?: readonly StudyParticipantFile[];
}

/** A participant on a provisioned plane: an optional same-origin path under `serve.url`. */
export interface ProvisionedParticipant extends DesktopParticipant {
  readonly entry?: string;
  // Fields of other participant kinds. `never` keeps them out even through a variable, where
  // TypeScript's excess-property check does not apply.
  readonly host?: never;
  readonly tasks?: never;
  readonly targetUrl?: never;
}

/** A participant on an external public plane: exactly one participant hosts the shared session. */
export interface ExternalPublicParticipant extends DesktopParticipant {
  readonly host: boolean;
  readonly entry?: never;
  readonly tasks?: never;
  readonly targetUrl?: never;
}

export type SharedWorldRoster =
  | { readonly plane: "provisioned"; readonly participants: readonly ProvisionedParticipant[] }
  | {
      readonly plane: "external-public";
      readonly participants: readonly ExternalPublicParticipant[];
    };

/** One shared-world participant on either plane. */
export type SharedWorldParticipant = ProvisionedParticipant | ExternalPublicParticipant;

function desktopParticipant(
  config: StudyConfig,
  entry: StudyParticipantEntry | undefined,
  index: number,
  kind: "lane" | "seat",
  focus: string | undefined,
): DesktopParticipant {
  const actor = config.actor;
  const device = resolveParticipantDevice(config, entry?.device);
  const personaId = entry?.persona ?? actor?.persona;
  const mission = actor?.mission;
  const typing = actor?.typing;
  const stopWhen = entry?.stopWhen ?? actor?.stopWhen;
  const dwell = entry?.dwell ?? actor?.dwell;
  const reasoningEffort = entry?.reasoningEffort ?? actor?.reasoningEffort;
  const maxOutputTokens = actor?.maxOutputTokens;
  const serviceTier = actor?.serviceTier;
  const maxWaitMs = actor?.maxWaitMs;
  // A finger lands on each target and lifts, so a phone participant's pointer jumps unless the
  // study asks for a glide.
  const pointer = config.execution?.pointer ?? (device.preset.isMobile ? "jump" : undefined);
  const idleWaitMs = entry?.idleWaitMs ?? actor?.idleWaitMs;
  const timeZone = entry?.clock?.timeZone ?? actor?.clock?.timeZone;
  return {
    id: participantIdAt(index, entry?.id, kind),
    index,
    personaId,
    assignment: {
      ...(mission === undefined ? {} : { mission }),
      ...(typing === undefined ? {} : { typing }),
      ...(focus === undefined ? {} : { focus }),
    },
    labels: {
      ...(entry?.actorType === undefined ? {} : { actorType: entry.actorType }),
      ...(entry?.surface === undefined ? {} : { surface: entry.surface }),
      ...(entry?.caseGroup === undefined ? {} : { caseGroup: entry.caseGroup }),
    },
    device: { name: device.name, preset: device.preset, resolution: device.resolution },
    limits: {
      ...(stopWhen === undefined ? {} : { stopWhen }),
      ...(dwell === undefined ? {} : { dwell }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      ...(serviceTier === undefined ? {} : { serviceTier }),
      ...(maxWaitMs === undefined ? {} : { maxWaitMs }),
      ...(pointer === undefined ? {} : { pointer }),
      ...(idleWaitMs === undefined ? {} : { idleWaitMs }),
      ...(timeZone === undefined ? {} : { timeZone }),
    },
    schedule: participantSchedule(entry ?? {}),
  };
}

/**
 * The participants of a computer-use study: the declared roster, else `count` identical ones. A count
 * override (`--count`) applies only when no roster is declared.
 */
export function computerUseParticipants(
  config: StudyConfig,
  countOverride?: number,
): ComputerUseParticipant[] {
  const actor = config.actor;
  const roster = participantList(config);
  return Array.from({ length: computerUseParticipantCount(config, countOverride) }, (_, index) => {
    const entry = roster?.[index];
    const focus = roster ? entry?.instruction : participantInstruction(config);
    return {
      ...desktopParticipant(config, entry, index, "lane", focus),
      ...(actor?.tasks === undefined ? {} : { tasks: actor.tasks }),
      ...(entry?.target === undefined ? {} : { targetUrl: entry.target }),
      ...(entry?.files === undefined ? {} : { files: entry.files }),
    };
  });
}

/** The participants of a shared-world study, one per roster entry, typed by the plane they share. */
export function sharedWorldParticipants(config: StudyConfig): SharedWorldRoster {
  const roster = participantList(config) ?? [];
  const participantAt = (entry: StudyParticipantEntry, index: number): DesktopParticipant =>
    desktopParticipant(config, entry, index, "seat", entry.instruction);
  if (config.subject.source === "app-url") {
    return {
      plane: "external-public",
      participants: roster.map((entry, index) => ({
        ...participantAt(entry, index),
        host: entry.host === true,
      })),
    };
  }
  return {
    plane: "provisioned",
    participants: roster.map((entry, index) => ({
      ...participantAt(entry, index),
      ...(entry.entry === undefined ? {} : { entry: entry.entry }),
    })),
  };
}

/** The ids of the participants a computer-use or shared-world study runs, in roster order. */
export function declaredParticipantIds(config: StudyConfig): string[] {
  const roster = participantList(config);
  const kind = isSharedWorldComposition(config) ? "seat" : "lane";
  if (roster && roster.length > 0) {
    return roster.map((entry, index) => participantIdAt(index, entry.id, kind));
  }
  const count = Math.max(1, declaredParticipantCount(config) ?? 1);
  return Array.from({ length: count }, (_, index) => participantIdAt(index, undefined, kind));
}

/** The entry URLs roster entries declare in place of the subject URL (computer use, app-url). */
export function declaredTargets(config: StudyConfig): string[] {
  return (participantList(config) ?? [])
    .map((entry) => entry.target)
    .filter((target): target is string => target !== undefined);
}

/**
 * Each participant's time zone, as `study check` and `study show` print it, in roster order with
 * `none` for a participant without one. Undefined when no participant has a zone.
 */
export function describeTimeZones(participants: readonly DesktopParticipant[]): string | undefined {
  if (participants.every((participant) => participant.limits.timeZone === undefined))
    return undefined;
  return `${participants.map((participant) => `${participant.id} ${participant.limits.timeZone ?? "none"}`).join(", ")}.`;
}
