// Local CDP participant desktop adapter: composes src/substrates/local-cdp/ with the
// computer-use route's participant plan, mobile emulation geometry, captured inbox, and
// fail-closed cleanup accounting.

import { rm } from "node:fs/promises";
import { registerRunShutdownCleanup } from "../../run/active-runs.js";
import type { PreparedOutputRoot } from "../../run/contained-output.js";
import type { InternalRunStudyOptions } from "../../run-study.js";
import type { RunDesktopGeometry } from "../../run/streams.js";
import {
  participantMobileEmulation,
  type MobileEmulationRequest,
} from "../../study/mobile-emulation.js";
import type { StudyConfig } from "../../study/types.js";
import { declaredScreenForRender } from "../../substrates/e2b/desktop-geometry.js";
import { localCdpUnsupportedReason } from "../../substrates/local-cdp/config.js";
import {
  createLocalCdpExecutor,
  type LocalCdpExecutorHandle,
  type LocalCdpExecutorOptions,
  type LocalCdpGeometryRead,
} from "../../substrates/local-cdp/executor.js";
import { LocalCdpStartupError, withClearedTimeout } from "../../substrates/local-cdp/launch.js";
import {
  startLocalCdpMediaSession,
  type LocalCdpMediaSession,
  type LocalCdpMediaSessionOptions,
} from "../../substrates/local-cdp/media.js";
import { startLocalCapturedInbox } from "../../substrates/local/captured-inbox.js";
import {
  releaseLocalCdpLiveMedia,
  startLocalCdpLiveMediaIfNeeded,
} from "./local-cdp-live-media.js";
import {
  inboxRecipientFor,
  type ParticipantDesktop,
  type ParticipantDesktopEvidence,
} from "./participant-desktop.js";
import type { DesktopParticipantRun, LocalVmInput } from "./types.js";

export type LocalCdpRunOptions = InternalRunStudyOptions & {
  readonly config: StudyConfig;
  readonly signal?: AbortSignal;
  /** Test seam replacing the real Chromium launcher. */
  readonly createExecutor?: (
    appUrl: string,
    options: LocalCdpExecutorOptions,
  ) => Promise<LocalCdpExecutorHandle>;
  /** Test seam replacing local CDP screencast and PCM media capture for live voice participants. */
  readonly startMediaSession?: (
    options: LocalCdpMediaSessionOptions,
  ) => Promise<LocalCdpMediaSession>;
};

interface LocalCdpRunState {
  readonly sessions: LocalCdpExecutorHandle[];
  readonly pendingCreates: Set<Promise<LocalCdpExecutorHandle>>;
  readonly pendingMediaStarts: Set<Promise<void>>;
  readonly inboxes: Array<{ close(): Promise<void> }>;
  readonly desktopFinalizers: Set<() => Promise<void>>;
  readonly mediaSessions: Set<LocalCdpMediaSession>;
  readonly mediaTempDirs: Set<string>;
  shuttingDown: boolean;
  cleanupUnconfirmed: boolean;
}

interface LocalCdpParticipantContext {
  readonly config: StudyConfig;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly signal: AbortSignal | undefined;
  readonly createExecutor: (
    appUrl: string,
    options: LocalCdpExecutorOptions,
  ) => Promise<LocalCdpExecutorHandle>;
  readonly startMediaSession: (
    options: LocalCdpMediaSessionOptions,
  ) => Promise<LocalCdpMediaSession>;
  readonly state: LocalCdpRunState;
}

