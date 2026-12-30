// Wall-clock synced 24 kHz PCM recorder, mjpeg-to-h264 video capture, ffmpeg audio/video muxing,
// detached-canvas 2x zoom grid annotation, and CDP screencast media session coordination.
// When ffmpeg is absent, spoken audio is always preserved as `think-aloud.wav` with structured
// metadata and an actionable user hint instead of failing or dropping audio.

import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { rename, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { CDPSession, Page } from "playwright-core";
import { SyncPcmRecorder, buildWavBuffer, type WavSummary } from "./pcm-wav.js";
import {
  annotateZoomCropNorm1000,
  captureScrolledZoomCrop,
  clampZoomRegionNorm1000,
  runWithMediaTimeout,
} from "./zoom-crop.js";

export { SyncPcmRecorder, annotateZoomCropNorm1000, buildWavBuffer, clampZoomRegionNorm1000 };

const execFileAsync = promisify(execFile);

interface FfmpegCheckOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly execFileFn?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
  ) => Promise<unknown>;
}

/** Check whether `ffmpeg` is executable on the configured environment path. */
export async function hasFfmpeg(options: FfmpegCheckOptions = {}): Promise<boolean> {
  const run = options.execFileFn ?? execFileAsync;
  try {
    await run("ffmpeg", ["-version"], {
      timeout: 3_000,
      maxBuffer: 64 * 1024,
      ...(options.env === undefined ? {} : { env: options.env as NodeJS.ProcessEnv }),
    });
    return true;
  } catch {
    return false;
  }
}

interface VideoRecorderHandle {
  readonly outputPath: string;
  readonly startedAtMs: number;
  recordedFrames(): number;
  stop(): Promise<string | null>;
}

interface MjpegVideoRecorderOptions {
  readonly outputPath: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly getLatestFrame: () => Buffer | null;
  readonly now?: () => number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly spawnFn?: typeof spawn;
}

function buildMjpegFfmpegArgs(
  encWidth: number,
  encHeight: number,
  effectiveFps: number,
  outputPath: string,
): string[] {
  return [
    "-y",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "-framerate",
    String(effectiveFps),
    "-i",
    "pipe:0",
    "-vf",
    `scale=${encWidth}:${encHeight}:force_original_aspect_ratio=decrease,pad=${encWidth}:${encHeight}:(ow-iw)/2:(oh-ih)/2`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "ultrafast",
    "-crf",
    "23",
    outputPath,
  ];
}

