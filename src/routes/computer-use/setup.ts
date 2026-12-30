// The computer-use run's setup: resolve the project and route, plan the participants, make the
// live checks that need no sandbox, pack a local tree, then start the run and build the
// participant deps and bundle base that the participants and the finish share.

import { realpath } from "node:fs/promises";
import path from "node:path";
import { type RunScope } from "../../run/run.js";
import type { RefusedStudy } from "../../run/route-shell.js";
import { externalInboxUrl } from "../../comms/sandbox-catch.js";
import { externalRunEmail } from "../../comms/external-evidence.js";
import { redactText, toErrorMessage } from "../../evidence/redaction.js";
import { RunSecrets } from "../../run/secrets.js";
import { participantKeys } from "../../actors/computer-use/providers.js";
import type { CuaActorDescriptor } from "../../actors/registry.js";
import type { StudyCommsEmail, StudyCommsExternal, StudyConfig } from "../../study/types.js";
import { type RunRerunLineage, type RunSubjectProvenance } from "../../run/bundle.js";
import {
  assertPreparedSelectedOutputDirectory,
  prepareContainedOutputDirectory,
  prepareSelectedOutputDirectory,
} from "../../run/contained-output.js";
import { type LocalTreeArchive } from "../../subject/local-tree-archive.js";
import { renderCuaReviewMarkdown } from "./bundle.js";
import {
  emitPreflightPlan,
  compileParticipantPersonas,
  loadCuaParticipants,
  sanitizeParticipantRuns,
} from "./participant-runs.js";
import { desktopParticipantDeps } from "./participant-deps.js";
import { liveCuaRejection } from "./preflight.js";
import { cuaDescriptorOf, declaredAppUrl, plannedAppUrl, type ComputerUseRefusal } from "./plan.js";
import type { ComputerUsePlan } from "../../study/plan-types.js";
import { trackRuntimeStreams, type LiveTraceFlush } from "./live-flush.js";
import { phaseEvent, planEvent } from "../../study/run-study-events.js";
import { defaultSubjectPhaseSink } from "../../subject/steps.js";
import { type CuaRunBundleBase } from "./bundle.js";
import { packRunLocalTree } from "./local-tree-pack.js";
import { projectParticipantSubjects } from "./subject-projection.js";
import {
  type CuaActorStudyErrorCode,
  type CuaActorStudyResult,
  type CuaParticipantDeps,
  type CuaParticipantPlan,
  type DesktopParticipantRun,
  type ComputerUseRunInput,
  participantSubjectEnv,
} from "./types.js";
import { capacityShortfall } from "../../substrates/local/capacity.js";
import { computerUseParticipants } from "../../study/plan-participants.js";
import { readDesktopFiles } from "../../study/desktop-files.js";
import { refusedResult } from "../../run/study-result.js";

/** The physical project, bound before any caller hook runs. */
async function bindProject(cwd: string) {
  // Capture the physical project before reading or invoking any caller hook. A supported
  // symlink cwd remains valid, but retargeting that alias from a hook cannot redirect source
  // reads, local-tree packing, managed run storage, or Observer output into another project.
  const physicalCwd = await realpath(path.resolve(cwd));
  return prepareSelectedOutputDirectory(path.dirname(physicalCwd), physicalCwd);
}

/**
 * The envelope of a refusal the plan left for after the cwd checks. The participant cap and
 * in-process fan-out refusals come after the committed personas are read, so a persona-file error still wins.
 */