function buildGeometryEvidence(
  run: DesktopParticipantRun,
  requestedWidth: number,
  requestedHeight: number,
  mobileEmulation: MobileEmulationRequest | undefined,
  read: LocalCdpGeometryRead,
  warnings: string[],
): RunDesktopGeometry {
  const { device } = run.planned;
  const declared = declaredScreenForRender(device.preset, device.name, [
    requestedWidth,
    requestedHeight,
  ]);
  const geometryWarnings: string[] = [];
  let fidelity: RunDesktopGeometry["fidelity"];

  if (mobileEmulation !== undefined) {
    if (mobileEmulation.touch) {
      geometryWarnings.push(
        "Mobile emulation uses desktop pointer-to-touch conversion, which can differ for repeated taps. Confirm gesture failures with direct or native touch input before attributing them to the app.",
      );
    }
    if (read.fidelity === undefined) {
      geometryWarnings.push(
        `Mobile emulation was applied for participant ${run.planned.id}, but the page report could not be read; desktopGeometry.fidelity carries the request without a resolved block.`,
      );
      fidelity = {
        tier: "mobile-emulated",
        requested: mobileEmulation,
        applied: [...read.appliedMethods],
      };
    } else {
      const resolved = { ...read.fidelity, source: "cdp" as const };
      if (resolved.innerWidth !== mobileEmulation.width) {
        geometryWarnings.push(
          `Mobile emulation requested a ${mobileEmulation.width} px viewport; the page reports ${resolved.innerWidth} px.`,
        );
      }
      if (resolved.devicePixelRatio !== mobileEmulation.deviceScaleFactor) {
        geometryWarnings.push(
          `Mobile emulation requested devicePixelRatio ${mobileEmulation.deviceScaleFactor}; the page reports ${resolved.devicePixelRatio}.`,
        );
      }
      if (mobileEmulation.touch && resolved.maxTouchPoints === 0) {
        geometryWarnings.push(
          "Mobile emulation requested touch; the page reports navigator.maxTouchPoints 0.",
        );
      }
      fidelity = {
        tier: "mobile-emulated",
        requested: mobileEmulation,
        applied: [...read.appliedMethods],
        resolved,
      };
    }
  }

  for (const warning of geometryWarnings) {
    if (!warnings.includes(warning)) warnings.push(warning);
  }

  return {
    screen: {
      requested: { width: requestedWidth, height: requestedHeight },
      ...(declared === undefined ? {} : { declared }),
    },
    ...(read.browserWindow === undefined
      ? {}
      : { browserWindow: { ...read.browserWindow, source: "cdp" as const } }),
    ...(read.viewport === undefined
      ? {}
      : { viewport: { ...read.viewport, source: "cdp" as const } }),
    ...(fidelity === undefined ? {} : { fidelity }),
    ...(geometryWarnings.length === 0 ? {} : { warnings: geometryWarnings }),
  };
}

function collectStudyTextNeedles(
  config: StudyConfig,
  run: DesktopParticipantRun,
): readonly string[] {
  const needles = new Set<string>();
  const addRules = (rules: readonly { textIncludes?: string }[] | undefined) => {
    for (const rule of rules ?? []) {
      if (rule.textIncludes) needles.add(rule.textIncludes);
    }
  };
  addRules(config.actor?.stopWhen?.any);
  addRules(config.actor?.dwell?.when?.any);
  addRules(run.planned.limits.stopWhen?.any);
  addRules(run.planned.limits.dwell?.when?.any);
  for (const task of config.actor?.tasks ?? []) {
    addRules(task.success?.any);
  }
  return [...needles];
}

function markCleanupUnconfirmed(
  state: LocalCdpRunState,
  evidence: ParticipantDesktopEvidence,
  warnings: string[],
  warning: string,
): void {
  state.cleanupUnconfirmed = true;
  warnings.push(warning);
  evidence.sandboxRelease = {
    state: "unconfirmed",
    warning,
    recovery:
      "Check for any lingering Chromium process or temporary humanish-local-cdp profile directory.",
  };
}

function buildExecutorOptions(args: {
  readonly context: LocalCdpParticipantContext;
  readonly run: DesktopParticipantRun;
  readonly requestedWidth: number;
  readonly requestedHeight: number;
  readonly mobileEmulation: MobileEmulationRequest | undefined;
  readonly inboxUrl: string | undefined;
}): LocalCdpExecutorOptions {
  const { context, run, requestedWidth, requestedHeight, mobileEmulation, inboxUrl } = args;
  const { config } = context;
  const requestedBrowser = config.execution?.desktop?.browser;
  const timeZone = run.planned.limits.timeZone;
  const textStopNeedles = collectStudyTextNeedles(config, run);
  return {
    width: requestedWidth,
    height: requestedHeight,
    headless: true,
    paced: true,
    pointer: run.planned.limits.pointer ?? "glide",
    ...(requestedBrowser === undefined ? {} : { browser: requestedBrowser }),
    allowPublicTargets: config.policies?.allowPublicTargets === true,
    ...(inboxUrl === undefined ? {} : { allowedOrigins: [inboxUrl] }),
    ...(mobileEmulation === undefined ? {} : { mobileEmulation }),
    ...(timeZone === undefined ? {} : { timeZone }),
    ...(textStopNeedles.length === 0 ? {} : { textStopNeedles }),
    ...(context.env === undefined ? {} : { env: context.env }),
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  };
}

async function trackPendingCreate(
  state: LocalCdpRunState,
  creating: Promise<LocalCdpExecutorHandle>,
): Promise<LocalCdpExecutorHandle> {
  state.pendingCreates.add(creating);
  try {
    return await creating;
  } finally {
    state.pendingCreates.delete(creating);
  }
}

