// Local CDP participant desktop adapter: composes src/substrates/local-cdp/ with the
// computer-use route's participant plan, mobile emulation geometry, captured inbox, and
// fail-closed cleanup accounting.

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
import { startLocalCapturedInbox } from "../../substrates/local/captured-inbox.js";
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
};

interface LocalCdpRunState {
  readonly sessions: LocalCdpExecutorHandle[];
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

/** One participant's isolated local Chromium browser over CDP and optional captured inbox. */
function createLocalCdpParticipantDesktop(
  context: LocalCdpParticipantContext,
  run: DesktopParticipantRun,
  warnings: string[],
): ParticipantDesktop {
  const { config, state } = context;
  let session: LocalCdpExecutorHandle | undefined;
  let inbox: Awaited<ReturnType<typeof startLocalCapturedInbox>> | undefined;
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

  const evidence: ParticipantDesktopEvidence = {
    released: false,
    streamUrlPresent: false,
    stateStepRecords: [],
    phaseRecords: [],
  };

  async function releaseSession(failureWarning: string): Promise<void> {
    if (!session) return;
    const handle = session;
    session = undefined;
    try {
      const closed = await handle.close();
      evidence.released = closed.status === "released" && closed.userDataDirRemoved;
    } catch {
      evidence.released = false;
    }
    if (!evidence.released) {
      markCleanupUnconfirmed(state, evidence, warnings, failureWarning);
    }
  }

  async function releaseInbox(): Promise<void> {
    if (!inbox) return;
    const activeInbox = inbox;
    inbox = undefined;
    try {
      await activeInbox.close();
    } catch {
      state.cleanupUnconfirmed = true;
      warnings.push("Local inbox cleanup is unconfirmed.");
    }
  }

  return {
    async prepare() {
      if (address && email?.kind === "fake" && email.external) {
        inbox = await startLocalCapturedInbox(email.external, address);
      }
      const targetUrl = run.planned.targetUrl ?? config.subject.appUrl!;
      const pointer = run.planned.limits.pointer ?? "glide";
      const timeZone = run.planned.limits.timeZone;
      const allowPublicTargets = config.policies?.allowPublicTargets === true;
      const requestedBrowser = config.execution?.desktop?.browser;
      try {
        session = await context.createExecutor(targetUrl, {
          width: requestedWidth,
          height: requestedHeight,
          headless: true,
          paced: true,
          pointer,
          ...(requestedBrowser === undefined ? {} : { browser: requestedBrowser }),
          allowPublicTargets,
          ...(inbox ? { allowedOrigins: [inbox.url] } : {}),
          ...(mobileEmulation === undefined ? {} : { mobileEmulation }),
          ...(timeZone === undefined ? {} : { timeZone }),
          ...(context.env === undefined ? {} : { env: context.env }),
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        });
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
      let geometryRead: LocalCdpGeometryRead;
      try {
        geometryRead = await withClearedTimeout(
          session.readGeometry(),
          2_000,
          "Initial local CDP geometry read timed out.",
        );
      } catch (error) {
        await releaseSession("Local CDP browser cleanup after startup failure is unconfirmed.");
        await releaseInbox();
        throw error;
      }
      evidence.desktopGeometry = buildGeometryEvidence(
        run,
        requestedWidth,
        requestedHeight,
        mobileEmulation,
        geometryRead,
        warnings,
      );
    },
    async openSession() {
      if (!session) throw new Error("The local CDP browser has not been prepared.");
      return {
        executor: session.executor,
        ...(inbox && address ? { inbox: { url: inbox.url, address } } : {}),
      };
    },
    finalize() {
      return (finalizing ??= (async () => {
        await releaseInbox();
        if (!session) return;
        try {
          const finalRead = await withClearedTimeout(
            session.readGeometry(),
            2_000,
            "Final local CDP geometry read timed out.",
          );
          if (finalRead.viewport !== undefined || finalRead.browserWindow !== undefined) {
            evidence.desktopGeometry = buildGeometryEvidence(
              run,
              requestedWidth,
              requestedHeight,
              mobileEmulation,
              finalRead,
              warnings,
            );
          }
        } catch {
          // Keep launch-time geometry when the browser closed early or timed out.
        }
        await releaseSession("Local CDP browser cleanup is unconfirmed.");
      })());
    },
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
  const state: LocalCdpRunState = { sessions: [], cleanupUnconfirmed: false };
  const context: LocalCdpParticipantContext = {
    config: options.config,
    env: options.env,
    signal: options.signal,
    createExecutor: options.createExecutor ?? createLocalCdpExecutor,
    state,
  };
  const {
    config: _config,
    signal: _signal,
    createExecutor: _createExecutor,
    ...runOptions
  } = options;
  return {
    options: runOptions,
    localDesktop: {
      desktop: (run, warnings) => createLocalCdpParticipantDesktop(context, run, warnings),
      analysisRefusal: () =>
        state.cleanupUnconfirmed ? "AUTOMATIC_ANALYSIS_CLEANUP_UNCONFIRMED" : undefined,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
    async close() {
      await Promise.allSettled(state.sessions.map((session) => session.close()));
    },
  };
}