export async function refuseCuaStudy(
  options: ComputerUseRunInput & RefusedStudy,
  refusal: ComputerUseRefusal,
): Promise<CuaActorStudyResult> {
  const { config, dryRun } = options;
  const projectRoot = await bindProject(options.cwd);
  // The committed personas are read before the refusal returns, so a persona-file error wins.
  if (refusal.stage === "after-personas")
    await compileParticipantPersonas(
      projectRoot,
      computerUseParticipants(config).map((participant) => participant.personaId),
    );
  return refusedResult(
    "computer-use",
    {
      studyId: config.id,
      cwd: projectRoot.physicalPath,
      error: { code: refusal.code, message: refusal.message },
    },
    {
      actor: refusal.actor ?? config.actor?.type ?? "",
      appUrl: declaredAppUrl(config),
      dryRun,
      runId: options.runId ?? "not-created",
      lanes: [],
    },
  );
}

export type AdmittedCuaRun = Extract<
  Awaited<ReturnType<typeof admitCuaRun>>,
  { ok: true }
>["admitted"];
type StartedRun = Extract<Awaited<ReturnType<RunScope["startRun"]>>, { ok: true }>["run"];

/** What runStudyParticipants and finishCuaRun both read. */
export interface CuaRunSetup {
  plan: ComputerUsePlan;
  input: ComputerUseRunInput;
  /** The physical project root. */
  cwd: string;
  descriptor: CuaActorDescriptor;
  run: StartedRun;
  streams: ReturnType<typeof trackRuntimeStreams>;
  participantRuns: DesktopParticipantRun[];
  participantPlan: CuaParticipantPlan;
  bundleBase: CuaRunBundleBase;
}

/** What only runStudyParticipants reads. */
export interface CuaParticipantsSetup {
  env: Record<string, string | undefined>;
  deps: Omit<CuaParticipantDeps, "signalReady">;
  /** Filled by runStudyParticipants on a live run; deps.onTrace reads it. */
  liveTrace: { flush?: LiveTraceFlush["flush"]; stop?: LiveTraceFlush["stop"] };
  /** The operator-hosted inbox on the app-url route, when declared. */
  externalComms: { config: StudyCommsExternal; email: StudyCommsEmail } | undefined;
  /** The subjects of the in-progress bundle, written before any participant starts. */
  inProgress: {
    subjects: RunSubjectProvenance[];
    aggregateSubject: RunSubjectProvenance;
  };
  /** The refusal envelope, for a run that stops before its bundle. */
  fail: (code: CuaActorStudyErrorCode, message: string, actorLabel?: string) => CuaActorStudyResult;
}

/** What only finishCuaRun reads besides the participants' outcomes. */
export interface CuaFinishFacts {
  rerunLineage: RunRerunLineage | undefined;
  subjectArgs: Omit<Parameters<typeof projectParticipantSubjects>[0], "outcomes" | "dryRun">;
}

type PreparedCuaRun =
  | { ok: false; result: CuaActorStudyResult }
  | { ok: true; setup: CuaRunSetup; participants: CuaParticipantsSetup; finish: CuaFinishFacts };

/**
 * Everything before the run starts: the physical project, the route, the participant plan and
 * preflight, the key and subject-env scrubber, the live checks that need no sandbox, and the
 * local-tree archive. These read files, env and the network, which planStudy does not. Returns the
 * refusal, or what startCuaRun reads.
 */