async function readInitialLocalCdpGeometry(args: {
  readonly session: LocalCdpExecutorHandle;
  readonly run: DesktopParticipantRun;
  readonly requestedWidth: number;
  readonly requestedHeight: number;
  readonly mobileEmulation: MobileEmulationRequest | undefined;
  readonly warnings: string[];
  readonly onError: () => Promise<void>;
}): Promise<RunDesktopGeometry> {
  try {
    const read = await withClearedTimeout(
      args.session.readGeometry(),
      2_000,
      "Initial local CDP geometry read timed out.",
    );
    return buildGeometryEvidence(
      args.run,
      args.requestedWidth,
      args.requestedHeight,
      args.mobileEmulation,
      read,
      args.warnings,
    );
  } catch (error) {
    await args.onError();
    throw error;
  }
}

async function recordFinalLocalCdpGeometry(args: {
  readonly session: LocalCdpExecutorHandle;
  readonly run: DesktopParticipantRun;
  readonly requestedWidth: number;
  readonly requestedHeight: number;
  readonly mobileEmulation: MobileEmulationRequest | undefined;
  readonly evidence: ParticipantDesktopEvidence;
  readonly warnings: string[];
}): Promise<void> {
  try {
    const finalRead = await withClearedTimeout(
      args.session.readGeometry(),
      2_000,
      "Final local CDP geometry read timed out.",
    );
    if (finalRead.viewport !== undefined || finalRead.browserWindow !== undefined) {
      args.evidence.desktopGeometry = buildGeometryEvidence(
        args.run,
        args.requestedWidth,
        args.requestedHeight,
        args.mobileEmulation,
        finalRead,
        args.warnings,
      );
    }
  } catch {
    // Keep launch-time geometry when the browser closed early or timed out.
  }
}

async function releaseLocalCdpExecutor(
  handle: LocalCdpExecutorHandle | undefined,
  state: LocalCdpRunState,
  evidence: ParticipantDesktopEvidence,
  warnings: string[],
  failureWarning: string,
): Promise<void> {
  if (!handle) return;
  try {
    const closed = await handle.close();
    evidence.released = closed.status === "released" && closed.userDataDirRemoved;
  } catch {
    evidence.released = false;
  }
  if (!evidence.released) markCleanupUnconfirmed(state, evidence, warnings, failureWarning);
}

async function releaseLocalCdpInbox(
  activeInbox: { close(): Promise<void> } | undefined,
  state: LocalCdpRunState,
  warnings: string[],
): Promise<void> {
  if (!activeInbox) return;
  try {
    await activeInbox.close();
  } catch {
    state.cleanupUnconfirmed = true;
    warnings.push("Local inbox cleanup is unconfirmed.");
  }
}

function buildReadyLocalCdpSession(args: {
  readonly session: LocalCdpExecutorHandle | undefined;
  readonly inbox: { readonly url: string } | undefined;
  readonly address: string | undefined;
  readonly mediaSession: LocalCdpMediaSession | undefined;
  readonly width: number;
  readonly height: number;
}) {
  if (!args.session) throw new Error("The local CDP browser has not been prepared.");
  return {
    executor: args.session.executor,
    ...(args.inbox && args.address
      ? { inbox: { url: args.inbox.url, address: args.address } }
      : {}),
    ...(args.mediaSession === undefined
      ? {}
      : { liveMedia: { session: args.mediaSession, width: args.width, height: args.height } }),
  };
}

function createInitialLocalCdpEvidence(): ParticipantDesktopEvidence {
  return { released: false, streamUrlPresent: false, stateStepRecords: [], phaseRecords: [] };
}

