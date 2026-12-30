// What one run is doing right now: who is in it, what they are thinking, how far they have got.
// Unlike the run index, it opens the bundle, which is affordable for the one run someone is
// looking at.
//
// The shape it reads from is the actor trace (`humanish.actor-trace.v1`), in two places:
//   - `stream.liveActor` while a run is in flight (the mid-run flush), and
//   - `stream.actor` once it has finished.
// Reading both means the same screen renders a run the whole way through rather than going blank
// at the moment it completes.

import { readAutomaticAnalysis } from "../analysis/automatic.js";
import type { AutomaticAnalysisView } from "../analysis/job.js";
import path from "node:path";

import { estimateActorCostForExecution } from "./pricing.js";

import { resolveRunPath } from "./locate.js";
import { RUN_BUNDLE_FILE, type RunBundle, type StoredRunBundle } from "./bundle.js";
import { savedCaption } from "./participant-caption.js";
import {
  recordedPersonaId,
  recordedPricingDate,
  streamParticipantIdOf,
} from "./participant-records.js";
import type { RunStream } from "./streams.js";
import {
  ContainedReadRefusedError,
  readContainedRegularFile,
  RUN_ARTIFACT_MAX_BYTES,
} from "./contained-output.js";
import { isPathInside, type PreparedRunArtifactPaths, resolvePhysicalCwd } from "./paths.js";
import { displayedTraces, loadStreamTraces } from "./stream-trace.js";

const RUN_DETAIL_SCHEMA = "humanish.run-detail.v1";

/** A participant's most recent recorded thinking. Quoted, never summarized. */
interface RunThought {
  /** The provider's reasoning summary, verbatim. */
  text: string;
  /** Its own heading, when the provider gave one ("reasoning turn 25"). */
  title?: string;
  at?: string;
}

export interface RunParticipant {
  /** Stream id: stable within a run, and what distinguishes participants of one study. */
  id: string;
  /** What to call them on screen: the caption the Observer shows, else the persona id. */
  label: string;
  /** The persona id, when the trace recorded one. */
  personaId?: string;
  /**
   * The persona's declared traits (`patience:medium`, `skill:medium`, …). This is the abbreviated
   * persona a reader actually wants beside a live thought. It says who is struggling, which a
   * name alone does not.
   */
  traits: string[];
  /** `running`, `passed`, `failed`, `contract_proof_only`: the participant's own word for itself. */
  status?: string;
  /** Why the actor stopped, when it has. */
  completionReason?: string;
  thought?: RunThought;
  turns?: number;
  actions?: number;
  /**
   * Thoughts recorded so far. The mid-run flush carries the trace items but not the `counts` block,
   * so a live participant has no turn count to show, but the thoughts can be counted directly, and
   * "8 thoughts" is a true statement about progress rather than an inferred turn number.
   */
  thoughts?: number;
  /** `null` when declared absent; absent when never recorded. Never coerced to 0. */
  estimatedCostUsd?: number | null;
  /**
   * Why this participant's evidence cannot be shown: the loader refused its trace (a file that does
   * not match run.json, or run.json items no trace file binds). The participant then has no
   * thought or thought count.
   */
  evidenceUnavailable?: string;
}

export interface RunDetail {
  automaticAnalysis?: AutomaticAnalysisView;
  schema: typeof RUN_DETAIL_SCHEMA;
  runId: string;
  participants: RunParticipant[];
  /**
   * Repo-relative path to this run's self-contained Observer artifact, when it has been written.
   * The terminal cannot show screenshots; this is where the operator goes for the pictures.
   */
  observerPath?: string;
}

/** The narrow slice of the actor trace this reads. Deliberately not the whole schema. */
interface ActorTraceFacts {
  executionProfile?: { billing?: unknown };
  persona?: { id?: string; traitsApplied?: string[] };
  status?: string;
  completionReason?: string;
  counts?: { turns?: number; actions?: number };
  estimatedCost?: { estimatedCostUsd?: number | null };
  /** Running usage during a live run; the finished trace carries its own `estimatedCost`. */
  tokenUsage?: Record<string, unknown>;
  ids?: { model?: string };
  startedAt?: string;
  items?: { kind?: string; title?: string; text?: string; at?: string; lifecycle?: string }[];
}

