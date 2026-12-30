import type { BrowserNetworkIndex } from "../../evidence/browser-network.js";
import type { RunDesktopRecording } from "../../evidence/desktop-recording-types.js";
import type { SubjectPhaseEvent } from "../../subject/steps.js";
import type { DesktopBrowserEvidence } from "../../substrates/e2b/desktop-browser.js";
import type { ActorPersonaRef } from "../../actors/contract.js";
import type { CuaLoopResult } from "../../actors/computer-use/loop.js";
import { participantAssignment } from "../../study/participant-assignment.js";
import { isLoopbackUrl } from "../../study/parse/subject.js";
import { redactEncodedText } from "../../evidence/encoded-text.js";
import {
  REVIEW_SCHEMA,
  bundleArtifacts,
  bundleHead,
  type BundleRun,
  type ReviewSummary,
  type RunBundle,
  type RunEvent,
  type RunFeedbackCandidate,
  type RunProviderResource,
  type RunSimulation,
  type RunSubjectProvenance,
  type RunTaskFunnel,
} from "../../run/bundle.js";
import { type RunDesktopFile, type RunDesktopGeometry, type RunStream } from "../../run/streams.js";
import {
  aggregateTaskFunnels,
  formatParticipantOutcomes,
  formatRunTaskFunnel,
  participantOutcomeDetails,
  participantSummary,
  withCuaReviewProvenance,
} from "../../run/outcomes.js";
import { participantCaption } from "../../run/participant-caption.js";
import { ranUntilClockEnd } from "../../actors/goal-source.js";
import {
  describeSubjectState,
  phaseEventIdSuffix,
  publicSafeAppUrlLabel,
  streakGaps,
  subjectProvenanceMessage,
} from "./bundle-parts.js";
import { participantFeedbackCandidates } from "./participant-feedback.js";
import { judgeParticipantRecords, type Verdict } from "../../run/judge.js";
import { buildRunCostSummary, type DesktopUsage } from "../../run/cost-summary.js";
import {
  participantEvent,
  participantIds,
  participantRecord,
  participantStream,
} from "../../run/participant-records.js";
import { subjectName } from "../../run/subject-name.js";
import { plural } from "../../run/text.js";
import type { HostSuspensionReading } from "../../run/host-suspension.js";

type SingleParticipantBundleArgs = Parameters<typeof buildSingleParticipantBundle>[0];

/** The one participant's record and stream ids: sim-001 and stream-001. */
const SINGLE = participantIds(0);

/** The participant's runner: a hosted E2B desktop, a local VM desktop, or the in-process route. */
function runnerSubstrate(args: SingleParticipantBundleArgs): RunFeedbackCandidate["substrate"] {
  return args.substrate ?? (args.desktopRoute === false ? "local-filesystem" : "e2b-desktop");
}

/** Where the participant's browser ran, as the bundle's summary and stream intent say it. */
function browserPlace(args: SingleParticipantBundleArgs): string {
  switch (runnerSubstrate(args)) {
    case "local-desktop":
      return "in a browser on a local VM";
    case "local-cdp":
      return "in a local Chromium browser over CDP";
    case "local-filesystem":
      return "in process, with no desktop";
    default:
      return "in a hosted desktop browser";
  }
}

/** Run-level cost estimate (advisory; omitted when nothing was priced and no sandbox ran). */
function runCost(args: SingleParticipantBundleArgs): ReturnType<typeof buildRunCostSummary> {
  return buildRunCostSummary({
    participants: args.session
      ? [
          {
            ...(args.participantId === undefined ? {} : { participantId: args.participantId }),
            trace: args.session.trace,
          },
        ]
      : [],
    desktopMinutes: args.desktopMinutes,
    ...(args.desktopUsage === undefined ? {} : { desktops: [args.desktopUsage] }),
  });
}

