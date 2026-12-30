// The second half of an E2B desktop participant's preparation, and the start of its session: speech,
// recording, the browser or terminal the participant sees, the wait for its page, the screen saver
// turned off, then the live stream. Each step fills the participant's state.

import { redactText, toErrorMessage } from "../../../evidence/redaction.js";
import {
  CHROME_DEVTOOLS_PORT,
  DESKTOP_SETTLE_MS,
  openDesktopBrowserTarget,
  openDesktopTerminal,
  startDesktopStream,
  type ChromeDevToolsReadiness,
} from "../../../substrates/e2b/desktop-browser.js";
import { waitForChromePageLoad } from "../../../substrates/e2b/desktop-cdp.js";
import { setPanelClockZone } from "../../../substrates/e2b/desktop-clock.js";
import { captureDesktopBrowserGeometry } from "../../../substrates/e2b/desktop-geometry.js";
import {
  prepareDesktopMedia,
  startE2BDesktopMedia,
} from "../../../substrates/e2b/desktop-media.js";
import { startE2BDesktopRecording } from "../../../substrates/e2b/desktop-recording.js";
import { turnOffScreenSaver } from "../../../substrates/e2b/desktop-screen.js";
import { startE2BFastDaemon } from "../../../substrates/e2b/fast-daemon.js";
import type { E2BDesktopSandbox } from "../../../substrates/e2b/sdk.js";
import { applyParticipantMobileFidelity, cdpEndpoint, mobileLaunchFlags } from "./fidelity.js";
import {
  noteNetworkStart,
  readParticipantNetworkStart,
  startParticipantNetwork,
} from "./network.js";
import type { E2BParticipantContext, E2BParticipantState } from "./state.js";

/** Start the declared speech worker. Chrome is launched in its sound env, so it starts first. */
export async function startParticipantSpeech(
  ctx: E2BParticipantContext,
  state: E2BParticipantState,
  desktop: E2BDesktopSandbox,
): Promise<void> {
  const requestedMedia = ctx.deps.residual.execution?.desktop?.media;
  if (ctx.desktopCliRoute || requestedMedia?.microphone?.source !== "speech") return;
  state.speech = await startE2BDesktopMedia({
    desktop,
    media: requestedMedia,
    signal: state.mediaStop.signal,
    onTerminal: () => state.mediaStop.abort(),
    requestTimeoutMs: ctx.deps.requestTimeoutMs,
  });
}

/**
 * Whether the study records the desktop's sound. An audible recording runs its own sound server
 * unless speech already did, and Chrome is launched in that server's env, so the recording starts
 * before Chrome. A silent recording needs nothing from Chrome and starts beside it.
 */
export function recordsSound(ctx: E2BParticipantContext): boolean {
  return ctx.deps.residual.execution?.desktop?.recording?.audio === true;
}

/** Start the declared screen recording. A recording that cannot start is a warning. */
export async function startParticipantRecording(
  ctx: E2BParticipantContext,
  state: E2BParticipantState,
  desktop: E2BDesktopSandbox,
): Promise<void> {
  const { spec, deps, warnings } = ctx;
  const requestedRecording = deps.residual.execution?.desktop?.recording;
  if (!requestedRecording) return;
  try {
    state.recording = await startE2BDesktopRecording({
      desktop,
      width: spec.planned.device.resolution[0],
      height: spec.planned.device.resolution[1],
      audio: requestedRecording.audio,
      ...(state.speech === undefined ? {} : { pulseEnv: state.speech.env }),
      requestTimeoutMs: deps.requestTimeoutMs,
    });
  } catch (error) {
    warnings.push(
      `Desktop recording startup failed; the study continues without video: ${redactText(deps.scrubKnownValues(toErrorMessage(error)))}`,
    );
  }
}

/**
 * Open what the participant sees: the browser at the target, with any declared camera and mobile
 * fidelity, or a terminal window on the desktop-cli route. A participant with a time zone sees the
 * desktop's panel clock in it; a clock that cannot be set is a warning, and it shows UTC.
 */