/** Pipe JPEG screenshots at a steady wall-clock cadence into an H.264 MP4 via ffmpeg. */
export function startMjpegVideoRecorder(options: MjpegVideoRecorderOptions): VideoRecorderHandle {
  if (!Number.isFinite(options.fps) || options.fps <= 0) {
    throw new RangeError("fps must be a positive finite number.");
  }
  const now = options.now ?? Date.now;
  const effectiveFps = Math.max(1, Math.min(25, Math.round(options.fps)));
  const encWidth = options.width % 2 === 0 ? options.width : options.width + 1;
  const encHeight = options.height % 2 === 0 ? options.height : options.height + 1;
  const startedAtMs = now();
  let frames = 0;
  let stopping = false;
  let stopped = false;
  let finalTargetFrames: number | null = null;
  let stdinEnded = false;

  mkdirSync(path.dirname(options.outputPath), { recursive: true });
  const spawnImpl = options.spawnFn ?? spawn;
  const proc: ChildProcessWithoutNullStreams = spawnImpl(
    "ffmpeg",
    buildMjpegFfmpegArgs(encWidth, encHeight, effectiveFps, options.outputPath),
    {
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      ...(options.env === undefined ? {} : { env: options.env as NodeJS.ProcessEnv }),
    },
  );
  let exited = false;
  let exitCode: number | null = null;
  let waitingDrain = false;
  let onProcessDone: ((code: number | null) => void) | null = null;
  const markExited = (code: number | null) => {
    if (exited) return;
    exited = true;
    exitCode = code;
    onProcessDone?.(code);
  };
  const endStdinOnce = () => {
    if (stdinEnded) return;
    stdinEnded = true;
    try {
      proc.stdin.end();
    } catch {
      markExited(null);
    }
  };
  const maxCatchupPerFlush = effectiveFps * 5;
  let lastWrittenFrame: Buffer | null = null;
  const flushDueFrames = () => {
    if (stopped || exited || waitingDrain || stdinEnded || !proc.stdin.writable) return;
    const latestBuf = options.getLatestFrame();
    if (!latestBuf) {
      if (stopping) endStdinOnce();
      return;
    }
    const elapsedMs = Math.max(0, now() - startedAtMs);
    const dueFrames = finalTargetFrames ?? Math.floor((elapsedMs * effectiveFps) / 1000) + 1;
    let written = 0;
    while (frames < dueFrames && written < maxCatchupPerFlush) {
      if (stopped || exited || waitingDrain || stdinEnded || !proc.stdin.writable) return;
      // Fill missed backpressure slots with the prior observed frame so a newly arrived frame
      // does not appear earlier in the video timeline than it actually occurred.
      const frameToWrite =
        frames + 1 < dueFrames && lastWrittenFrame !== null ? lastWrittenFrame : latestBuf;
      try {
        const ok = proc.stdin.write(frameToWrite);
        lastWrittenFrame = frameToWrite;
        frames += 1;
        written += 1;
        if (!ok) {
          waitingDrain = true;
          return;
        }
      } catch {
        return;
      }
    }
    if (stopping) {
      if (frames >= dueFrames || written === 0 || !proc.stdin.writable) endStdinOnce();
      else setImmediate(flushDueFrames);
    }
  };
  proc.stdin.on("error", () => {});
  proc.stdin.on("drain", () => {
    waitingDrain = false;
    flushDueFrames();
  });
  proc.stdout.resume();
  proc.stderr.resume();
  proc.on("error", () => markExited(null));
  proc.on("close", (code) => markExited(code));

  const intervalMs = Math.round(1000 / effectiveFps);
  const timer = setInterval(flushDueFrames, intervalMs);
  timer.unref?.();

  const resolveIfComplete = (code: number | null): string | null => {
    const reachedTarget = finalTargetFrames === null || frames >= finalTargetFrames;
    return code === 0 && frames > 0 && reachedTarget ? options.outputPath : null;
  };
  let stopPromise: Promise<string | null> | null = null;

  return {
    outputPath: options.outputPath,
    startedAtMs,
    recordedFrames: () => frames,
    stop(): Promise<string | null> {
      if (stopPromise) return stopPromise;
      stopping = true;
      clearInterval(timer);
      const hasFrame = frames > 0 || options.getLatestFrame() !== null;
      const target = hasFrame
        ? Math.max(frames, Math.floor((Math.max(0, now() - startedAtMs) * effectiveFps) / 1000) + 1)
        : 0;
      finalTargetFrames = target;
      if (exited) {
        stopped = true;
        stopPromise = Promise.resolve(resolveIfComplete(exitCode));
        return stopPromise;
      }
      stopPromise = new Promise((resolve) => {
        let done = false;
        const finish = (code: number | null) => {
          if (done) return;
          done = true;
          stopped = true;
          clearTimeout(killTimer);
          resolve(resolveIfComplete(code));
        };
        const killTimer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // Best effort teardown.
          }
          finish(null);
        }, 6_000);
        killTimer.unref?.();
        onProcessDone = finish;
        flushDueFrames();
        if (target === 0 || (!waitingDrain && frames >= target)) {
          endStdinOnce();
        }
      });
      return stopPromise;
    },
  };
}

/** Outcome of muxing a recorded video track with a spoken WAV audio track. */
export type MuxVideoAudioResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string; readonly ffmpegMissing?: boolean };

interface MuxVideoAudioOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly spawnFn?: typeof spawn;
  /** Maximum time in ms to wait for ffmpeg mux before killing the child. Default 60000 ms. */
  readonly timeoutMs?: number;
}