/** The participant's status, reason, last frame, geometry and screenshot mode, shared by its records. */
function participantView(args: SingleParticipantBundleArgs, publicAppUrl: string) {
  const ranUntil = args.session === undefined ? undefined : ranUntilClockEnd(args.session.trace);
  const judgment = judgeParticipantRecords([
    {
      ...(args.session === undefined
        ? {}
        : {
            status: args.session.status,
            completionReason: args.session.completionReason,
            reason: args.session.reason,
          }),
      ...(ranUntil === undefined ? {} : { ranUntil }),
      ...(args.sessionError === undefined ? {} : { sessionError: args.sessionError }),
      inProgress: args.inProgress === true,
      skipped: false,
      noEngagement: args.credibility?.noEngagement === true,
      selfReportedBlocker: args.credibility?.selfReportedBlocker === true,
      reportedFriction: args.credibility?.reportedFriction === true,
    },
  ]);
  const participant = judgment.participants[0]!;
  const { status, reason } = participant;
  const lastScreenshot = args.screenshots[args.screenshots.length - 1];
  const desktopGeometry =
    args.desktopRoute === false
      ? undefined
      : (args.desktopGeometry ?? {
          screen: { requested: { width: args.resolution[0], height: args.resolution[1] } },
        });

  // Claims match mechanism: every screenshot label names the
  // run's actual mode. The session trace is the evidence-of-record; the capture policy covers
  // frames written before a mid-session failure produced a trace.
  const traceScreenshotMode = args.session?.trace.redaction.screenshots;
  const screenshotMode: "raw" | "blurred" =
    traceScreenshotMode === "raw" || traceScreenshotMode === "blurred"
      ? traceScreenshotMode
      : (args.captureRedaction ?? "raw");
  return {
    publicAppUrl,
    /** How the participant's sentence and the summary name the subject. */
    subjectName: subjectName(publicAppUrl, args.subject),
    participant,
    tally: judgment.tally,
    status,
    reason,
    lastScreenshot,
    desktopGeometry,
    traceScreenshotMode,
    screenshotMode,
  };
}

type ParticipantView = ReturnType<typeof participantView>;

function singleSimulation(args: SingleParticipantBundleArgs, view: ParticipantView): RunSimulation {
  const { status, reason } = view;
  const name = participantCaption({
    id: args.participantId ?? "lane-01",
    personaId: args.persona.id,
  });
  return participantRecord(SINGLE, 1, {
    personaId: args.persona.id,
    scenarioId: `cua-${args.studyId}`,
    status,
    streamKind: "browser",
    mode: "browser-sim",
    progress: args.inProgress === true ? 20 : 100,
    currentStep: reason,
    summary: participantSummary(
      name,
      { name: "the app", place: browserPlace(args), target: view.subjectName },
      {
        trace: args.session?.trace,
        sessionError: args.sessionError,
        inProgress: args.inProgress === true,
      },
    ),
    startedAt: args.run.createdAt,
    updatedAt: args.run.createdAt,
  });
}

