import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { CDPSession, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SyncPcmRecorder,
  annotateZoomCropNorm1000,
  buildWavBuffer,
  hasFfmpeg,
  missingFfmpegAudioHint,
  muxVideoAudio,
  startLocalCdpMediaSession,
  startMjpegVideoRecorder,
} from "../../../src/substrates/local-cdp/media.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "humanish-local-cdp-media-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFakeCdp() {
  const emitter = new EventEmitter();
  const sent: Array<{ method: string; params: unknown }> = [];
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString("base64");
  const cdp = {
    send: vi.fn(async (method: string, params?: unknown) => {
      sent.push({ method, params });
      if (method === "Page.captureScreenshot") return { data: fakeJpeg };
      return {};
    }),
    on: ((event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
      return cdp;
    }) as unknown as CDPSession["on"],
    off: ((event: string, listener: (...args: unknown[]) => void) => {
      emitter.off(event, listener);
      return cdp;
    }) as unknown as CDPSession["off"],
  };
  return {
    cdp: cdp as unknown as Pick<CDPSession, "send" | "on" | "off">,
    emitter,
    sent,
    fakeJpeg,
  };
}

function createFakePage(returnB64 = "annotated-b64"): Page {
  return {
    evaluate: vi.fn(async () => returnB64),
  } as unknown as Page;
}

function createFakeChildProcess(closeCode: number | null, emitError?: NodeJS.ErrnoException) {
  const proc = new EventEmitter() as ChildProcessWithoutNullStreams & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = vi.fn(() => true);
  proc.stdin.on("finish", () => {
    if (emitError) proc.emit("error", emitError);
    else proc.emit("close", closeCode);
  });
  return proc;
}