export async function admitCuaRun(
  plan: ComputerUsePlan,
  input: ComputerUseRunInput,
  config: StudyConfig,
) {
  const { dryRun } = plan;
  const projectRoot = await bindProject(input.cwd);
  const cwd = projectRoot.physicalPath;
  const seams = input.deps ?? {};
  const streams = trackRuntimeStreams(input.onStream);
  const env: Record<string, string | undefined> = input.env ?? process.env;

  const { subject, desktop } = plan.runner;
  const inProcess = desktop === "in-process";
  const appUrl = plannedAppUrl(subject);
  const subjectEnvNames = [...participantSubjectEnv(subject)];

  const fail = (
    code: CuaActorStudyErrorCode,
    message: string,
    actorLabel?: string,
  ): CuaActorStudyResult =>
    refusedResult(
      "computer-use",
      { studyId: plan.studyId, cwd, error: { code, message } },
      {
        actor: actorLabel ?? plan.actor,
        appUrl,
        dryRun,
        runId: input.runId ?? "not-created",
        lanes: [],
      },
    );
  const refuse = (...args: Parameters<typeof fail>) => ({
    ok: false as const,
    result: fail(...args),
  });

  // runStudyWith's `localVm` supplies the desktop of a local or local-cdp app-url study; a direct
  // route call or an in-process executor on the same study has none. It reads the declared source,
  // as the planner did: a library config the parser never saw can plan to an app-url subject from
  // another source.
  if (
    config.subject.source === "app-url" &&
    (config.execution?.target === "local" || config.execution?.target === "local-cdp") &&
    input.localVm === undefined
  )
    return refuse(
      "HUMANISH_COMPUTER_USE_LOCAL_DESKTOP_MISSING",
      config.execution.target === "local-cdp"
        ? "An app-url study with execution.target: local-cdp needs a local CDP desktop. runStudy starts one; a direct route call or an in-process executor does not."
        : "An app-url study with execution.target: local needs a local desktop. runStudy starts one; a direct route call or an in-process executor does not.",
    );

  const descriptor = cuaDescriptorOf(plan.actor);
  const baseRunSession = seams.runSession ?? descriptor.runSession;
  // A local VM study's sessions abort on its signal.
  const localVmSignal = input.localVm?.signal;
  const runSession: typeof baseRunSession =
    localVmSignal === undefined
      ? baseRunSession
      : (options) => baseRunSession({ ...options, signal: localVmSignal });
  // Adopter-hosted comms plane on the app-url route: humanish provisions no subject here,
  // so it cannot host a catch. The operator runs one, and humanish still does every other part
  // of the funnel: tells each persona its address and inbox URL, drains the catch over HTTP after
  // the participants, and writes the same digest-only evidence. Declaring `external` previously did
  // nothing on this route (or on any other) while its docs said otherwise.
  const comms = plan.residual.comms;
  const externalCommsConfig =
    subject.kind !== "clone" && subject.kind !== "local-tree" && !inProcess
      ? comms?.email?.external
      : undefined;
  const externalCommsEmail = externalCommsConfig ? comms?.email : undefined;

  const participants = await loadCuaParticipants({ plan, cwd, projectRoot });
  if (!participants.ok) {
    return refuse(participants.code, participants.message, descriptor.id);
  }
  const { participantRuns, participantPlan, rerunLineage } = participants;
  const participantCount = participantRuns.length;

  // Pre-flight plan: before any sandbox or provider call (dry-run and live). onEvent gets it for
  // every N; the stderr table prints for fan-out (N>1) so single-participant runs stay as quiet as they
  // always were.
  if (participantCount > 1) {
    emitPreflightPlan(participantPlan, plan.studyId);
  }
  input.emit?.(planEvent(participantPlan));
  await assertPreparedSelectedOutputDirectory(projectRoot);

  // Read keys once into locals (names only; values never logged or persisted).
  const { brain } = plan.runner;
  const participantApiKey = brain.kind === "provider-key" ? participantKeys(env)[brain.vendor] : "";
  const e2bApiKey = env.E2B_API_KEY?.trim() ?? "";

  // Every known key and subject value, scrubbed literally, in dry and in-process runs too.
  const secrets = new RunSecrets([e2bApiKey, ...otherValues(env, subjectEnvNames)]);
  sanitizeParticipantRuns(participantRuns, secrets.scrub);
  const desktopFiles = await readStudyDesktopFiles(input.cwd, plan, participantRuns, secrets.scrub);
  if (!desktopFiles.ok)
    return refuse(
      "HUMANISH_COMPUTER_USE_DESKTOP_FILES_INVALID",
      desktopFiles.message,
      descriptor.id,
    );

  const redactRepoLabel =
    plan.residual.policies?.redactRepos ?? subjectEnvNames.includes("GITHUB_TOKEN");
  const publicRepo =
    subject.kind === "clone" ? (redactRepoLabel ? "repo-01" : subject.repo) : undefined;

  // Key-gating is route-aware: the in-process route uses the caller's own model + executor, and
  // the local-agent route uses a CLI the operator has already signed in to.
  if (!dryRun && !inProcess) {
    const rejection = await liveCuaRejection({
      caps: plan.caps,
      brain: plan.runner.brain,
      env,
      requirements: plan.requirements,
      externalCommsConfig,
      requestedBrowser: plan.residual.execution?.desktop?.browser,
    });
    if (rejection) return refuse(rejection.code, rejection.message, descriptor.id);
    const shortfall = await localCapacityShortfall(input.localVm, participantPlan.concurrency);
    if (shortfall !== undefined && "refusal" in shortfall)
      return refuse(
        "HUMANISH_COMPUTER_USE_LOCAL_CAPACITY_EXCEEDED",
        shortfall.refusal,
        descriptor.id,
      );
    if (shortfall !== undefined) process.stderr.write(`warning: ${shortfall.warning}\n`);
  }

  // Pack the working tree once per run, on the host, before any sandbox or provider call: every
  // fan-out participant below uploads this same archive, so one archiveSha256 describes every
  // participant's digest. Dry-run packs nothing (no fs side effects; the contract bundle carries no
  // archiveSha256). A packing failure fails the run closed here, before any sandbox is
  // created and before the run directory exists.
  let localTreeArchive: LocalTreeArchive | undefined;
  let localTreeArchiveBuffer: ArrayBuffer | undefined;
  if (subject.kind === "local-tree" && !dryRun) {
    try {
      const packed = await packRunLocalTree(seams, plan.residual, cwd);
      localTreeArchive = packed.archive;
      localTreeArchiveBuffer = packed.buffer;
    } catch (error) {
      return refuse(
        "HUMANISH_COMPUTER_USE_SUBJECT_INVALID",
        `local-tree packing failed: ${redactText(secrets.scrub(toErrorMessage(error)))}`,
        descriptor.id,
      );
    }
  }

  return {
    ok: true as const,
    admitted: {
      config,
      dryRun,
      cwd,
      seams,
      streams,
      env,
      appUrl,
      fail,
      refuse,
      descriptor,
      runSession,
      externalCommsConfig,
      externalCommsEmail,
      participantRuns,
      participantPlan,
      rerunLineage,
      participantCount,
      participantApiKey,
      e2bApiKey,
      secrets,
      publicRepo,
      localTreeArchive,
      localTreeArchiveBuffer,
      desktopFiles: desktopFiles.files,
    },
  };
}

