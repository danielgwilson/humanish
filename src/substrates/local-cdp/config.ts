// Configuration rules for the local CDP browser substrate (execution.target: local-cdp).
// Keeps target detection and refusal reasons in one module shared by the parser, planner,
// doctor, preflight and route setup.

import { isApiParticipantActor } from "../../actors/computer-use/models.js";
import type { StudyConfig } from "../../study/types.js";

/** True when the study runs computer-use participants in local Chrome or Chromium over CDP. */
export function isLocalCdpStudy(config: StudyConfig): boolean {
  return (
    config.subject.source === "app-url" &&
    config.execution?.target === "local-cdp" &&
    (config.actor?.type === "local-agent" || isApiParticipantActor(config.actor?.type))
  );
}

/**
 * Why a study targeting local-cdp cannot run as declared, or undefined when local-cdp honors
 * every field. Enforced at parse and again by the computer-use planner for library callers.
 */
export function localCdpUnsupportedReason(config: StudyConfig): string | undefined {
  if (config.subject.source !== "app-url") {
    return `execution.target: local-cdp runs app-url subjects only, and this study's subject is ${config.subject.source}. Set execution.target: e2b-desktop.`;
  }
  if (config.route === "shared-world") {
    return "A shared-world study runs on E2B desktops only. Set execution.target: e2b-desktop.";
  }
  const desktop = config.execution?.desktop;
  if (
    desktop?.browser !== undefined &&
    desktop.browser !== "default" &&
    desktop.browser !== "chrome" &&
    desktop.browser !== "chromium"
  ) {
    return `execution.target: local-cdp drives Chrome or Chromium over CDP, and execution.desktop.browser is ${desktop.browser}. Set it to chrome, chromium or default, or use execution.target: e2b-desktop.`;
  }
  if (desktop?.template !== undefined) {
    return "execution.desktop.template names an E2B desktop image, which execution.target: local-cdp does not use. Remove it, or set execution.target: e2b-desktop.";
  }
  if (desktop?.sandboxTimeoutMs !== undefined) {
    return "execution.desktop.sandboxTimeoutMs applies to hosted sandboxes, and execution.target: local-cdp launches local Chromium with no sandbox. Remove it, or set execution.target: e2b-desktop.";
  }
  if (desktop?.media !== undefined) {
    return "execution.desktop.media requires virtual camera or microphone devices inside a VM or hosted desktop, which execution.target: local-cdp does not provision. Remove execution.desktop.media, or use execution.target: local or e2b-desktop.";
  }
  if (desktop?.recording !== undefined) {
    return "execution.desktop.recording is not supported on execution.target: local-cdp yet. Remove execution.desktop.recording, or use execution.target: e2b-desktop, modal-desktop or local.";
  }
  if (config.comms?.email?.kind === "real") {
    return "Real email receiving requires hosted participant desktops and is unsupported on execution.target: local-cdp. Remove comms.email or use execution.target: e2b-desktop.";
  }
  if (
    config.comms !== undefined &&
    (config.comms.email?.kind !== "fake" || config.comms.email.external === undefined)
  ) {
    return "Local CDP inboxes require captured email with comms.email.external.catchBaseUrl. Run humanish comms catch and point your app's email sends at it.";
  }
  const userAgent = desktop?.fidelity?.userAgent;
  if (userAgent !== undefined && !/^[\x20-\x7e]{1,512}$/.test(userAgent)) {
    return "execution.desktop.fidelity.userAgent on local-cdp must be at most 512 printable ASCII characters. Shorten it or remove non-ASCII characters.";
  }
  return undefined;
}