describe("SyncPcmRecorder and WAV construction", () => {
  it("builds a valid RIFF/WAVE PCM header and pads wall-clock silence gaps", async () => {
    const dir = await makeTempDir();
    const raw = buildWavBuffer(Buffer.alloc(4800, 7), 24_000, 1, 16);
    expect(raw.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(raw.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(raw.readUInt32LE(24)).toBe(24_000);
    expect(raw.readUInt32LE(40)).toBe(4800);

    const recorder = new SyncPcmRecorder(24_000, 1_000);
    // 0.1s of speech at t=0.5s -> 0.5s silence padded before speech.
    recorder.appendPcm(Buffer.alloc(4800, 3), 1_500);
    // Odd-byte chunk is cleanly aligned down to 16-bit frame boundary.
    recorder.appendPcm(Buffer.alloc(5, 9), 1_550);
    const outPath = path.join(dir, "think-aloud.wav");
    const summary = recorder.finalizeWav(outPath, 2_000);
    expect(summary.path).toBe(outPath);
    expect(summary.durationSec).toBe(2);
    expect(summary.speechDurationSec).toBeGreaterThan(0);
    expect(summary.totalBytes).toBe(44 + 2 * 24_000 * 2);
    const onDisk = await readFile(outPath);
    expect(onDisk.subarray(0, 4).toString("ascii")).toBe("RIFF");
  });

  it("rejects non-positive sample rates", () => {
    expect(() => new SyncPcmRecorder(0)).toThrow(/positive integer/);
  });
});

describe("ffmpeg availability, video pipe, muxing and zoom annotation helpers", () => {
  it("detects ffmpeg presence and absence cleanly via execFile", async () => {
    expect(await hasFfmpeg({ execFileFn: async () => ({ stdout: "ffmpeg version 7" }) })).toBe(
      true,
    );
    expect(
      await hasFfmpeg({
        execFileFn: async () => {
          throw new Error("ENOENT");
        },
      }),
    ).toBe(false);
  });

  it("pipes frames to ffmpeg and returns output path on clean exit", async () => {
    const dir = await makeTempDir();
    const outMp4 = path.join(dir, "video.mp4");
    const fakeProc = createFakeChildProcess(0);
    const spawnFn = vi.fn(() => fakeProc) as unknown as typeof spawn;
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

    const recorder = startMjpegVideoRecorder({
      outputPath: outMp4,
      width: 1280,
      height: 800,
      fps: 25,
      getLatestFrame: () => jpeg,
      spawnFn,
    });
    await new Promise((r) => setTimeout(r, 95));
    const finished = await recorder.stop();
    expect(finished).toBe(outMp4);
    expect(recorder.recordedFrames()).toBeGreaterThan(0);
  });

  it("reports ffmpegMissing when muxVideoAudio hits ENOENT", async () => {
    const dir = await makeTempDir();
    const err = Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" });
    const spawnFn = vi.fn(() => {
      throw err;
    }) as unknown as typeof spawn;

    const result = await muxVideoAudio(
      path.join(dir, "v.mp4"),
      path.join(dir, "a.wav"),
      path.join(dir, "out.mp4"),
      { spawnFn },
    );
    expect(result).toEqual({
      ok: false,
      reason: "spawn ffmpeg ENOENT",
      ffmpegMissing: true,
    });
  });

  it("falls back to raw jpeg when page canvas annotation throws", async () => {
    const failingPage = {
      evaluate: vi.fn(async () => {
        throw new Error("detached");
      }),
    } as unknown as Page;
    const fallback = await annotateZoomCropNorm1000(
      failingPage,
      "raw-b64",
      { x: 0, y: 0, width: 200, height: 100 },
      { width: 1280, height: 800 },
    );
    expect(fallback).toBe("raw-b64");
  });
});

describe("startLocalCdpMediaSession", () => {
  it("preserves think-aloud.wav with ffmpegMissing=true and actionable hint when ffmpeg is absent", async () => {
    const dir = await makeTempDir();
    const { cdp, emitter, sent, fakeJpeg } = createFakeCdp();
    const page = createFakePage();
    let now = 50_000;

    const session = await startLocalCdpMediaSession({
      cdp,
      page,
      width: 1280,
      height: 800,
      outputDir: dir,
      now: () => now,
      hasFfmpegFn: async () => false,
    });

    expect(session.ffmpegMissing).toBe(true);
    expect(session.getLatestJpegB64()).toBe(fakeJpeg);
    expect(sent.map((s) => s.method)).toContain("Page.startScreencast");

    // Screencast frames still flow and get acknowledged even without ffmpeg.
    const nextJpeg = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]).toString("base64");
    emitter.emit("Page.screencastFrame", { data: nextJpeg, sessionId: 42 });
    expect(session.getLatestJpegB64()).toBe(nextJpeg);
    expect(sent).toContainEqual({ method: "Page.screencastFrameAck", params: { sessionId: 42 } });

    // Record spoken audio and finalize.
    now += 1_500;
    session.recorder.appendPcm(Buffer.alloc(9_600, 5), now);
    now += 1_000;
    const result = await session.finalize();

    expect(result.ffmpegMissing).toBe(true);
    expect(result.mp4Path).toBeNull();
    expect(result.wavPath).toBe(path.join(dir, "think-aloud.wav"));
    expect(result.hint).toBe(missingFfmpegAudioHint(result.wavPath));
    expect(result.hint).toContain("install ffmpeg to mux video+audio into MP4");
    expect((await stat(result.wavPath)).size).toBeGreaterThan(44);
    expect(sent.map((s) => s.method)).toContain("Page.stopScreencast");
  });

  it("muxes video + spoken audio into recording.mp4 and unlinks intermediate track when ffmpeg is present", async () => {
    const dir = await makeTempDir();
    const { cdp } = createFakeCdp();
    const page = createFakePage("annotated-zoom-b64");
    let intermediatePath = "";
    let now = 80_000;

    const session = await startLocalCdpMediaSession({
      cdp,
      page,
      width: 1280,
      height: 800,
      outputDir: dir,
      now: () => now,
      hasFfmpegFn: async () => true,
      startVideoFn: (opts) => {
        intermediatePath = opts.outputPath;
        return {
          outputPath: opts.outputPath,
          startedAtMs: now,
          recordedFrames: () => 12,
          stop: async () => {
            await writeFile(opts.outputPath, Buffer.from("fake-h264-track"));
            return opts.outputPath;
          },
        };
      },
      muxFn: async (_videoMp4, _audioWav, outMp4) => {
        await writeFile(outMp4, Buffer.from("fake-muxed-mp4"));
        return { ok: true, path: outMp4 };
      },
    });

    expect(session.ffmpegMissing).toBe(false);
    const zoom = await session.captureZoomCropNorm1000(250, 250, 300, 250);
    expect(zoom.jpegB64).toBe("annotated-zoom-b64");

    now += 2_000;
    session.recorder.appendPcm(Buffer.alloc(4_800, 2), now);
    const result = await session.finalize();
    expect(result.ffmpegMissing).toBe(false);
    expect(result.mp4Path).toBe(path.join(dir, "recording.mp4"));
    expect((await stat(result.mp4Path!)).size).toBeGreaterThan(0);
    expect((await stat(result.wavPath)).size).toBeGreaterThan(44);
    await expect(stat(intermediatePath)).rejects.toThrow(/ENOENT/);
  });

  it("preserves think-aloud.wav cleanly when muxing fails", async () => {
    const dir = await makeTempDir();
    const { cdp } = createFakeCdp();
    const page = createFakePage();

    const session = await startLocalCdpMediaSession({
      cdp,
      page,
      width: 1280,
      height: 800,
      outputDir: dir,
      hasFfmpegFn: async () => true,
      startVideoFn: (opts) => ({
        outputPath: opts.outputPath,
        startedAtMs: Date.now(),
        recordedFrames: () => 5,
        stop: async () => {
          await writeFile(opts.outputPath, Buffer.from("temp-video"));
          return opts.outputPath;
        },
      }),
      muxFn: async () => ({ ok: false, reason: "codec mismatch" }),
    });

    session.recorder.appendPcm(Buffer.alloc(4_800, 4));
    const result = await session.finalize();
    expect(result.mp4Path).toBeNull();
    expect(result.ffmpegMissing).toBe(false);
    expect(result.muxError).toBe("codec mismatch");
    expect(result.videoOnlyPath).toBeDefined();
    expect(result.hint).toContain("Saved spoken audio to");
    expect((await stat(result.wavPath)).size).toBeGreaterThan(44);
    await expect(stat(path.join(dir, "recording.mp4"))).rejects.toThrow(/ENOENT/);
  });
});