/**
 * Each participant's files, read on dry runs too so a bad file is named before a live run. Paths
 * are relative to the folder that holds the study file; a library caller's config comes from no
 * file, so its paths are relative to the project. An `as` that holds a value `scrub` removes, such
 * as a key from the environment, is refused: the run records `as`, and redacting it would record a
 * different path.
 */
async function readStudyDesktopFiles(
  cwd: string,
  plan: ComputerUsePlan,
  participantRuns: readonly DesktopParticipantRun[],
  scrub: (text: string) => string,
): ReturnType<typeof readDesktopFiles> {
  const folder =
    plan.study?.path === undefined
      ? path.resolve(cwd)
      : path.dirname(path.resolve(cwd, plan.study.path));
  const read = await readDesktopFiles(
    folder,
    participantRuns.map((run) => run.planned),
  );
  if (!read.ok) return read;
  const named = [...read.files].find(([, files]) =>
    files.some((file) => scrub(file.as) !== file.as),
  );
  return named === undefined
    ? read
    : {
        ok: false,
        message: `Participant ${named[0]}'s files name an as path that holds a key or another value from this run's environment, which the run would record. Rename the file.`,
      };
}

/**
 * Whether a local study's desktops at once fit the local runtime. Read before any desktop: a
 * desktop past the VM's memory is killed mid-session, after its participant has spent.
 */