/** Mux a browser video track and a 24 kHz WAV think-aloud track into one faststart MP4 without truncating closing speech. */
export async function muxVideoAudio(
  videoMp4: string,
  audioWav: string,
  outMp4: string,
  options: MuxVideoAudioOptions = {},
): Promise<MuxVideoAudioResult> {
  mkdirSync(path.dirname(outMp4), { recursive: true });
  const spawnImpl = options.spawnFn ?? spawn;
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? 60_000);
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawnImpl(
        "ffmpeg",
        [
          "-y",
          "-i",
          videoMp4,
          "-i",
          audioWav,
          "-map",
          "0:v:0",
          "-map",
          "1:a:0",
          "-c:v",
          "copy",
          "-c:a",
          "aac",
          "-b:a",
          "128k",
          "-movflags",
          "+faststart",
          outMp4,
        ],
        {
          stdio: ["ignore", "ignore", "pipe"],
          detached: process.platform !== "win32",
          ...(options.env === undefined ? {} : { env: options.env as NodeJS.ProcessEnv }),
        },
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      resolve({
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
        ...(code === "ENOENT" ? { ffmpegMissing: true } : {}),
      });
      return;
    }
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: MuxVideoAudioResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolve(result);
    };
    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore kill races.
      }
      killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore kill races.
        }
        finish({ ok: false, reason: "ffmpeg mux timed out." });
      }, 2_000);
      killTimer.unref?.();
    }, timeoutMs);
    deadlineTimer.unref?.();
    let stderr = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 2_000) stderr += chunk.toString("utf8");
    });
    proc.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish({
        ok: false,
        reason: error.message,
        ...(code === "ENOENT" ? { ffmpegMissing: true } : {}),
      });
    });
    proc.on("close", (code) => {
      if (timedOut) finish({ ok: false, reason: "ffmpeg mux timed out." });
      else if (code === 0) finish({ ok: true, path: outMp4 });
      else finish({ ok: false, reason: `ffmpeg exited ${code}: ${stderr.slice(-300)}` });
    });
  });
}

/** Format the user-facing hint when `ffmpeg` is missing and spoken audio was preserved. */
export function missingFfmpegAudioHint(wavPath: string): string {
  return `Saved spoken audio to ${wavPath}; install ffmpeg to mux video+audio into MP4`;
}

/** Options for starting a local CDP screencast and 24 kHz voice media session. */
export interface LocalCdpMediaSessionOptions {
  readonly cdp: Pick<CDPSession, "send" | "on" | "off">;
  readonly page: Page;
  readonly width: number;
  readonly height: number;
  /** Directory where `think-aloud.wav` and the final MP4 are written. */
  readonly outputDir: string;
  /** Final muxed MP4 file name inside `outputDir`. Default `recording.mp4`. */
  readonly mp4FileName?: string;
  /** Spoken audio WAV file name inside `outputDir`. Default `think-aloud.wav`. */
  readonly wavFileName?: string;
  /** Video capture cadence in frames per second. Default 10. */
  readonly fps?: number;
  /** Screencast JPEG quality (1-100). Default 78. */
  readonly jpegQuality?: number;
  /** PCM audio sample rate in Hz. Default 24000. */
  readonly sampleRate?: number;
  /** Maximum time in ms to wait on bounded CDP startup, capture, and stop calls. Default 5000. */
  readonly cdpTimeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  /** Injectable test seams. */
  readonly hasFfmpegFn?: () => Promise<boolean>;
  readonly startVideoFn?: (options: MjpegVideoRecorderOptions) => VideoRecorderHandle;
  readonly muxFn?: (
    videoMp4: string,
    audioWav: string,
    outMp4: string,
  ) => Promise<MuxVideoAudioResult>;
}

/** Result returned when finalizing a local CDP voice media session, including missing-ffmpeg metadata. */
export interface LocalCdpMediaFinalizeResult {
  readonly mp4Path: string | null;
  readonly wavPath: string;
  readonly wav: WavSummary;
  readonly ffmpegMissing: boolean;
  readonly hint?: string;
  readonly muxError?: string;
  readonly videoOnlyPath?: string;
}