/** One participant's isolated local Chromium browser over CDP and optional captured inbox. */
function createLocalCdpParticipantDesktop(
  context: LocalCdpParticipantContext,
  run: DesktopParticipantRun,
  warnings: string[],
  artifactRoot: PreparedOutputRoot,
): ParticipantDesktop {
  const { config, state } = context;
  let session: LocalCdpExecutorHandle | undefined;
  let inbox: Awaited<ReturnType<typeof startLocalCapturedInbox>> | undefined;
  let mediaSession: LocalCdpMediaSession | undefined;
  let mediaTempDir: string | undefined;
  let finalizing: Promise<void> | undefined;
  const email = config.comms?.email;
  const address =
    email?.kind === "fake" ? inboxRecipientFor(email, run.planned.id)?.address : undefined;
  const mobileEmulation = participantMobileEmulation(
    config.execution?.desktop?.fidelity,
    run.planned.device.preset,
  );
  const requestedWidth = mobileEmulation?.width ?? run.planned.device.preset.width;
  const requestedHeight = mobileEmulation?.height ?? run.planned.device.preset.height;
  const evidence = createInitialLocalCdpEvidence();

  const releaseSession = (warning: string): Promise<void> => {
    const handle = session;
    session = undefined;
    return releaseLocalCdpExecutor(handle, state, evidence, warnings, warning);
  };
  const releaseInbox = (): Promise<void> => {
    const active = inbox;
    inbox = undefined;
    return releaseLocalCdpInbox(active, state, warnings);
  };

  const runFinalize = (): Promise<void> => {
    return (finalizing ??= (async () => {
      try {
        await releaseInbox();
        const activeMedia = mediaSession;
        const activeTempDir = mediaTempDir;
        mediaSession = undefined;
        mediaTempDir = undefined;
        await releaseLocalCdpLiveMedia({
          state,
          mediaSession: activeMedia,
          mediaTempDir: activeTempDir,
          artifactRoot,
          participantId: run.planned.id,
          evidence,
          warnings,
        });
        if (!session) return;
        await recordFinalLocalCdpGeometry({
          session,
          run,
          requestedWidth,
          requestedHeight,
          mobileEmulation,
          evidence,
          warnings,
        });
        await releaseSession("Local CDP browser cleanup is unconfirmed.");
      } finally {
        state.desktopFinalizers.delete(runFinalize);
      }
    })());
  };

  return {
    async prepare() {
      state.desktopFinalizers.add(runFinalize);
      if (address && email?.kind === "fake" && email.external) {
        inbox = await startLocalCapturedInbox(email.external, address);
        state.inboxes.push(inbox);
      }
      const targetUrl = run.planned.targetUrl ?? config.subject.appUrl!;
      const requestedBrowser = config.execution?.desktop?.browser;
      try {
        session = await trackPendingCreate(
          state,
          context.createExecutor(
            targetUrl,
            buildExecutorOptions({
              context,
              run,
              requestedWidth,
              requestedHeight,
              mobileEmulation,
              inboxUrl: inbox?.url,
            }),
          ),
        );
      } catch (error) {
        await releaseInbox();
        if (
          error instanceof LocalCdpStartupError &&
          (error.cleanup.status !== "released" || !error.cleanup.userDataDirRemoved)
        ) {
          markCleanupUnconfirmed(
            state,
            evidence,
            warnings,
            "Local CDP browser cleanup after startup failure is unconfirmed.",
          );
        }
        throw error;
      }
      state.sessions.push(session);
      evidence.desktopBrowser = {
        requested: requestedBrowser ?? "default",
        resolved: session.browser.familyLabel,
      };
      evidence.desktopGeometry = await readInitialLocalCdpGeometry({
        session,
        run,
        requestedWidth,
        requestedHeight,
        mobileEmulation,
        warnings,
        onError: async () => {
          await releaseSession("Local CDP browser cleanup after startup failure is unconfirmed.");
          await releaseInbox();
        },
      });
      const startedMedia = await startLocalCdpLiveMediaIfNeeded({
        config,
        env: context.env,
        state,
        startMediaSession: context.startMediaSession,
        session,
        width: requestedWidth,
        height: requestedHeight,
        warnings,
      });
      mediaSession = startedMedia.mediaSession;
      mediaTempDir = startedMedia.mediaTempDir;
    },
    openSession: async () =>
      buildReadyLocalCdpSession({
        session,
        inbox,
        address,
        mediaSession,
        width: requestedWidth,
        height: requestedHeight,
      }),
    finalize: runFinalize,
    snapshot: () => evidence,
  };
}

/** A local CDP study's desktop binding and defensive cleanup for its participants. */
export interface LocalCdpRun {
  readonly options: InternalRunStudyOptions;
  readonly localDesktop: LocalVmInput;
  close(): Promise<void>;
}

/**
 * Local CDP desktop composition: validates the config and returns the desktop factory and
 * cleanup hooks for `runStudyWith`. Throws before anything starts when local-cdp cannot honor
 * a declared field.
 */
