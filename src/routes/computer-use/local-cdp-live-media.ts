// Local CDP live voice media lifecycle helpers: starting, publishing MP4 or WAV fallback,
// and fail-closed temp-directory cleanup accounting for `gemini-live-1` participants.

import { createReadStream } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { DEFAULT_GEMINI_LIVE_MODEL } from "../../actors/computer-use/gemini-live-wire.js";
import { parseMp4DurationMs, VIDEO_ANALYSIS_MAX_FILE_BYTES } from "../../analysis/video.js";
import { collectDesktopRecording } from "../../evidence/desktop-recording-artifact.js";
import {
  assertSafeOutputPathSegment,
  prepareContainedOutputFile,
  type PreparedOutputRoot,
} from "../../run/contained-output.js";
import type { StudyConfig } from "../../study/types.js";
import type { LocalCdpExecutorHandle } from "../../substrates/local-cdp/executor.js";
import {
  missingFfmpegAudioHint,
  type LocalCdpMediaSession,
  type LocalCdpMediaSessionOptions,
} from "../../substrates/local-cdp/media.js";
import type { ParticipantDesktopEvidence } from "./participant-desktop.js";

export interface LocalCdpLiveMediaState {
  readonly pendingMediaStarts: Set<Promise<void>>;
  readonly mediaSessions: Set<LocalCdpMediaSession>;
  readonly mediaTempDirs: Set<string>;
  shuttingDown: boolean;
}

async function removeTrackedMediaTempDir(
  state: LocalCdpLiveMediaState,
  dir: string | undefined,
  warnings: string[],
): Promise<void> {
  if (!dir) return;
  try {
    await rm(dir, { recursive: true, force: true });
    state.mediaTempDirs.delete(dir);
  } catch {
    warnings.push("Local CDP temporary media directory removal is unconfirmed.");
  }
}

async function copyContainedWavFallback(args: {
  readonly artifactRoot: PreparedOutputRoot;
  readonly participantId: string;
  readonly wavPath: string;
}): Promise<string> {
  assertSafeOutputPathSegment(args.participantId, "Recording participant");
  const wavRelPath = `recordings/${args.participantId}/think-aloud.wav`;
  const wavDest = await prepareContainedOutputFile(args.artifactRoot, wavRelPath);
  await copyFile(args.wavPath, wavDest);
  return wavRelPath;
}

/** Start a local CDP screencast + PCM voice media session when the study runs `gemini-live-1`. */
export async function startLocalCdpLiveMediaIfNeeded(args: {
  readonly config: StudyConfig;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly state: LocalCdpLiveMediaState;
  readonly startMediaSession: (
    options: LocalCdpMediaSessionOptions,
  ) => Promise<LocalCdpMediaSession>;
  readonly session: LocalCdpExecutorHandle;
  readonly width: number;
  readonly height: number;
  readonly warnings: string[];
}): Promise<{ mediaSession?: LocalCdpMediaSession; mediaTempDir?: string }> {
  const { state } = args;
  const actor = args.config.actor;
  const isLiveVoiceParticipant =
    actor?.type !== "local-agent" &&
    actor?.model === DEFAULT_GEMINI_LIVE_MODEL &&
    (actor?.provider === undefined || actor?.provider === "google");
  if (!isLiveVoiceParticipant || state.shuttingDown) return {};

  let result: { mediaSession?: LocalCdpMediaSession; mediaTempDir?: string } = {};
  const startOp = (async () => {
    let mediaTempDir: string | undefined;
    try {
      mediaTempDir = await mkdtemp(path.join(os.tmpdir(), "humanish-live-media-"));
      state.mediaTempDirs.add(mediaTempDir);
      const mediaSession = await args.startMediaSession({
        cdp: args.session.cdp,
        page: args.session.page,
        width: args.width,
        height: args.height,
        outputDir: mediaTempDir,
        ...(args.env === undefined ? {} : { env: args.env }),
      });
      if (state.shuttingDown) {
        await mediaSession.finalize().catch(() => undefined);
        await removeTrackedMediaTempDir(state, mediaTempDir, args.warnings);
        return;
      }
      state.mediaSessions.add(mediaSession);
      result = { mediaSession, mediaTempDir };
    } catch {
      await removeTrackedMediaTempDir(state, mediaTempDir, args.warnings);
      args.warnings.push(
        "Local CDP live media recording did not start; continuing without MP4 audio recording.",
      );
    }
  })();
  state.pendingMediaStarts.add(startOp);
  try {
    await startOp;
  } finally {
    state.pendingMediaStarts.delete(startOp);
  }
  return result;
}