/** Active local CDP screencast and spoken audio recording session handle. */
export interface LocalCdpMediaSession {
  readonly recorder: SyncPcmRecorder;
  readonly clockOriginMs: number;
  readonly ffmpegMissing: boolean;
  getLatestJpegB64(): string | null;
  captureFreshJpegB64(quality?: number): Promise<string | null>;
  captureZoomCropNorm1000(
    nx: number,
    ny: number,
    nw: number,
    nh: number,
  ): Promise<{ region: { x: number; y: number; width: number; height: number }; jpegB64: string }>;
  finalize(): Promise<LocalCdpMediaFinalizeResult>;
}

const SAFE_MEDIA_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function resolveSessionMediaPath(outputDir: string, fileName: string, label: string): string {
  if (!SAFE_MEDIA_FILENAME.test(fileName) || fileName === "." || fileName === "..") {
    throw new RangeError(`${label} must be a plain file name inside outputDir.`);
  }
  return path.join(outputDir, fileName);
}

async function finalizeMediaTracks(args: {
  readonly videoOnly: string | null;
  readonly wav: WavSummary;
  readonly mp4Path: string;
  readonly tempMp4Path: string;
  readonly ffmpegMissing: boolean;
  readonly videoEncodeFailed?: boolean;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly muxFn: LocalCdpMediaSessionOptions["muxFn"];
}): Promise<LocalCdpMediaFinalizeResult> {
  const { videoOnly, wav, mp4Path, tempMp4Path, ffmpegMissing, videoEncodeFailed, env, muxFn } =
    args;
  if (ffmpegMissing) {
    return {
      mp4Path: null,
      wavPath: wav.path,
      wav,
      ffmpegMissing: true,
      hint: missingFfmpegAudioHint(wav.path),
    };
  }
  if (!videoOnly) {
    return {
      mp4Path: null,
      wavPath: wav.path,
      wav,
      ffmpegMissing: false,
      muxError: videoEncodeFailed
        ? "Screencast video encoding failed or timed out."
        : "No screencast video frames were recorded.",
      hint: videoEncodeFailed
        ? `Saved spoken audio to ${wav.path}; video encoder failed or timed out.`
        : `Saved spoken audio to ${wav.path}; video recording produced no frames.`,
    };
  }
  const mux =
    muxFn ??
    ((v: string, a: string, out: string) =>
      muxVideoAudio(v, a, out, env === undefined ? {} : { env }));
  let muxed: MuxVideoAudioResult;
  try {
    muxed = await mux(videoOnly, wav.path, tempMp4Path);
  } catch (error) {
    muxed = {
      ok: false,
      reason: error instanceof Error ? error.message : "ffmpeg mux failed.",
    };
  }
  if (muxed.ok) {
    try {
      await rename(muxed.path, mp4Path);
      await unlink(videoOnly).catch(() => undefined);
      return { mp4Path, wavPath: wav.path, wav, ffmpegMissing: false };
    } catch (error) {
      await unlink(tempMp4Path).catch(() => undefined);
      const reason = error instanceof Error ? error.message : "Could not publish muxed MP4.";
      return {
        mp4Path: null,
        wavPath: wav.path,
        wav,
        ffmpegMissing: false,
        muxError: reason,
        videoOnlyPath: videoOnly,
        hint: `Saved spoken audio to ${wav.path}; video mux failed (${reason}).`,
      };
    }
  }
  await unlink(tempMp4Path).catch(() => undefined);
  if (muxed.ffmpegMissing) {
    return {
      mp4Path: null,
      wavPath: wav.path,
      wav,
      ffmpegMissing: true,
      videoOnlyPath: videoOnly,
      hint: missingFfmpegAudioHint(wav.path),
    };
  }
  return {
    mp4Path: null,
    wavPath: wav.path,
    wav,
    ffmpegMissing: false,
    muxError: muxed.reason,
    videoOnlyPath: videoOnly,
    hint: `Saved spoken audio to ${wav.path}; video mux failed (${muxed.reason}).`,
  };
}