interface StreamFacts extends Pick<RunStream, "laneId">, Partial<Pick<RunStream, "simId">> {
  id?: string;
  label?: string;
  status?: string;
  actor?: ActorTraceFacts;
  liveActor?: ActorTraceFacts;
  traceUnavailable?: string;
}

/**
 * The latest reasoning a participant has recorded.
 *
 * Takes the last reasoning item rather than the newest by timestamp: the trace is append-ordered by
 * construction, and half of a live flush may not carry `at` yet. An item still in flight is skipped
 * because a partial thought read mid-write would be quoted as though the participant had finished it.
 */
function latestThought(trace: ActorTraceFacts): RunThought | undefined {
  const items = trace.items ?? [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind !== "reasoning") continue;
    if (item.lifecycle !== undefined && item.lifecycle !== "completed") continue;
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (text === "") continue;
    return {
      text,
      ...(typeof item.title === "string" && item.title !== "" ? { title: item.title } : {}),
      ...(typeof item.at === "string" ? { at: item.at } : {}),
    };
  }
  return undefined;
}

function participantFrom(
  stream: StreamFacts,
  index: number,
  savedPersonaId?: string,
  pricingAt?: Date,
): RunParticipant {
  // A live run's flush wins over the finished trace: while both exist, the live one is the newer
  // account of what is happening.
  const trace = stream.liveActor ?? stream.actor ?? {};
  const id = stream.id ?? `stream-${index + 1}`;
  const personaId = trace.persona?.id ?? savedPersonaId;
  const participantId = streamParticipantIdOf(stream);
  // Computed once: calling it twice to test-then-use reads as though the two could differ.
  const thought = latestThought(trace);
  const status = trace.status ?? stream.status;
  const thoughts = (trace.items ?? []).filter((item) => item?.kind === "reasoning").length;
  return {
    id,
    label:
      stream.label === undefined
        ? (personaId ?? id)
        : savedCaption({
            label: stream.label,
            ...(participantId === undefined ? {} : { participantId }),
            ...(personaId === undefined ? {} : { personaId }),
          }),
    ...(personaId === undefined ? {} : { personaId }),
    traits: Array.isArray(trace.persona?.traitsApplied) ? trace.persona.traitsApplied : [],
    ...(status === undefined ? {} : { status }),
    ...(trace.completionReason === undefined ? {} : { completionReason: trace.completionReason }),
    ...(thought === undefined ? {} : { thought }),
    ...(typeof trace.counts?.turns === "number" ? { turns: trace.counts.turns } : {}),
    ...(typeof trace.counts?.actions === "number" ? { actions: trace.counts.actions } : {}),
    ...(thoughts > 0 ? { thoughts } : {}),
    ...costOf(trace, stream.traceUnavailable === undefined, pricingAt),
    ...(stream.traceUnavailable === undefined
      ? {}
      : { evidenceUnavailable: stream.traceUnavailable }),
  };
}

/**
 * What a participant has spent, priced the same way whether the run is finished or in flight.
 *
 * A finished trace carries its own `estimatedCost`. A live one carries the running usage and the
 * model it prices at, so the same estimator gives a figure mid-run instead of the screen reporting
 * the cost as unknown until the moment the run ends. That is the half of a run where knowing what
 * it is costing actually changes what you do.
 *
 * Without `rowsLoaded` (the loader refused the participant's trace) only a recorded figure is
 * shown: long-context pricing needs each request's input size, and the totals alone can price
 * under half of what the rows give.
 */