export async function openParticipantSurface(
  ctx: E2BParticipantContext,
  state: E2BParticipantState,
  desktop: E2BDesktopSandbox,
): Promise<void> {
  const { spec, deps, warnings, targetUrl } = ctx;
  const { residual, subject } = deps;
  const { timeZone } = spec.planned.limits;
  if (timeZone !== undefined) {
    await setPanelClockZone(desktop, timeZone, deps.requestTimeoutMs).catch((error: unknown) => {
      warnings.push(
        `The desktop's panel clock for participant ${spec.planned.id} could not be set to ${timeZone} and shows UTC: ${redactText(deps.scrubKnownValues(toErrorMessage(error)))}`,
      );
    });
  }
  if (subject.kind === "desktop-cli") {
    // A terminal window, opened the way the browser is opened on every other route: the
    // participant arrives at a desktop with the thing they were asked to use already in front
    // of them. They can still open another from the dock; that is the point of a desktop.
    await openDesktopTerminal(desktop, deps.requestTimeoutMs, subject.product.workdir, timeZone);
    await desktop.wait(DESKTOP_SETTLE_MS).catch(() => undefined);
    return;
  }
  const requestedMedia = residual.execution?.desktop?.media;
  // A declared camera is in place before the browser starts: the feed is generated or
  // uploaded first, and a feed that cannot be produced fails the participant closed here.
  const mediaEvidence =
    requestedMedia === undefined
      ? undefined
      : await prepareDesktopMedia(
          desktop,
          requestedMedia,
          residual.policies?.mediaPermission ?? "prompt",
          deps.studyCwd,
          deps.requestTimeoutMs,
        );
  const emulationFlags = mobileLaunchFlags(residual, spec);
  // The participant's time zone is TZ on the launch: the browser process and every renderer it
  // starts read it at startup, so every tab runs in the zone from the first page load. A CDP
  // timezone override holds only on the one tab whose DevTools session sets it, from after its load.
  // A silent recording may still be starting, and Chrome needs nothing from it.
  const mediaEnv = state.speech?.env ?? (recordsSound(ctx) ? state.recording?.env : undefined);
  const browserLaunch = await openDesktopBrowserTarget(
    desktop,
    targetUrl,
    deps.requestTimeoutMs,
    residual.execution?.desktop?.browser,
    [...emulationFlags, ...(mediaEvidence?.flags ?? [])],
    timeZone === undefined ? mediaEnv : { ...mediaEnv, TZ: timeZone },
  );
  state.desktopBrowser =
    mediaEvidence === undefined
      ? browserLaunch.evidence
      : {
          requested: residual.execution?.desktop?.browser ?? "default",
          ...browserLaunch.evidence,
          media: mediaEvidence,
        };
  if (mediaEvidence !== undefined && browserLaunch.family !== "chromium") {
    throw new Error(
      `execution.desktop.media needs Chrome or Chromium for participant ${spec.planned.id} (the fake-device flags are Chromium's); the launched browser family is ${browserLaunch.family}. Set execution.desktop.browser: chrome.`,
    );
  }
  state.launchedBrowserFamily = browserLaunch.family;
  state.browserLaunchIdentity = browserLaunch.identity;
  state.browserLaunched = true;
  const emulated = emulationFlags.length > 0;
  noteDevToolsReadiness(ctx, browserLaunch.devTools, emulated);
  // A mobile-emulated participant's holder captures too; any other gets a capture-only holder,
  // started here so it records the launch page's load while the page wait runs.
  if (!emulated) await startParticipantNetwork(ctx, state, desktop);
  await waitForParticipantPage(ctx, state, desktop, browserLaunch.devTools);
  if (!emulated) await readParticipantNetworkStart(ctx, state, desktop);
  const network = state.network;
  // Mobile fidelity is applied outside startParticipantStream's best-effort catch, so a request
  // that cannot be applied fails the participant closed.
  state.fidelity = await applyParticipantMobileFidelity({
    desktop,
    spec,
    deps,
    targetUrl,
    browserFamily: state.launchedBrowserFamily,
    launchIdentity: state.browserLaunchIdentity,
    targetId: state.browserTargetId,
    warnings,
    ...(network === undefined || !emulated
      ? {}
      : {
          network: {
            request: network.request,
            onStart: (status) => noteNetworkStart(ctx, network, status),
          },
        }),
  });
}

/**
 * Hold the participant's first screenshot until its page has loaded and painted, so the participant
 * does not start on a blank or half-drawn desktop. A Chromium page whose DevTools answered is read over DevTools for at most DESKTOP_SETTLE_MS, so no
 * participant waits longer than the fixed settle this replaced, and the result is a timed phase in
 * the bundle. Any other browser, and a page wait that cannot run, waits DESKTOP_SETTLE_MS.
 */