async function localCapacityShortfall(
  localVm: ComputerUseRunInput["localVm"],
  desktops: number,
): Promise<ReturnType<typeof capacityShortfall>> {
  const capacity = await localVm?.capacity?.();
  return capacity === undefined ? undefined : capacityShortfall(capacity, desktops);
}

/** Starts the run and builds what the participants and the finish read: the deps and the bundle base. */
export async function startCuaRun(
  plan: ComputerUsePlan,
  input: ComputerUseRunInput,
  admitted: AdmittedCuaRun,
  scope: RunScope,
): Promise<PreparedCuaRun> {
  const { cwd, descriptor, participantRuns, participantPlan, publicRepo } = admitted;
  const { appUrl } = admitted;
  // The run's status record exists from here on, so anything watching the runs directory can
  // tell which study this is and that it is alive. The fail-closed returns below leave it
  // interrupted with no outcome when the scope closes; a killed process leaves it stale.
  const started = await scope.startRun(plan, input, {
    cwd,
    prefix: "cua",
    renderReview: renderCuaReviewMarkdown,
    secrets: admitted.secrets,
  });
  if (!started.ok) return admitted.refuse(started.code, started.message, descriptor.id);
  const { run } = started;
  // An adopter-hosted catch's filled addresses depend on the run id, so they are filled here.
  const runAdmitted: AdmittedCuaRun = {
    ...admitted,
    externalCommsEmail:
      admitted.externalCommsEmail === undefined
        ? undefined
        : externalRunEmail(
            admitted.externalCommsEmail,
            participantRuns.map((participant) => participant.planned.id),
            run.runId,
          ),
  };
  const { paths: runPaths, source } = run;
  const redactScreenshots = plan.residual.policies?.redactScreenshots === true;

  await prepareContainedOutputDirectory(runPaths, "screenshots");

  // Live-trace flush seam: runStudyParticipants fills it when a live run has an in-progress bundle
  // to grow; participants call it through deps.onTrace. It exists before deps so deps can reference it as
  // a stable indirection.
  const liveTrace: { flush?: LiveTraceFlush["flush"]; stop?: LiveTraceFlush["stop"] } = {};
  const deps = cuaParticipantDeps(plan, input, runAdmitted, {
    runPaths,
    redactScreenshots,
    liveTrace,
  });

  const subjectArgs = {
    plan,
    ...(publicRepo === undefined ? {} : { publicRepo }),
    ...(admitted.localTreeArchive === undefined
      ? {}
      : { localTreeArchive: admitted.localTreeArchive }),
    runs: participantRuns,
  };
  const inProgressSubjects = projectParticipantSubjects({
    ...subjectArgs,
    outcomes: undefined,
    dryRun: false,
  });
  const inProgressAggregateSubject = inProgressSubjects[0]!;

  const bundleBase: CuaRunBundleBase = {
    run,
    participantRuns,
    descriptor,
    appUrl,
    plan,
    source,
    participantPlan,
    ...(admitted.rerunLineage === undefined ? {} : { rerun: admitted.rerunLineage }),
    redactScreenshots,
    ...(publicRepo === undefined ? {} : { publicRepo }),
  };

  const { externalCommsConfig, externalCommsEmail } = runAdmitted;
  return {
    ok: true as const,
    setup: {
      plan,
      input,
      cwd,
      descriptor,
      run,
      streams: admitted.streams,
      participantRuns,
      participantPlan,
      bundleBase,
    },
    participants: {
      env: admitted.env,
      deps,
      liveTrace,
      externalComms:
        externalCommsConfig === undefined || externalCommsEmail === undefined
          ? undefined
          : { config: externalCommsConfig, email: externalCommsEmail },
      inProgress: {
        subjects: inProgressSubjects,
        aggregateSubject: inProgressAggregateSubject,
      },
      fail: admitted.fail,
    },
    finish: { rerunLineage: admitted.rerunLineage, subjectArgs },
  };
}