async function publishLiveMediaOutput(args: {
  readonly state: LocalCdpLiveMediaState;
  readonly mediaSession: LocalCdpMediaSession;
  readonly mediaTempDir: string | undefined;
  readonly artifactRoot: PreparedOutputRoot;
  readonly participantId: string;
  readonly evidence: ParticipantDesktopEvidence;
  readonly warnings: string[];
}): Promise<void> {
  const { state, mediaSession, mediaTempDir, artifactRoot, participantId, evidence, warnings } =
    args;
  try {
    const mediaResult = await mediaSession.finalize();
    state.mediaSessions.delete(mediaSession);
    if (mediaResult.mp4Path) {
      try {
        const info = await stat(mediaResult.mp4Path);
        const parsedDuration =
          info.size <= VIDEO_ANALYSIS_MAX_FILE_BYTES
            ? parseMp4DurationMs(await readFile(mediaResult.mp4Path))
            : null;
        const durationMs =
          parsedDuration ?? Math.max(1_000, Math.round(mediaResult.wav.durationSec * 1000));
        evidence.recording = await collectDesktopRecording(
          artifactRoot,
          participantId,
          async (destination) => {
            await pipeline(createReadStream(mediaResult.mp4Path!), destination);
            return {
              mimeType: "video/mp4",
              startedAt: new Date(mediaSession.clockOriginMs).toISOString(),
              durationMs,
              bytes: info.size,
              audioSources: ["speaker-output"],
              complete: true,
            };
          },
        );
        return;
      } catch {
        try {
          const wavRelPath = await copyContainedWavFallback({
            artifactRoot,
            participantId,
            wavPath: mediaResult.wavPath,
          });
          warnings.push(`Saved spoken audio to ${wavRelPath}; MP4 publication failed.`);
          return;
        } catch {
          warnings.push("Local CDP MP4 and WAV publication failed; continuing without recording.");
          return;
        }
      }
    }
    try {
      const wavRelPath = await copyContainedWavFallback({
        artifactRoot,
        participantId,
        wavPath: mediaResult.wavPath,
      });
      warnings.push(
        mediaResult.ffmpegMissing
          ? missingFfmpegAudioHint(wavRelPath)
          : mediaResult.muxError
            ? `Saved spoken audio to ${wavRelPath}; video mux failed.`
            : `Saved spoken audio to ${wavRelPath}.`,
      );
    } catch {
      warnings.push("Local CDP WAV publication failed; continuing without spoken audio recording.");
    }
  } catch {
    state.mediaSessions.delete(mediaSession);
    warnings.push("Local CDP live media finalization failed; continuing without MP4 recording.");
  } finally {
    await removeTrackedMediaTempDir(state, mediaTempDir, warnings);
  }
}

/** Finalize an active local CDP voice media session (or clean up its temp dir) into the run bundle. */
export async function releaseLocalCdpLiveMedia(args: {
  readonly state: LocalCdpLiveMediaState;
  readonly mediaSession: LocalCdpMediaSession | undefined;
  readonly mediaTempDir: string | undefined;
  readonly artifactRoot: PreparedOutputRoot;
  readonly participantId: string;
  readonly evidence: ParticipantDesktopEvidence;
  readonly warnings: string[];
}): Promise<void> {
  if (args.mediaSession !== undefined) {
    await publishLiveMediaOutput({
      state: args.state,
      mediaSession: args.mediaSession,
      mediaTempDir: args.mediaTempDir,
      artifactRoot: args.artifactRoot,
      participantId: args.participantId,
      evidence: args.evidence,
      warnings: args.warnings,
    });
  } else {
    await removeTrackedMediaTempDir(args.state, args.mediaTempDir, args.warnings);
  }
}