async function stopActiveMediaResources(args: {
  readonly cdp: Pick<CDPSession, "send" | "off">;
  readonly onFrame: (event: { data: string; sessionId: number }) => void;
  readonly screencastActive: boolean;
  readonly cdpStopTimeoutMs: number;
  readonly videoRecorder: VideoRecorderHandle | null;
  readonly videoOnlyPath: string;
}): Promise<{ videoOnly: string | null; videoEncodeFailed: boolean }> {
  if (args.screencastActive) {
    args.cdp.off("Page.screencastFrame", args.onFrame);
    await runWithMediaTimeout(
      args.cdp.send("Page.stopScreencast"),
      args.cdpStopTimeoutMs,
      "Page.stopScreencast",
    ).catch(() => {});
  }
  if (!args.videoRecorder) return { videoOnly: null, videoEncodeFailed: false };
  const framesRecorded = args.videoRecorder.recordedFrames();
  const videoOnly = await args.videoRecorder.stop().catch(() => null);
  if (videoOnly === null && framesRecorded > 0) {
    await unlink(args.videoOnlyPath).catch(() => undefined);
    return { videoOnly: null, videoEncodeFailed: true };
  }
  return { videoOnly, videoEncodeFailed: false };
}

function resolveMediaSessionPaths(options: LocalCdpMediaSessionOptions) {
  const { outputDir } = options;
  const wavPath = resolveSessionMediaPath(
    outputDir,
    options.wavFileName ?? "think-aloud.wav",
    "wavFileName",
  );
  const mp4Path = resolveSessionMediaPath(
    outputDir,
    options.mp4FileName ?? "recording.mp4",
    "mp4FileName",
  );
  if (path.resolve(wavPath) === path.resolve(mp4Path)) {
    throw new RangeError("wavFileName and mp4FileName must identify distinct files.");
  }
  const sessionId = randomUUID();
  return {
    wavPath,
    mp4Path,
    videoOnlyPath: path.join(outputDir, `.video-only-${sessionId}.mp4`),
    tempMp4Path: path.join(outputDir, `.mux-${sessionId}.mp4`),
  };
}

/**
 * Start a CDP `Page.startScreencast` + 24 kHz PCM voice recording session.
 * When `ffmpeg` is present, pipes frames to an H.264 track and atomically publishes `recording.mp4`.
 * When `ffmpeg` is absent, screencast frames still flow to live providers and `think-aloud.wav`
 * is preserved cleanly with `ffmpegMissing: true` and an actionable hint.
 */
