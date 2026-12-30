// The run bundle's participant records, written and read. A route describes each participant (its
// record and stream fields, its events) and these functions give them the bundle's saved shape and
// field names; readers ask them for the ids a saved record carries and the caption it shows. This
// module and run/bundle.ts (its types and bundleHead) and run/streams.ts are where those contract
// spellings live.

import type { RunBundle, RunEvent, RunProviderResource, RunSimulation } from "./bundle.js";
import { streamCaptions } from "./participant-caption.js";
import type { RunStream } from "./streams.js";

/** The ids a participant's saved records carry: its record id and its stream id. */
export interface ParticipantIds {
  readonly recordId: string;
  readonly streamId: string;
}

/** Ids a route chose itself, for routes whose ids are not the `sim-NNN` default. */
export function participantIdsOf(recordId: string, streamId: string): ParticipantIds {
  return { recordId, streamId };
}

/** The default ids of the participant at a 0-based position: `sim-001` and `stream-001` first. */
export function participantIds(position: number): ParticipantIds {
  const ordinal = String(position + 1).padStart(3, "0");
  return participantIdsOf(`sim-${ordinal}`, `stream-${ordinal}`);
}

/** A participant's record, at its 1-based place in the bundle, with its one stream. */
export function participantRecord(
  ids: ParticipantIds,
  place: number,
  fields: Omit<RunSimulation, "id" | "index" | "streamIds">,
): RunSimulation {
  return {
    id: ids.recordId,
    index: place,
    personaId: fields.personaId,
    scenarioId: fields.scenarioId,
    status: fields.status,
    streamKind: fields.streamKind,
    mode: fields.mode,
    progress: fields.progress,
    currentStep: fields.currentStep,
    summary: fields.summary,
    streamIds: [ids.streamId],
    startedAt: fields.startedAt,
    updatedAt: fields.updatedAt,
    ...(fields.arrival === undefined ? {} : { arrival: fields.arrival }),
  };
}

/**
 * A participant's stream. `participantId` is the route's own participant id (a fan-out entry's `lane-NN` id),
 * saved right after the record id when the route has one.
 */
export function participantStream(
  ids: ParticipantIds,
  fields: Omit<RunStream, "id" | "simId" | "laneId">,
  participantId?: string,
): RunStream {
  return {
    id: ids.streamId,
    simId: ids.recordId,
    ...(participantId === undefined ? {} : { laneId: participantId }),
    ...fields,
  };
}

/** An event about one participant. */
export function participantEvent(
  ids: ParticipantIds,
  event: Omit<RunEvent, "simId" | "streamId">,
): RunEvent {
  return { ...event, simId: ids.recordId, streamId: ids.streamId };
}

/** The ids a provider resource saves for the participant whose sandbox it is. */
export function participantResourceIds(
  ids: ParticipantIds,
  participantId: string,
): Required<Pick<RunProviderResource, "simId" | "streamId" | "laneId">> {
  return { simId: ids.recordId, streamId: ids.streamId, laneId: participantId };
}

/** The record id a saved stream belongs to. */
export function recordIdOf(stream: Pick<RunStream, "simId">): string {
  return stream.simId;
}

/** The record id a saved event names, when it names one. */
export function eventRecordIdOf(event: RunEvent): string | undefined {
  return event.simId;
}

/** The participant id an adapter recorded on a saved stream (a fan-out `lane-NN` id), when it has one. */
export function streamParticipantIdOf(stream: Pick<RunStream, "laneId">): string | undefined {
  return stream.laneId;
}

/** The persona recorded for a stream, including dry runs without an actor trace. */
export function recordedPersonaId(
  bundle: Partial<Pick<RunBundle, "simulations">>,
  stream: Partial<Pick<RunStream, "simId">>,
): string | undefined {
  if (stream.simId === undefined || !Array.isArray(bundle.simulations)) return undefined;
  return bundle.simulations.find((record) => record?.id === stream.simId)?.personaId;
}

/** The start date recorded for a stream (arrival start, record start, or run creation). */
export function recordedPricingDate(
  bundle: Partial<Pick<RunBundle, "simulations" | "createdAt">>,
  stream: Partial<Pick<RunStream, "simId">>,
): Date | undefined {
  const record =
    stream.simId === undefined || !Array.isArray(bundle.simulations)
      ? undefined
      : bundle.simulations.find((entry) => entry?.id === stream.simId);
  for (const raw of [record?.arrival?.startedAt, record?.startedAt, bundle.createdAt]) {
    if (typeof raw !== "string") continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return new Date(ms);
  }
  return undefined;
}

/** Each participant's caption, by stream id, as the Observer and the TUI name them. */
export function runParticipantCaptions(
  bundle: Pick<RunBundle, "streams" | "simulations">,
): Map<string, string> {
  return streamCaptions(
    bundle.streams.map((stream) => {
      const participantId = streamParticipantIdOf(stream);
      const personaId = recordedPersonaId(bundle, stream);
      return {
        id: stream.id,
        label: stream.label,
        ...(participantId === undefined ? {} : { participantId }),
        ...(personaId === undefined ? {} : { personaId }),
      };
    }),
  );
}