function costOf(
  trace: ActorTraceFacts,
  rowsLoaded: boolean,
  fallbackAt?: Date,
): { estimatedCostUsd?: number | null } {
  if (trace.executionProfile?.billing === "account-unknown") return { estimatedCostUsd: null };
  const recorded = trace.estimatedCost?.estimatedCostUsd;
  if (recorded !== undefined) return { estimatedCostUsd: recorded };
  if (!rowsLoaded) return {};
  const usage = trace.tokenUsage;
  const model = trace.ids?.model;
  if (usage === undefined || typeof model !== "string") return {};
  const traceStartMs =
    typeof trace.startedAt === "string" ? Date.parse(trace.startedAt) : Number.NaN;
  const at = Number.isFinite(traceStartMs) ? new Date(traceStartMs) : fallbackAt;
  try {
    const estimated = estimateActorCostForExecution(
      usage as never,
      model,
      trace.executionProfile,
      at,
    );
    // A model `src/run/pricing.ts` cannot price yields no figure rather than a wrong one.
    return typeof estimated?.estimatedCostUsd === "number"
      ? { estimatedCostUsd: estimated.estimatedCostUsd }
      : {};
  } catch {
    return {};
  }
}

/**
 * The run's streams with their traces loaded through the loader and its bundle rules, as a screen
 * shows them: a participant whose trace the loader refused carries the reason and none of the
 * items run.json or a file supplied for it.
 */
async function displayedStreams(
  runPaths: PreparedRunArtifactPaths,
  streams: StreamFacts[],
  bundle: object,
): Promise<StreamFacts[]> {
  const loaded = await loadStreamTraces(runPaths, {
    ...bundle,
    streams,
  } as unknown as StoredRunBundle);
  return displayedTraces(loaded).streams as unknown as StreamFacts[];
}

/**
 * Read one run's participants. Returns null when the run has no readable bundle yet, an ordinary
 * state for a run that has just started, not a failure. Throws when run.json is there and cannot
 * be read: larger than RUN_ARTIFACT_MAX_BYTES, a link, or refused by the system.
 *
 * Reads the bundle narrowly rather than through `loadRunBundle`, which applies the strict
 * evidence-of-record guard. That guard is right for verification and wrong here: a mid-run flush is
 * a partial document by definition, so validating it as a complete bundle would make the live view
 * (the only view that needs this) the one case that never renders. Nothing read here is treated
 * as a claim about what a participant did; it is what to put on a screen.
 */
export async function readRunDetail(cwdInput: string, runId: string): Promise<RunDetail | null> {
  const cwd = await resolvePhysicalCwd(cwdInput);
  const runPaths = await resolveRunPath(cwd, runId).catch(() => null);
  if (runPaths === null) return null;

  type BundleFacts = Partial<Pick<RunBundle, "simulations" | "createdAt">> & {
    streams?: StreamFacts[];
    runId?: string;
  };
  // A contained read: a run.json swapped for a symlink or hardlink after resolve is refused.
  const raw = await readContainedRegularFile(runPaths, RUN_BUNDLE_FILE, RUN_ARTIFACT_MAX_BYTES);
  // One that changed while it was read is being written now, as a torn one is below. One that is
  // there and refused for another reason is not a run that has yet to write it.
  if (raw.status === "refused" && raw.reason !== "changed")
    throw new ContainedReadRefusedError(RUN_BUNDLE_FILE, raw);
  if (raw.status !== "read") return null;
  let bundle: BundleFacts;
  try {
    const parsed: unknown = JSON.parse(raw.bytes.toString("utf8"));
    if (parsed === null || typeof parsed !== "object") return null;
    bundle = parsed as BundleFacts;
  } catch {
    // Absent or torn: the run has not written one yet, or is writing it now.
    return null;
  }

  const streams = await displayedStreams(
    runPaths,
    Array.isArray(bundle.streams) ? bundle.streams : [],
    bundle,
  );
  const observerAbsolute = path.join(runPaths.absoluteRunRoot, "observer", "index.html");

  const automaticAnalysis = await readAutomaticAnalysis(cwd, runId);
  return {
    ...(automaticAnalysis === undefined ? {} : { automaticAnalysis }),
    schema: RUN_DETAIL_SCHEMA,
    runId: bundle.runId ?? runId,
    participants: streams.map((stream, index) =>
      participantFrom(
        stream,
        index,
        recordedPersonaId(bundle, stream),
        recordedPricingDate(bundle, stream),
      ),
    ),
    ...(isPathInside(cwd, observerAbsolute)
      ? { observerPath: path.relative(cwd, observerAbsolute) }
      : { observerPath: observerAbsolute }),
  };
}