export async function startLocalCdpMediaSession(
  options: LocalCdpMediaSessionOptions,
): Promise<LocalCdpMediaSession> {
  const { cdp, page, width, height } = options;
  const now = options.now ?? Date.now;
  const fps = options.fps ?? 10;
  const jpegQuality = options.jpegQuality ?? 78;
  const { wavPath, mp4Path, videoOnlyPath, tempMp4Path } = resolveMediaSessionPaths(options);

  const recorder = new SyncPcmRecorder(options.sampleRate ?? 24_000, now());
  let latestJpegB64: string | null = null;
  let latestJpegBuf: Buffer | null = null;
  let screencastActive = false;
  let screencastAttempted = false;
  let finalized: Promise<LocalCdpMediaFinalizeResult> | null = null;

  const onFrame = (event: { data: string; sessionId: number }): void => {
    latestJpegB64 = event.data;
    latestJpegBuf = Buffer.from(event.data, "base64");
    void cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
  };

  async function captureFreshJpegB64(quality = jpegQuality): Promise<string | null> {
    try {
      const result = (await runWithMediaTimeout(
        cdp.send("Page.captureScreenshot", { format: "jpeg", quality }),
        options.cdpTimeoutMs ?? 3_000,
        "Page.captureScreenshot",
      )) as { data: string };
      latestJpegB64 = result.data;
      latestJpegBuf = Buffer.from(result.data, "base64");
      return result.data;
    } catch {
      return latestJpegB64;
    }
  }

  const cdpTimeoutMs = options.cdpTimeoutMs ?? 5_000;
  const cdpStopTimeoutMs = Math.min(cdpTimeoutMs, 1_500);
  let ffmpegMissing = true;
  let videoRecorder: VideoRecorderHandle | null = null;
  cdp.on("Page.screencastFrame", onFrame);
  try {
    screencastAttempted = true;
    await runWithMediaTimeout(
      cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: jpegQuality,
        maxWidth: width,
        maxHeight: height,
        everyNthFrame: 1,
      }),
      cdpTimeoutMs,
      "Page.startScreencast",
    );
    screencastActive = true;
    await captureFreshJpegB64(Math.min(100, jpegQuality + 2));

    const checkFfmpeg =
      options.hasFfmpegFn ??
      (() => hasFfmpeg(options.env === undefined ? {} : { env: options.env }));
    const ffmpegAvailable = await checkFfmpeg();
    ffmpegMissing = !ffmpegAvailable;
    if (ffmpegAvailable) {
      const startVideo = options.startVideoFn ?? startMjpegVideoRecorder;
      videoRecorder = startVideo({
        outputPath: videoOnlyPath,
        width,
        height,
        fps,
        getLatestFrame: () => latestJpegBuf,
        now,
        ...(options.env === undefined ? {} : { env: options.env }),
      });
    }
  } catch (error) {
    cdp.off("Page.screencastFrame", onFrame);
    const stopped = await stopActiveMediaResources({
      cdp,
      onFrame,
      screencastActive: screencastActive || screencastAttempted,
      cdpStopTimeoutMs,
      videoRecorder,
      videoOnlyPath,
    });
    screencastActive = false;
    await unlink(stopped.videoOnly ?? videoOnlyPath).catch(() => undefined);
    throw error;
  }

  const clockOriginMs = videoRecorder?.startedAtMs ?? now();
  recorder.resetStart(clockOriginMs);

  const finalizeOnce = async (): Promise<LocalCdpMediaFinalizeResult> => {
    const wallMs = Math.max(1_000, now() - clockOriginMs);
    let wav: WavSummary | null = null;
    let wavError: unknown = null;
    let stopped = { videoOnly: null as string | null, videoEncodeFailed: false };
    try {
      wav = recorder.finalizeWav(wavPath, wallMs);
    } catch (error) {
      wavError = error;
    } finally {
      const wasActive = screencastActive;
      screencastActive = false;
      const activeRecorder = videoRecorder;
      videoRecorder = null;
      stopped = await stopActiveMediaResources({
        cdp,
        onFrame,
        screencastActive: wasActive,
        cdpStopTimeoutMs,
        videoRecorder: activeRecorder,
        videoOnlyPath,
      });
    }
    if (wavError !== null || wav === null) {
      if (stopped.videoOnly) await unlink(stopped.videoOnly).catch(() => undefined);
      throw wavError ?? new Error("WAV finalization failed.");
    }
    return finalizeMediaTracks({
      videoOnly: stopped.videoOnly,
      wav,
      mp4Path,
      tempMp4Path,
      ffmpegMissing,
      videoEncodeFailed: stopped.videoEncodeFailed,
      env: options.env,
      muxFn: options.muxFn,
    });
  };

  return {
    recorder,
    clockOriginMs,
    ffmpegMissing,
    getLatestJpegB64: () => latestJpegB64,
    captureFreshJpegB64,
    captureZoomCropNorm1000: (nx, ny, nw, nh) =>
      captureScrolledZoomCrop({
        cdp,
        page,
        width,
        height,
        timeoutMs: cdpTimeoutMs,
        nx,
        ny,
        nw,
        nh,
      }),
    finalize(): Promise<LocalCdpMediaFinalizeResult> {
      finalized ??= finalizeOnce();
      return finalized;
    },
  };
}