async function waitForParticipantPage(
  ctx: E2BParticipantContext,
  state: E2BParticipantState,
  desktop: E2BDesktopSandbox,
  devTools: ChromeDevToolsReadiness | undefined,
): Promise<void> {
  const { deps } = ctx;
  const load =
    state.launchedBrowserFamily === "chromium" && devTools?.state === "ready"
      ? await waitForChromePageLoad(
          desktop,
          deps.requestTimeoutMs,
          cdpEndpoint(state.browserLaunchIdentity, ctx.targetUrl),
          DESKTOP_SETTLE_MS,
        )
      : undefined;
  if (load === undefined) {
    await desktop.wait(DESKTOP_SETTLE_MS).catch(() => undefined);
    return;
  }
  ctx.onSubjectPhase({
    at: new Date(deps.now()).toISOString(),
    type: "cua-lab.browser.page.completed",
    ok: load.loaded,
    durationMs: load.waitedMs,
    message: load.loaded
      ? "The page loaded and painted"
      : `The page had not loaded and painted when the wait ended (${load.seen}); the participant started anyway`,
  });
}

/**
 * Turn the desktop's screen saver off, so the screen stays on while the participant waits without
 * input. The XFCE session sets the screen saver's timeout in its first seconds, and the last write
 * wins. Nothing waits for those writes: this runs after a Chromium page has loaded, which needs
 * DevTools to answer first (4.8 s or more after launch on live desktops), or after the fixed 8 s
 * wait, and on 16 fresh desktops the last write came within 2.5 s of a command sent as soon as the
 * desktop was created. A screen saver that cannot be turned off is a warning.
 */
export async function keepParticipantScreenOn(
  ctx: E2BParticipantContext,
  desktop: E2BDesktopSandbox,
): Promise<void> {
  const { spec, deps, warnings } = ctx;
  await turnOffScreenSaver(desktop, deps.requestTimeoutMs).catch((error: unknown) => {
    warnings.push(
      `The desktop's screen saver for participant ${spec.planned.id} could not be turned off, so its screen may go black after 5 minutes without input: ${redactText(deps.scrubKnownValues(toErrorMessage(error)))}`,
    );
  });
}

/**
 * DevTools answering later than this after launch is recorded as a warning on the participant. Six live
 * launches answered in 4.8-7.7 s; without this wait the reads it guards give up at about 11 s.
 */
const SLOW_DEVTOOLS_MS = 10_000;

/**
 * Records how Chrome's DevTools port answered after launch, as a timed phase in the bundle. A
 * device-emulated participant fails closed when the port never answered, because emulation is applied
 * over DevTools. Other participants continue with a warning: their DevTools reads already degrade to
 * warnings of their own.
 */
function noteDevToolsReadiness(
  ctx: E2BParticipantContext,
  devTools: ChromeDevToolsReadiness | undefined,
  emulated: boolean,
): void {
  if (devTools === undefined) return;
  const { spec, deps, warnings } = ctx;
  const endpoint = `127.0.0.1:${CHROME_DEVTOOLS_PORT}`;
  ctx.onSubjectPhase({
    at: new Date(deps.now()).toISOString(),
    type: "cua-lab.browser.devtools.completed",
    ok: devTools.state === "ready",
    durationMs: devTools.waitedMs,
    message:
      devTools.state === "ready"
        ? `Chrome DevTools answered on ${endpoint}`
        : `Chrome DevTools did not answer on ${endpoint}`,
  });
  if (devTools.state === "ready") {
    if (devTools.waitedMs > SLOW_DEVTOOLS_MS) {
      warnings.push(
        `Chrome DevTools for participant ${spec.planned.id} answered ${devTools.waitedMs} ms after launch; the browser started slowly.`,
      );
    }
    return;
  }
  const log =
    devTools.logTail === ""
      ? "the browser log was empty"
      : `browser log: ${redactText(deps.scrubKnownValues(devTools.logTail))}`;
  const reason =
    devTools.state === "exited"
      ? `Chrome exited ${devTools.waitedMs} ms after launch, before DevTools answered on ${endpoint} (${log})`
      : `Chrome DevTools did not answer on ${endpoint} within ${devTools.waitedMs} ms of launch while the browser process was still running (${log})`;
  if (emulated) throw new Error(`mobile emulation could not be applied: ${reason}`);
  warnings.push(
    `${reason}. Browser geometry and URL/text observation for participant ${spec.planned.id} read DevTools and may be unavailable.`,
  );
}