function singleStream(args: SingleParticipantBundleArgs, view: ParticipantView): RunStream {
  const { publicAppUrl, status, reason, lastScreenshot, desktopGeometry, screenshotMode } = view;
  const judged = args.session === undefined ? undefined : view.participant.judgedStatus;
  return participantStream(
    SINGLE,
    {
      ...(args.assignment === undefined
        ? {}
        : { assignment: participantAssignment(args.assignment) }),
      ...(args.actorType === undefined ? {} : { actorType: args.actorType }),
      ...(args.surface === undefined ? {} : { surface: args.surface }),
      ...(args.caseGroup === undefined ? {} : { caseGroup: args.caseGroup }),
      kind: "browser",
      label: participantCaption({
        id: args.participantId ?? "lane-01",
        personaId: args.persona.id,
        ...(args.isMobile === undefined
          ? {}
          : { device: { name: args.deviceName ?? "", preset: { isMobile: args.isMobile } } }),
      }),
      status,
      ...(judged === undefined ? {} : { judgedStatus: judged }),
      transport: "snapshot",
      updatedAt: args.run.createdAt,
      embed: lastScreenshot
        ? { kind: "screenshot", url: lastScreenshot, title: `Desktop (${screenshotMode})` }
        : { kind: "placeholder", title: "Desktop" },
      ...(desktopGeometry?.viewport === undefined
        ? {}
        : {
            viewport: {
              width: desktopGeometry.viewport.width,
              height: desktopGeometry.viewport.height,
              deviceScaleFactor: desktopGeometry.viewport.deviceScaleFactor,
              ...(args.isMobile === undefined ? {} : { isMobile: args.isMobile }),
            },
          }),
      ...(desktopGeometry === undefined ? {} : { desktopGeometry }),
      ...(args.desktopFiles === undefined ? {} : { desktopFiles: args.desktopFiles }),
      ...(args.timeZone === undefined ? {} : { timeZone: args.timeZone }),
      ...(args.recording === undefined ? {} : { recording: args.recording }),
      ...(args.network === undefined ? {} : { network: args.network }),
      ui: {
        route: publicAppUrl,
        intent: `Watch the computer-use actor drive the subject app ${browserPlace(args)}.`,
        state: reason,
        ...(args.session ? { actorStatus: args.session.status } : {}),
        ...(lastScreenshot ? { screenshotUrl: lastScreenshot } : {}),
      },
      // The seam this route exists to fill: the provider-neutral actor evidence projection.
      ...(args.session ? { actor: args.session.trace } : {}),
      artifacts: [
        { label: "run bundle", path: "run.json", kind: "bundle" as const },
        { label: "review", path: "review.md", kind: "review" as const },
        { label: "events", path: "events.ndjson", kind: "events" as const },
        ...(args.traceArtifactPath
          ? [{ label: "actor trace", path: args.traceArtifactPath, kind: "trace" as const }]
          : []),
        ...(args.commsArtifactPath
          ? [{ label: "comms thread", path: args.commsArtifactPath, kind: "log" as const }]
          : []),
        ...(args.recording
          ? [{ label: "desktop recording", path: args.recording.path, kind: "recording" as const }]
          : []),
        ...(args.network?.path === undefined
          ? []
          : [{ label: "network log", path: args.network.path, kind: "log" as const }]),
        ...args.screenshots.map((screenshot, index) => ({
          label: `screenshot ${String(index + 1).padStart(2, "0")} (${screenshotMode})`,
          path: screenshot,
          kind: "screenshot" as const,
        })),
      ],
    },
    args.participantId ?? "lane-01",
  );
}

