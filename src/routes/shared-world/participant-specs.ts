// Builds each participant's actor spec and mission, resolves its entry URL, derives the session
// and sandbox time budgets, and records a follower that never received the host's lobby code.

import { defaultSubjectPhaseSink } from "../../subject/steps.js";
import { pricedModel } from "../../study/plan-base.js";
import { scrubPersonaBrief, type ResolvedPersona } from "../../study/persona.js";
import type { SharedWorldParticipant } from "../../study/plan-participants.js";
import { resolveParticipant } from "../../run/participant.js";
import { attachObserverRuntimeStreamUrls } from "../../observer/render.js";
import type { RunBundle } from "../../run/bundle.js";
import {
  composeParticipantInstructions,
  SHARED_WORLD_MISSION,
} from "../computer-use/participant-prompt.js";
import { startLiveTraceFlush } from "../computer-use/live-flush.js";
import type { DesktopParticipantRun, ParticipantRunOutcome } from "../computer-use/types.js";
import {
  desktopParticipantDeps,
  type DesktopParticipantDeps,
} from "../computer-use/participant-deps.js";
import type { LiveParticipants, PlaneContext, SharedWorldRunInput } from "./types.js";
import { resolveCommittedPersonasForCwd } from "../../study/persona-resolve.js";
import { participantAssignment } from "../../study/participant-assignment.js";
import { redactEncodedText } from "../../evidence/encoded-text.js";
import { sandboxHeadroomMs } from "../../substrates/e2b/lifetime.js";

/** Resolve an actor's participant URL against the harness-minted getHost base (entry is a
 *  same-origin relative path, validated at parse against serve.url). */
export function resolveActorEntryUrl(baseUrl: string, entry: string | undefined): string {
  if (!entry) return baseUrl;
  try {
    return new URL(entry, baseUrl).toString();
  } catch {
    return baseUrl;
  }
}

/** Build one participant's DesktopParticipantRun from its plan (each participant has its own
 *  desktop, so its own device). */
function buildActorSpec(
  participant: SharedWorldParticipant,
  personas: Map<string, ResolvedPersona>,
): DesktopParticipantRun {
  const mission = participant.assignment.mission ?? SHARED_WORLD_MISSION;
  const { typing } = participant.assignment;
  const focus = participant.assignment.focus;
  const { device, personaId } = participant;
  const resolvedPersona = personaId === undefined ? undefined : personas.get(personaId);
  const composed = composeParticipantInstructions({
    mission,
    ...(typing === undefined ? {} : { typing }),
    ...(personaId === undefined ? {} : { persona: personaId }),
    ...(resolvedPersona === undefined ? {} : { resolvedPersona }),
    ...(focus === undefined ? {} : { instruction: focus }),
    device: { name: device.name, preset: device.preset },
  });
  const run = resolveParticipant(participant, {
    persona: composed.persona,
    instructions: composed.instructions,
    evidenceAssignment: {
      mission,
      typing: composed.typing,
      ...(focus === undefined ? {} : { focus }),
    },
  });
  return {
    ...run,
    screenshotDir: participant.id,
    traceArtifactPath: `actors/${run.streamId}.json`,
  };
}

/** Thread the host-yielded lobby code into a follower's mission at runtime (external-public route).
 *  The code flows into the follower's join instruction; it is persisted only as the composed prompt
 *  the model reads (never a raw bundle field), and humanish scrubs the code from all narration. The
 *  follower joins through the real UI (a direct /lobby/CODE visit does not auto-join a non-member). */
export function withLobbyCodeMission(
  spec: DesktopParticipantRun,
  code: string,
): DesktopParticipantRun {
  // prose-check: model prompt (the participant model reads this, not a person)
  return {
    ...spec,
    instructions: `${spec.instructions}\n\nThe multiplayer lobby code is ${code}. On the home screen choose Join, enter this lobby code, enter your name, and submit to join the shared game (do not open a lobby URL directly — go through the Join flow).`,
  };
}

/** A follower blocked by an expired deadline or an ended host. It never opened a browser;
 * keep the actual reason rather than turning every upstream failure into a timeout. The skip
 * reason is a sentence in the form the computer-use skips use, since run lines and gaps print it. */
export function makeBlockedFollowerOutcome(
  spec: DesktopParticipantRun,
  reason: string,
  timedOut: boolean,
): ParticipantRunOutcome {
  return {
    spec,
    sessionError: `handoff barrier: ${reason}; this follower stopped before opening the app, so no turns were spent.`,
    killed: false,
    streamUrlPresent: false,
    screenshots: [],
    stateStepRecords: [],
    phaseRecords: [],
    warnings: [],
    noEngagement: true,
    selfReportedBlocker: false,
    harnessError: false,
    skippedReason: timedOut
      ? "skipped: the host did not reach a lobby within the handoff deadline; no desktop was created"
      : "skipped: the host ended before it reached a lobby; no desktop was created",
  };
}