/** The participant deps every participant reads, with computer use's own overrides. */
function cuaParticipantDeps(
  plan: ComputerUsePlan,
  input: ComputerUseRunInput,
  admitted: AdmittedCuaRun,
  run: {
    runPaths: StartedRun["paths"];
    redactScreenshots: boolean;
    liveTrace: CuaParticipantsSetup["liveTrace"];
  },
): Omit<CuaParticipantDeps, "signalReady"> {
  const { config, seams, env, externalCommsConfig, externalCommsEmail } = admitted;
  const deps = desktopParticipantDeps(
    {
      plan,
      brain: plan.runner.brain,
      subject: plan.runner.subject,
      env,
      participantApiKey: admitted.participantApiKey,
      e2bApiKey: admitted.e2bApiKey,
      timeoutMs: plan.sessionBudgetMs,
      sandboxMs: plan.sandboxMs,
      participantCount: admitted.participantCount,
      artifactRoot: run.runPaths,
      studyCwd: input.cwd,
      redactScreenshots: run.redactScreenshots,
      scrubKnownValues: admitted.secrets.scrub,
      registerSecrets: (values) => admitted.secrets.add(values),
      runSession: admitted.runSession,
      liveFlush: () => run.liveTrace.flush,
      onStream: admitted.streams.onStream,
      reportSubjectPhase: subjectPhaseReporter(input),
      seams,
      prepareDesktop: input.prepareDesktop,
    },
    {
      createDesktop: input.localVm?.desktop,
      sandboxProvider: plan.runner.desktop === "e2b-desktop" ? plan.runner.provider : undefined,
      ...callerDriving(input, config),
      localTreeArchiveBuffer: admitted.localTreeArchiveBuffer,
      desktopFiles: admitted.desktopFiles.size === 0 ? undefined : admitted.desktopFiles,
      externalComms:
        externalCommsConfig === undefined || externalCommsEmail === undefined
          ? undefined
          : { email: externalCommsEmail, inboxUrl: externalInboxUrl(externalCommsConfig) },
    },
  );
  return { ...deps, appUrl: admitted.appUrl };
}

/** The caller's createProvider and inProcess executor, with the run's config bound. */
function callerDriving(
  input: ComputerUseRunInput,
  config: StudyConfig,
): Pick<CuaParticipantDeps, "createProvider" | "wrapProvider" | "inProcessExecutor"> {
  const { createProvider, wrapProvider, inProcess } = input;
  return {
    ...(createProvider === undefined
      ? {}
      : {
          createProvider: (participant, executor) =>
            createProvider({ config, participant, executor }),
        }),
    ...(wrapProvider === undefined ? {} : { wrapProvider }),
    ...(inProcess === undefined
      ? {}
      : { inProcessExecutor: (appUrl) => inProcess.executor({ config, appUrl }) }),
  };
}

/** Each subject phase goes to the phase sink, stderr by default, and to onEvent. */
function subjectPhaseReporter(
  input: ComputerUseRunInput,
): CuaParticipantDeps["reportSubjectPhase"] {
  const sink = input.deps?.subjectPhaseSink ?? defaultSubjectPhaseSink;
  return (event, participant) => {
    sink(event, participant);
    input.emit?.(phaseEvent(event, { kind: "participant", participant }));
  };
}

/**
 * The Modal token pair's values, which a provider error can quote into run warnings, and the
 * subject env values the study names.
 */
function otherValues(env: Readonly<Record<string, string | undefined>>, subjectEnv: string[]) {
  return [
    // Every vendor's key, whichever vendor this run's participants use.
    ...Object.values(participantKeys(env)),
    env.MODAL_TOKEN_ID?.trim() ?? "",
    env.MODAL_TOKEN_SECRET?.trim() ?? "",
    ...subjectEnv.map((name) => env[name] ?? ""),
  ];
}