function singleEvents(args: SingleParticipantBundleArgs, view: ParticipantView): RunEvent[] {
  const { publicAppUrl, desktopGeometry } = view;
  const { subject } = args;
  // The session event's type names how the session ended; its level and words say what the run
  // counts the participant as.
  const counted = view.participant.judgedStatus ?? args.session?.status;
  const events: RunEvent[] = [
    {
      id: "event-000-created",
      at: args.run.createdAt,
      level: "info",
      type: "cua-lab.run.created",
      message: `Created a computer-use run for ${args.studyId} (actor ${args.actorId}).`,
    },
    subject.source === "clone" || subject.source === "local-tree"
      ? participantEvent(SINGLE, {
          id: "event-001-subject",
          at: args.run.createdAt,
          level: "info" as const,
          type: "cua-lab.subject.provenance",
          // Claim "cloned/packed and served" only when it actually happened.
          message: `${subjectProvenanceMessage(subject, publicAppUrl, args.dryRun, args.session !== undefined)} (subject env names: ${subject.envNames !== undefined && subject.envNames.length > 0 ? subject.envNames.join(", ") : "none"}; values never persisted); state: ${describeSubjectState(subject.state, args.dryRun)}.`,
        })
      : participantEvent(SINGLE, {
          id: "event-001-subject",
          at: args.run.createdAt,
          level: "info" as const,
          type: "cua-lab.subject.declared",
          // Declare what the subject was, including the absence of a pin. A desktop-cli product
          // is named, since it has no URL. A local-app / in-process subject is an already-running
          // local dev server the caller provisioned; it cannot be commit-pinned, so its provenance
          // is unpinned and no E2B desktop was created. A loopback app-url entry runs inside the
          // desktop sandbox, or, on the local VM, reaches the host's loopback from the VM's
          // browser. A public one is opened from the browser there.
          message:
            subject.source === "desktop-cli"
              ? `Subject product declared: ${subject.product}, used from a terminal window inside the desktop sandbox.`
              : args.entryKind === "local-app"
                ? `Subject app declared at ${publicAppUrl}: a running local dev server driven in this process, with no clone and no E2B desktop. Provenance: provided by the caller and unpinned, because a running dev server has no commit to pin.`
                : !isLoopbackUrl(args.appUrl)
                  ? runnerSubstrate(args) === "local-cdp"
                    ? `Subject app declared at ${publicAppUrl} (opened in a local Chromium browser over CDP).`
                    : `Subject app declared at ${publicAppUrl} (opened from a browser in the ${runnerSubstrate(args) === "local-desktop" ? "local VM" : "desktop sandbox"}).`
                  : runnerSubstrate(args) === "local-desktop"
                    ? `Subject app declared at ${publicAppUrl} (the host's loopback, opened from a browser on a local VM).`
                    : runnerSubstrate(args) === "local-cdp"
                      ? `Subject app declared at ${publicAppUrl} (loopback, opened in a local Chromium browser over CDP).`
                      : `Subject app declared at ${publicAppUrl} (loopback inside the desktop sandbox).`,
        }),
    args.session
      ? participantEvent(SINGLE, {
          id: "event-002-session",
          at: args.run.createdAt,
          level: counted === "passed" ? "info" : "warn",
          type: `cua-lab.session.${args.session.completionReason}`,
          message: `${counted}: ${args.session.reason}`,
        })
      : args.inProgress === true
        ? participantEvent(SINGLE, {
            id: "event-002-running",
            at: args.run.createdAt,
            level: "info" as const,
            type: "cua-lab.session.running",
            message:
              "Live computer-use session is running; terminal evidence has not been written yet.",
          })
        : args.sessionError !== undefined
          ? participantEvent(SINGLE, {
              id: "event-002-session",
              at: args.run.createdAt,
              level: "error" as const,
              type: "cua-lab.session.error",
              message: args.sessionError,
            })
          : participantEvent(SINGLE, {
              id: "event-002-contract",
              at: args.run.createdAt,
              level: "info" as const,
              type: "cua-lab.contract.ready",
              message: "Dry-run bundle ready; switch mode to live for a real desktop session.",
            }),
  ];
  const record = (event: Omit<RunEvent, "simId" | "streamId">) =>
    events.push(participantEvent(SINGLE, event));

  // Persisted phase trail (real boot timing, not just a coarse provenance sentence): one
  // RunEvent per completed phase boundary (started events never persist here; they carry no
  // durationMs). ok:false phases warn rather than error, since the failing phase's own thrown
  // error already becomes the terminal cua-lab.session.error event above.
  let phaseEventSeq = 3;
  for (const phase of args.phaseEvents ?? []) {
    record({
      id: `event-${String(phaseEventSeq++).padStart(3, "0")}-phase-${phaseEventIdSuffix(phase.type)}`,
      at: phase.at,
      level: phase.ok === false ? "warn" : "info",
      type: phase.type,
      message:
        phase.durationMs === undefined ? phase.message : `${phase.message} (${phase.durationMs}ms)`,
    });
  }
  for (const warning of desktopGeometry?.warnings ?? []) {
    record({
      id: `event-${String(phaseEventSeq++).padStart(3, "0")}-geometry-warning`,
      at: args.run.createdAt,
      level: "warn",
      type: "cua-lab.geometry.warning",
      message: warning,
    });
  }
  return events;
}

/**
 * The run's summary in plain sentences. A finished session gives the outcome with its denominator
 * of one, any reason the harness did not count a pass, and how the session ended. The single
 * participant has no gap line, so the summary carries the reason.
 */