describe("startLocalCdpMediaSession path guards, rollback and hung-CDP resilience", () => {
  it("rejects traversal or colliding media output names", async () => {
    const dir = await makeTempDir();
    const { cdp } = createFakeCdp();
    const page = createFakePage();
    await expect(
      startLocalCdpMediaSession({
        cdp,
        page,
        width: 1280,
        height: 800,
        outputDir: dir,
        wavFileName: "../escape.wav",
      }),
    ).rejects.toThrow(/plain file name/);
    await expect(
      startLocalCdpMediaSession({
        cdp,
        page,
        width: 1280,
        height: 800,
        outputDir: dir,
        wavFileName: "same.mp4",
        mp4FileName: "same.mp4",
      }),
    ).rejects.toThrow(/distinct files/);
  });

  it("rolls back screencast on recorder startup failure and saves wav even when stopScreencast stalls", async () => {
    const dir = await makeTempDir();
    const { cdp, sent } = createFakeCdp();
    const page = createFakePage();

    await expect(
      startLocalCdpMediaSession({
        cdp,
        page,
        width: 1280,
        height: 800,
        outputDir: dir,
        hasFfmpegFn: async () => true,
        startVideoFn: () => {
          throw new Error("disk full");
        },
      }),
    ).rejects.toThrow(/disk full/);
    expect(sent.map((s) => s.method)).toContain("Page.stopScreencast");

    // Verify mux omits -shortest so closing audio is preserved, and times out stalled ffmpeg.
    const argsCaptured: string[][] = [];
    const stalledProc = new EventEmitter() as ChildProcessWithoutNullStreams & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: ReturnType<typeof vi.fn>;
    };
    stalledProc.stdin = new PassThrough();
    stalledProc.stdout = new PassThrough();
    stalledProc.stderr = new PassThrough();
    stalledProc.kill = vi.fn((sig?: number | NodeJS.Signals) => {
      if (sig === "SIGTERM") stalledProc.emit("close", null);
      return true;
    });
    const timedOut = await muxVideoAudio(
      path.join(dir, "v.mp4"),
      path.join(dir, "a.wav"),
      path.join(dir, "o.mp4"),
      {
        timeoutMs: 1_000,
        spawnFn: ((_cmd: string, args: string[]) => {
          argsCaptured.push(args);
          return stalledProc;
        }) as unknown as typeof spawn,
      },
    );
    expect(argsCaptured[0]).not.toContain("-shortest");
    expect(timedOut).toEqual({ ok: false, reason: "ffmpeg mux timed out." });
  });
});