/**
 * A live run publishes an in-progress bundle before its participants start, whether or not an
 * Observer is attached, and the participants' live traces rewrite it as they go, as on the
 * computer-use route. A run killed mid-way leaves that evidence on disk. The flush starts with the
 * first snapshot.
 */
export function startParticipantFlush(
  ctx: PlaneContext,
  live: LiveParticipants,
  bundle: RunBundle,
): void {
  live.flush = startLiveTraceFlush({
    bundle,
    participantRuns: ctx.actorSpecs,
    model: pricedModel(ctx.plan.brain),
    write: (snapshot) => ctx.run.writeSnapshot(snapshot),
  });
}

/**
 * The runtime stream URLs each participant reports to the live Observer. The Observer learns of a
 * stream before the caller's onStream runs.
 */
function participantStreams(
  onStream: SharedWorldRunInput["onStream"],
  live: LiveParticipants,
): NonNullable<SharedWorldRunInput["onStream"]> {
  return (event) => {
    if (event.type === "ready") live.streamUrls.push({ streamId: event.streamId, url: event.url });
    // Mark, never remove: the tile falls back to recorded evidence and says why.
    else
      for (const entry of live.streamUrls)
        if (entry.streamId === event.streamId) entry.ended = true;
    if (live.observer) attachObserverRuntimeStreamUrls(live.observer, live.streamUrls);
    return onStream?.(event);
  };
}

/**
 * The runner deps both planes give every participant. The `shared-app` subject keeps three things
 * out of every actor sandbox: the subject env names' values, the GitHub token, and clone
 * or local-tree provisioning. The committed subject.envValues still reach it, non-secret by parse.
 * `scrubKnownValues` is the plane's scrub: the external-public plane also scrubs the latched lobby
 * code. A plane calls this once per run, since the deps carry the run's one budget.
 */
export function participantRunDeps(
  ctx: PlaneContext,
  live: LiveParticipants,
  scrubKnownValues: (text: string) => string,
): DesktopParticipantDeps {
  const { config, plan } = ctx;
  return desktopParticipantDeps(
    {
      plan,
      // A local-agent brain runs each participant on the operator's signed-in agent, as on
      // computer use.
      brain: plan.brain,
      subject: {
        kind: "shared-app",
        ...(config.subject.serve?.url === undefined ? {} : { serveUrl: config.subject.serve.url }),
      },
      env: ctx.env,
      participantApiKey: ctx.participantApiKey,
      e2bApiKey: ctx.e2bApiKey,
      timeoutMs: ctx.timeoutMs,
      sandboxMs: ctx.timeoutMs + sandboxHeadroomMs(),
      participantCount: plan.plane.participants.length,
      artifactRoot: ctx.runPaths,
      studyCwd: ctx.cwd,
      redactScreenshots: ctx.redactScreenshots,
      scrubKnownValues,
      registerSecrets: (values) => ctx.run.secrets.add(values),
      // A session that throws returns no trace; the run still records that it started. Observed
      // URLs land in a shared-world bundle only as digests, so no session records its pages.
      runSession: (options) => {
        ctx.run.participantStarted();
        return ctx.runSession({ ...options, recordPages: false });
      },
      liveFlush: () => live.flush?.flush,
      onStream: participantStreams(ctx.input.onStream, live),
      // A participant visits the shared app and provisions no subject, so it reports no phase of
      // its own.
      reportSubjectPhase: defaultSubjectPhaseSink,
      seams: ctx.deps,
      prepareDesktop: ctx.input.prepareDesktop,
    },
    {
      receiving: ctx.receiving,
      // Concurrent participants are independent evidence: a requested-vs-verified screen
      // mismatch is recorded as separate facts + a warning instead of failing the participant's
      // device claim closed, so one participant's window-manager drift cannot abort the whole
      // live multi-actor world (the single-participant/fan-out routes keep fail-closed).
      screenMismatchPolicy: "record-evidence",
    },
  );
}

/**
 * Each participant's actor spec, with committed personas compiled in so each prompt carries real
 * behavioral directives. Evidence copies of the assignment, instructions and persona are
 * scrubbed of the run's known secret values.
 */
export async function buildParticipantSpecs(
  participants: readonly SharedWorldParticipant[],
  cwd: string,
  scrubKnownValues: (text: string) => string,
): Promise<DesktopParticipantRun[]> {
  // Only the personas the participants use: an actor.persona that every participant overrides
  // is never applied, so it is not read. Each is one the study names, so each needs its file.
  const personaResolution = await resolveCommittedPersonasForCwd(
    cwd,
    participants.map((participant) => participant.personaId),
  );
  const actorSpecs = participants.map((participant) =>
    buildActorSpec(participant, personaResolution.personas),
  );
  for (const spec of actorSpecs) {
    if (spec.evidenceAssignment)
      spec.evidenceAssignment = participantAssignment(spec.evidenceAssignment, scrubKnownValues);
    spec.evidenceInstructions = redactEncodedText(scrubKnownValues(spec.instructions));
    spec.persona = scrubPersonaBrief(spec.persona, scrubKnownValues);
  }
  return actorSpecs;
}