function singleSummary(
  args: SingleParticipantBundleArgs,
  view: ParticipantView,
  stream: RunStream,
  facts: { tasks?: RunTaskFunnel; credibilityNote?: string },
): string {
  if (args.inProgress === true) {
    return "1 participant is using the app. The run is still going, so nothing here is final.";
  }
  if (args.dryRun) {
    return `Dry run: 1 participant would use ${view.subjectName}. Nothing was launched and $0 was spent.`;
  }
  if (args.session === undefined) {
    return args.sessionError === undefined
      ? `1 participant was planned against ${view.subjectName}, but no session ran.`
      : `1 participant was planned, but the run failed before their session finished: ${view.reason}`;
  }
  // Read from the stream as withCuaReviewProvenance and the Observer read it, under the status
  // the tally counted.
  const outcomes = formatParticipantOutcomes(view.tally, participantOutcomeDetails([stream]));
  return [
    `1 participant took part: ${outcomes}.`,
    facts.tasks === undefined ? undefined : `Tasks: ${formatRunTaskFunnel(facts.tasks)}.`,
    facts.credibilityNote,
    `How it ended: ${view.reason}`,
  ]
    .filter((sentence) => sentence !== undefined)
    .join(" ");
}

function singleReview(
  args: SingleParticipantBundleArgs,
  view: ParticipantView,
  stream: RunStream,
): ReviewSummary {
  // A funnel with a denominator of one is still the funnel, and its absence stays recorded: no
  // declared protocol (or a dry run) means no `tasks` field, never an empty one.
  const singleRunTasks =
    args.inProgress !== true && args.session?.trace.taskFunnel !== undefined
      ? aggregateTaskFunnels([args.session.trace.taskFunnel])
      : undefined;
  const credibilityNote =
    args.inProgress === true || args.session?.status !== "passed"
      ? undefined
      : args.credibility?.noEngagement === true
        ? "Not counted as a pass: the participant took no actions and said nothing."
        : args.credibility?.selfReportedBlocker === true
          ? "Not counted as a pass: the participant's final message described a blocker."
          : undefined;
  const review: ReviewSummary = withCuaReviewProvenance(
    {
      schema: REVIEW_SCHEMA,
      verdict: args.verdict,
      // One participant is still a study with a denominator of one, and saying so keeps a
      // single-participant result from being read as though it generalized.
      ...(args.session !== undefined && args.inProgress !== true
        ? {
            participants: view.tally,
          }
        : {}),
      ...(singleRunTasks === undefined ? {} : { tasks: singleRunTasks }),
      // A host suspension comes first: it may explain everything after it. An account out of
      // credits comes next: it explains why the session stopped.
      summary: `${args.hostSuspension === undefined ? "" : `${args.hostSuspension.summary} `}${args.outOfCredits === undefined ? "" : `${args.outOfCredits} `}${singleSummary(
        args,
        view,
        stream,
        {
          ...(singleRunTasks === undefined ? {} : { tasks: singleRunTasks }),
          ...(credibilityNote === undefined ? {} : { credibilityNote }),
        },
      )}`,
      gaps:
        args.session || args.sessionError !== undefined
          ? streakGaps(args.participantId ?? "lane-01", args.session)
          : args.inProgress === true
            ? ["Live desktop session is still running."]
            : ["Live desktop session not yet run (dry run only)."],
    },
    [stream],
  );
  return review;
}

/**
 * The bundle of a single-participant run: one participant and no rerun. buildCuaRunBundle
 * (bundle.ts) maps the run's base and state into these arguments.
 */
