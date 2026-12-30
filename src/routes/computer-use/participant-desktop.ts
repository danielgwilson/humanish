import type { CuaExecutor } from "../../actors/computer-use/loop.js";
import type { LocalCdpMediaSession } from "../../substrates/local-cdp/media.js";
import type { DesktopParticipantRun, ParticipantRunOutcome } from "./types.js";
import type { StudyCommsEmail, StudyCommsRecipient } from "../../study/types.js";
import type { PreparedOutputRoot } from "../../run/contained-output.js";
import { recipientParticipantId } from "../../study/parse/comms.js";

/** Live CDP media recorder and viewport geometry attached to a voice participant desktop. */
export interface LiveMediaAttachment {
  readonly session: LocalCdpMediaSession;
  readonly width: number;
  readonly height: number;
}

/**
 * A prepared desktop supplies participant input and observation, its inbox location, and a
 * checkpoint callback when it keeps something per turn (the hosted desktop's network log marks).
 */
export interface ReadyParticipantDesktop {
  executor: CuaExecutor;
  inbox?: { url: string; address?: string; receiving?: boolean };
  /** Called with the turn's number after each checkpoint screenshot; see LoopRunOptions. */
  onCheckpoint?: (turnNumber: number) => void;
  /** Attached live CDP screencast + PCM audio session when running a voice participant. */
  liveMedia?: LiveMediaAttachment;
}

/** Existing bundle fields. Provider-specific facts remain optional and must be measured. */
export type ParticipantDesktopEvidence = {
  /** The substrate confirmed the desktop was released (an E2B kill or a local VM shutdown). The participant
   *  outcome records it as `killed`. */
  released: boolean;
  /**
   * Why the desktop itself ended the session, in words a person reads, when the substrate knows:
   * a local desktop Docker killed for memory. It replaces the session's error for a participant
   * who did not pass.
   */
  desktopFailure?: string;
} & Pick<
  ParticipantRunOutcome,
  | "sandboxId"
  | "sandboxRelease"
  | "desktopDurationMs"
  | "desktopResources"
  | "streamUrlPresent"
  | "subjectCommit"
  | "desktopBrowser"
  | "desktopGeometry"
  | "stateStepRecords"
  | "phaseRecords"
  | "failureCode"
  | "commsArtifactPath"
  | "recording"
  | "desktopFiles"
  | "networkLog"
>;

/**
 * The desktop one participant runs on, owned from preparation through final evidence collection.
 * Call methods sequentially: prepare, openSession, then finalize in a finally block.
 * finalize must be idempotent, record unavailable evidence/cleanup as warnings, and not throw.
 * A constructor must not acquire resources. Participant/model behavior stays in the runner.
 *
 * The implementations (the hosted E2B desktop, the local VM, the in-process executor) live in
 * src/routes/computer-use/: each composes the provider primitives in src/substrates/ (the E2B
 * sandbox, local VMs, the Shell) with route concerns such as subject provisioning, comms and the
 * participant plan. src/substrates/ holds only the primitives.
 */
export interface ParticipantDesktop {
  prepare(): Promise<void>;
  openSession(): Promise<ReadyParticipantDesktop>;
  finalize(options: { failed: boolean }): Promise<void>;
  snapshot(): ParticipantDesktopEvidence;
}

/** Builds one participant's desktop. The factory must not acquire anything; prepare does. */
export type ParticipantDesktopFactory = (
  run: DesktopParticipantRun,
  warnings: string[],
  artifactRoot: PreparedOutputRoot,
) => ParticipantDesktop;

/** The participant's addressed comms recipient, when one exists: the gate and the address source for the
 *  inbox instruction. A participant told to check an inbox it can never receive into would stall,
 *  so no addressed recipient means no instruction. */
export function inboxRecipientFor(
  commsEmail: StudyCommsEmail,
  participantId: string,
): StudyCommsRecipient | undefined {
  return (commsEmail.recipients ?? []).find(
    (recipient) =>
      recipientParticipantId(recipient) === participantId && recipient.address !== undefined,
  );
}

/** True when a participant has a declared comms recipient with an address, so the drain can actually match the
 *  mail the persona will be told to read. Gates the inbox instruction to participants that can receive
 *  mail; a participant told to check an inbox it can never receive into would just stall. */
export function participantHasInboxRecipient(
  commsEmail: StudyCommsEmail,
  participantId: string,
): boolean {
  return inboxRecipientFor(commsEmail, participantId) !== undefined;
}