export function prepareLocalCdpRun(options: LocalCdpRunOptions): LocalCdpRun {
  const unsupported = localCdpUnsupportedReason(options.config);
  if (unsupported) throw new Error(unsupported);
  const state: LocalCdpRunState = {
    sessions: [],
    pendingCreates: new Set(),
    pendingMediaStarts: new Set(),
    inboxes: [],
    desktopFinalizers: new Set(),
    mediaSessions: new Set(),
    mediaTempDirs: new Set(),
    shuttingDown: false,
    cleanupUnconfirmed: false,
  };
  const shutdownController = new AbortController();
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, shutdownController.signal])
    : shutdownController.signal;
  const context: LocalCdpParticipantContext = {
    config: options.config,
    env: options.env,
    signal: combinedSignal,
    createExecutor: options.createExecutor ?? createLocalCdpExecutor,
    startMediaSession: options.startMediaSession ?? startLocalCdpMediaSession,
    state,
  };

  async function closeTrackedResources(reportUnconfirmed: boolean): Promise<void> {
    state.shuttingDown = true;
    // Wait for any in-flight Chromium or media startup before finalizing so Ctrl-C never
    // leaves an orphan encoder or skips ephemeral profile cleanup.
    const createResults = await Promise.allSettled(state.pendingCreates);
    await Promise.allSettled(state.pendingMediaStarts);
    const startupUnconfirmed = createResults.some(
      (result) =>
        result.status === "rejected" &&
        result.reason instanceof LocalCdpStartupError &&
        (result.reason.cleanup.status !== "released" || !result.reason.cleanup.userDataDirRemoved),
    );
    const sessionsToClose = new Set<LocalCdpExecutorHandle>(state.sessions);
    for (const result of createResults) {
      if (result.status === "fulfilled") sessionsToClose.add(result.value);
    }
    // Run desktop finalizers first so interrupted runs publish MP4/WAV evidence into the
    // run bundle before browsers close or temp directories are deleted.
    await Promise.allSettled([...state.desktopFinalizers].map((fn) => fn()));
    state.desktopFinalizers.clear();
    await Promise.allSettled([...state.mediaSessions].map((media) => media.finalize()));
    state.mediaSessions.clear();
    const remainingTempDirs = [...state.mediaTempDirs];
    const [sessionResults, inboxResults, tempDirResults] = await Promise.all([
      Promise.allSettled([...sessionsToClose].map((session) => session.close())),
      Promise.allSettled(state.inboxes.map((activeInbox) => activeInbox.close())),
      Promise.allSettled(
        remainingTempDirs.map(async (dir) => {
          await rm(dir, { recursive: true, force: true });
          state.mediaTempDirs.delete(dir);
        }),
      ),
    ]);
    const persistentUnconfirmed =
      startupUnconfirmed ||
      inboxResults.some((result) => result.status === "rejected") ||
      sessionResults.some(
        (result) =>
          result.status === "rejected" ||
          result.value.status !== "released" ||
          !result.value.userDataDirRemoved,
      );
    if (persistentUnconfirmed) state.cleanupUnconfirmed = true;
    const tempDirUnconfirmed =
      tempDirResults.some((result) => result.status === "rejected") || state.mediaTempDirs.size > 0;
    if (reportUnconfirmed) {
      if (state.cleanupUnconfirmed) {
        process.stderr.write(
          "humanish: local-cdp browser cleanup on interrupt is unconfirmed; check for lingering Chromium processes or temporary humanish-local-cdp-* profile directories.\n",
        );
      }
      if (tempDirUnconfirmed) {
        process.stderr.write(
          "humanish: local-cdp live media temp directory cleanup on interrupt is unconfirmed; check temporary humanish-live-media-* directories for retained recordings.\n",
        );
      }
    }
  }

  // Hook into the CLI's signal shutdown registry so Ctrl-C closes Chromium and removes ephemeral
  // userDataDir profiles inside the run-signals deadline before the CLI exits.
  const unregisterShutdown = registerRunShutdownCleanup(async () => {
    shutdownController.abort(new Error("Interrupted by process signal."));
    await closeTrackedResources(true);
  });

  const {
    config: _config,
    signal: _signal,
    createExecutor: _createExecutor,
    startMediaSession: _startMediaSession,
    ...runOptions
  } = options;
  return {
    options: runOptions,
    localDesktop: {
      desktop: (run, warnings, artifactRoot) =>
        createLocalCdpParticipantDesktop(context, run, warnings, artifactRoot),
      analysisRefusal: () =>
        state.cleanupUnconfirmed || state.mediaTempDirs.size > 0
          ? "AUTOMATIC_ANALYSIS_CLEANUP_UNCONFIRMED"
          : undefined,
      signal: combinedSignal,
    },
    async close() {
      unregisterShutdown();
      await closeTrackedResources(false);
    },
  };
}