/**
 * Measure the browser window and start the live stream. A stream that cannot start is a warning;
 * unusable browser geometry fails the participant before any action.
 */
export async function startParticipantStream(
  ctx: E2BParticipantContext,
  state: E2BParticipantState,
  desktop: E2BDesktopSandbox,
): Promise<void> {
  const { spec, deps, warnings } = ctx;
  try {
    // No browser means no browser geometry, and none is invented: the CSS-viewport facts a
    // browser reports have no counterpart in a terminal window, and an empty record shaped like
    // a measurement would read as one. The screen geometry is still verified.
    if (!ctx.desktopCliRoute) {
      const browserGeometry = await captureDesktopBrowserGeometry({
        desktop,
        browserFamily: state.launchedBrowserFamily,
        ...(state.browserLaunchIdentity === undefined
          ? {}
          : { launchIdentity: state.browserLaunchIdentity }),
        participantId: spec.planned.id,
        targetUrl: ctx.targetUrl,
        requestedScreen: spec.planned.device.resolution,
        requestTimeoutMs: deps.requestTimeoutMs,
      });
      state.initialBrowserGeometry = browserGeometry;
      state.browserWindowId = browserGeometry.browserWindowId;
      state.browserTargetId = browserGeometry.browserTargetId;
    }
    // A browser participant streams its browser window when one was found. A CLI participant has
    // no window id and streams the whole desktop: a person studying a terminal app opens other windows, and
    // a stream bound to the first one would quietly stop being evidence.
    await startDesktopStream(desktop, state.browserWindowId, deps.requestTimeoutMs);
    const candidateStreamUrl: unknown = desktop.stream.getUrl({
      authKey: desktop.stream.getAuthKey(),
      autoConnect: true,
      viewOnly: true,
      resize: "scale",
    });
    if (typeof candidateStreamUrl === "string" && candidateStreamUrl.trim().length > 0) {
      state.streamUrl = candidateStreamUrl;
      await deps.onStream({
        type: "ready",
        participantId: spec.planned.id,
        sandboxId: desktop.sandboxId,
        recordId: spec.recordId,
        streamId: spec.streamId,
        url: candidateStreamUrl,
      });
    } else {
      warnings.push(
        "Live desktop stream started but did not return a usable watch URL; Observer will fall back to screenshots.",
      );
    }
  } catch (error) {
    warnings.push(
      `Live desktop stream unavailable (run continues; evidence still captured): ${redactText(deps.scrubKnownValues(toErrorMessage(error)))}`,
    );
  }

  // This is outside the stream's best-effort catch: unusable geometry is a harness failure,
  // never a participant finding about missing controls. Both computer-use and shared-world participants
  // use this route.
  if (state.initialBrowserGeometry?.unusable !== undefined) {
    state.failureCode = "HUMANISH_COMPUTER_USE_DEVICE_GEOMETRY";
    throw new Error(
      `${state.failureCode}: ${state.initialBrowserGeometry.unusable} Participant actions were not started.`,
    );
  }
}

/**
 * Start the in-sandbox fast input and screen capture daemon on E2B desktops. Skips silently on
 * Modal, stubbed test sandboxes, or when HUMANISH_E2B_FAST_DAEMON is disabled; any startup failure
 * leaves state.fastDaemon undefined and records a non-fatal diagnostic warning so stock xdotool
 * and screenshot commands take over without interrupting the study.
 */
export async function startParticipantFastDaemon(
  ctx: E2BParticipantContext,
  state: E2BParticipantState,
  desktop: E2BDesktopSandbox,
): Promise<void> {
  const { spec, deps, warnings } = ctx;
  if (deps.sandboxProvider === "modal") return;
  const toggle = deps.env.HUMANISH_E2B_FAST_DAEMON?.trim().toLowerCase();
  if (toggle === "0" || toggle === "false" || toggle === "off") return;
  const verified = state.desktopGeometry.screen.verified;
  const resolution: readonly [number, number] =
    verified === undefined ? spec.planned.device.resolution : [verified.width, verified.height];
  state.fastDaemon = await startE2BFastDaemon(desktop, {
    resolution,
    requestTimeoutMs: deps.requestTimeoutMs,
    ...(deps.registerSecrets === undefined ? {} : { registerSecrets: deps.registerSecrets }),
    onDiagnostic: (note) => {
      warnings.push(redactText(deps.scrubKnownValues(note)));
    },
  });
}