export function buildSingleParticipantBundle(args: {
  /** The run's verdict, from the judge. */
  verdict: Verdict;
  realEmail?: boolean;
  /** The run this bundle belongs to; the bundle head reads its id, mode, start and study. */
  run: BundleRun;
  actorId: string;
  appUrl: string;
  /** The participant's plan id, saved as the stream's laneId ("lane-01" when absent). */
  participantId?: string;
  actorType?: string;
  surface?: string;
  caseGroup?: string;
  dryRun: boolean;
  studyId: string;
  studyTitle?: string;
  mission: string;
  assignment?: RunStream["assignment"];
  persona: ActorPersonaRef;
  resolution: [number, number];
  /** The device preset's name; the caption names a tablet. */
  deviceName?: string;
  /** False only for the custom in-process route, which has no hosted screen/window to claim. */
  desktopRoute?: boolean;
  /** The participant's runner; see runnerSubstrate for the default. */
  substrate?: RunFeedbackCandidate["substrate"];
  /** Runtime screen/window/viewport evidence. `viewport` inside this object must be measured. */
  desktopGeometry?: RunDesktopGeometry;
  recording?: RunDesktopRecording;
  /** The participant's browser network log index, when its study set execution.network. */
  network?: BrowserNetworkIndex;
  /** participants[].files confirmed on the participant's desktop. */
  desktopFiles?: RunDesktopFile[];
  /** The participant's time zone, which its turns and its hosted browser used. */
  timeZone?: string;
  /** Device-preset touch metadata echoed on the measured stream viewport (a prompt signal on
   *  this route, never a rendered claim); the measured width/height/DPR stay authoritative. */
  isMobile?: boolean;
  screenshots: string[];
  /** Relative run-dir path of the digest-only comms-thread evidence artifact (humanish.comms-thread.v1),
   *  when a comms study captured mail; registered as a "log" stream artifact. */
  commsArtifactPath?: string;
  /**
   * Capture-time screenshot policy ("blurred" when policies.redactScreenshots, else "raw").
   * When a session ran, its trace's `redaction.screenshots` is the evidence-of-record and
   * wins; this fallback labels the frames written before a mid-session failure
   * (no trace exists to testify then). Defaults to "raw", the engine default.
   */
  captureRedaction?: "raw" | "blurred";
  session?: CuaLoopResult;
  sessionError?: string;
  /**
   * The route's own credibility read of a goal_satisfied session. The actor's status is
   * evidence of what it claimed; whether the harness counts the claim is decided by the route
   * (zero engagement, a final message that describes a blocker). The review has to say the same
   * thing the participant's exit code says, or the durable bundle reports a participant reaching the
   * goal on a run the harness refused to count.
   */
  credibility?: { noEngagement: boolean; selfReportedBlocker: boolean; reportedFriction: boolean };
  source: RunBundle["source"];
  /** The subject as subject-projection.ts projects it (names and digests only, never values or
   * command text): run.json records it as `subject`, and the subject event describes it. */
  subject: RunSubjectProvenance;
  /**
   * Entry kind for the non-clone subject.declared event, which declares what the subject
   * was. "local-app": an already-running local dev server driven in-process, un-pinnable, and
   * declared as caller-provisioned/unpinned with no E2B. Absent: a plain app-url entry.
   */
  entryKind?: "local-app";
  /** The custom E2B desktop template (image) this participant launched on, when configured (provenance). */
  desktopTemplate?: string;
  /** The configured browser choice and the command that opened, when explicitly configured. */
  desktopBrowser?: DesktopBrowserEvidence;
  traceArtifactPath?: string;
  providerResources?: RunProviderResource[];
  inProgress?: boolean;
  /** Completed subject-phase records (clone/upload/extract/install/build/ready/state groups)
   *  to fold into bundle.events, so run.json carries real phase timing after the fact. */
  phaseEvents?: SubjectPhaseEvent[];
  /** Host-side E2B desktop billed span for this participant, in minutes (from ParticipantRunOutcome
   *  desktopDurationMs). Absent when no sandbox ran (in-process/dry-run) → no desktop cost line. */
  desktopMinutes?: number;
  desktopUsage?: DesktopUsage;
  /** The run's host suspensions and the failure they likely caused. */
  hostSuspension?: HostSuspensionReading;
  /** The sentences on an account that ran out of credits (outOfCreditsSummary). */
  outOfCredits?: string;
}): RunBundle {
  const publicAppUrl = publicSafeAppUrlLabel(args.appUrl);
  const cost = runCost(args);
  const view = participantView(args, publicAppUrl);
  const { traceScreenshotMode, screenshotMode } = view;
  const simulation = singleSimulation(args, view);
  const stream = singleStream(args, view);
  const events = singleEvents(args, view);
  const review = singleReview(args, view, stream);

  return {
    ...bundleHead(args.run, {
      ...(args.realEmail && !args.dryRun
        ? { publication: { restrictions: ["real-communications"] as ["real-communications"] } }
        : {}),
      participants: 1,
      source: args.source,
    }),
    persona: {
      id: args.persona.id,
      name: `Computer-use operator (${args.persona.id})`,
      source: `study:${args.studyId}`,
      sourceDigest: args.persona.promptDigest,
    },
    scenario: {
      id: `cua-${args.studyId}`,
      title: args.studyTitle ?? `Computer-use run: ${args.studyId}`,
      goal: redactEncodedText(args.mission),
      source: `study:${args.studyId}`,
      sourceDigest: args.persona.promptDigest,
    },
    lifecycle: [
      {
        at: args.run.createdAt,
        event: "cua-lab.run.created",
        message: `Created a computer-use run with one participant in a desktop browser (actor ${args.actorId}).`,
      },
    ],
    simulations: [simulation],
    streams: [stream],
    events,
    redaction: {
      status: "passed",
      notes:
        traceScreenshotMode === "raw"
          ? "Typed text is recorded as its length only, and reasoning and messages pass through text redaction. Screenshots are unblurred and kept for local use; they are not redacted for publishing. Set policies.redactScreenshots: true to blur screenshots in a bundle you plan to share."
          : traceScreenshotMode === "blurred"
            ? "Typed text recorded as length only and reasoning/messages pass through text redaction. Screenshots are blurred at capture (policies.redactScreenshots: true) for a share-as-is bundle."
            : args.screenshots.length > 0
              ? `Session ended before a trace was recorded; ${plural(args.screenshots.length, "already-written frame")} ${args.screenshots.length === 1 ? "follows" : "follow"} the capture policy (${screenshotMode}). Typed text is recorded as length only and reasoning/messages pass through text redaction.`
              : "No screenshots captured. Typed text is recorded as length only and reasoning/messages pass through text redaction whenever a session runs.",
    },
    artifacts: bundleArtifacts(),
    review,
    // What the participant reported, when it reported anything. Dry-run and in-progress
    // bundles carry none: there is no participant yet to quote.
    feedbackCandidates:
      args.dryRun || args.inProgress === true
        ? []
        : participantFeedbackCandidates({
            runId: args.run.runId,
            scenarioId: `cua-${args.studyId}`,
            adapterId: args.studyId,
            substrate: runnerSubstrate(args),
            participants: [
              {
                participantId: args.participantId ?? "lane-01",
                streamId: SINGLE.streamId,
                personaId: args.persona.id,
                goal: redactEncodedText(args.mission),
                ...(args.session === undefined ? {} : { session: args.session }),
                ...(args.traceArtifactPath === undefined
                  ? {}
                  : { traceArtifactPath: args.traceArtifactPath }),
                screenshots: args.screenshots,
                ...(args.commsArtifactPath === undefined
                  ? {}
                  : { commsArtifactPath: args.commsArtifactPath }),
              },
            ],
          }),
    // Custom desktop image provenance (omitted on the stock-template default → byte-stable).
    ...(args.desktopTemplate === undefined ? {} : { desktopTemplate: args.desktopTemplate }),
    ...(args.desktopBrowser === undefined ? {} : { desktopBrowser: args.desktopBrowser }),
    ...(args.providerResources === undefined || args.providerResources.length === 0
      ? {}
      : { providerResources: args.providerResources }),
    subject: args.subject,
    ...(cost === undefined ? {} : { cost }),
  };
}
