import type { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { CDPSession, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { prepareLocalCdpRun } from "../../../src/routes/computer-use/local-cdp.js";
import { prepareSelectedOutputDirectory } from "../../../src/run/contained-output.js";
import type { StudyConfig } from "../../../src/study/types.js";
import type { LocalCdpExecutorHandle } from "../../../src/substrates/local-cdp/executor.js";
import {
  startLocalCdpMediaSession,
  startMjpegVideoRecorder,
} from "../../../src/substrates/local-cdp/media.js";
import type { DesktopParticipantRun } from "../../../src/routes/computer-use/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "humanish-media-resilience-"));
  tempDirs.push(dir);
  return dir;
}

function makeMinimalMp4(durationMs = 5_000): Buffer {
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
  ]);
  const mvhd = Buffer.alloc(28);
  mvhd.writeUInt32BE(28, 0);
  mvhd.write("mvhd", 4, "ascii");
  mvhd.writeUInt32BE(1000, 20);
  mvhd.writeUInt32BE(durationMs, 24);
  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write("moov", 4, "ascii");
  mvhd.copy(moov, 8);
  return Buffer.concat([ftyp, moov, Buffer.alloc(128, 0x11)]);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("local-cdp media resilience, scroll zoom, backpressure sync and study desktop wiring", () => {
  it("translates scrolled viewport zoom coordinates for CDP clip while keeping viewport-relative grid labels", async () => {
    const dir = await makeTempDir();
    const clips: Array<Record<string, unknown>> = [];
    const cdp = {
      on: vi.fn(),
      off: vi.fn(),
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.captureScreenshot") {
          if (params?.clip) clips.push(params.clip as Record<string, unknown>);
          return { data: Buffer.from("fake-jpeg").toString("base64") };
        }
        return {};
      }),
    } as unknown as Pick<CDPSession, "send" | "on" | "off">;

    const evalCalls: unknown[] = [];
    const page = {
      evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
        evalCalls.push(arg);
        if (arg === undefined) return { x: 120, y: 450 };
        return "scrolled-annotated-b64";
      }),
    } as unknown as Page;

    const session = await startLocalCdpMediaSession({
      cdp,
      page,
      width: 1000,
      height: 800,
      outputDir: dir,
      hasFfmpegFn: async () => false,
    });
    const zoom = await session.captureZoomCropNorm1000(100, 200, 300, 250);
    expect(zoom.region).toEqual({ x: 100, y: 160, width: 300, height: 200 });
    expect(clips[0]).toEqual({ x: 220, y: 610, width: 300, height: 200, scale: 2 });
    expect(evalCalls[1]).toMatchObject({ x: 100, y: 160, w: 300, h: 200 });
    await session.finalize();
  });

  it("cleans up screencast and encoder when WAV finalization fails, and cleans partial video on encoder error", async () => {
    const dir = await makeTempDir();
    const stopCalled = vi.fn();
    let partialFile = "";
    const cdp = {
      on: vi.fn(),
      off: vi.fn(),
      send: vi.fn(async (method: string) => {
        if (method === "Page.captureScreenshot")
          return { data: Buffer.from("jpg").toString("base64") };
        if (method === "Page.stopScreencast") stopCalled();
        return {};
      }),
    } as unknown as Pick<CDPSession, "send" | "on" | "off">;
    const page = { evaluate: vi.fn(async () => ({ x: 0, y: 0 })) } as unknown as Page;

    // Case 1: WAV finalization throws -> CDP screencast and videoRecorder still stop cleanly.
    const videoStopSpy = vi.fn(async () => null);
    const s1 = await startLocalCdpMediaSession({
      cdp,
      page,
      width: 1280,
      height: 800,
      outputDir: dir,
      hasFfmpegFn: async () => true,
      startVideoFn: (opts) => ({
        outputPath: opts.outputPath,
        startedAtMs: Date.now(),
        recordedFrames: () => 2,
        stop: videoStopSpy,
      }),
    });
    vi.spyOn(s1.recorder, "finalizeWav").mockImplementation(() => {
      throw new Error("ENOSPC: no space left on device");
    });
    await expect(s1.finalize()).rejects.toThrow(/ENOSPC/);
    expect(stopCalled).toHaveBeenCalledTimes(1);
    expect(videoStopSpy).toHaveBeenCalledTimes(1);

    // Case 2: Encoder exits non-zero after writing partial file -> partial file removed & distinct error.
    const s2 = await startLocalCdpMediaSession({
      cdp,
      page,
      width: 1280,
      height: 800,
      outputDir: dir,
      hasFfmpegFn: async () => true,
      startVideoFn: (opts) => {
        partialFile = opts.outputPath;
        return {
          outputPath: opts.outputPath,
          startedAtMs: Date.now(),
          recordedFrames: () => 5,
          stop: async () => {
            await writeFile(opts.outputPath, Buffer.from("corrupt-partial"));
            return null;
          },
        };
      },
    });
    const res2 = await s2.finalize();
    expect(res2.mp4Path).toBeNull();
    expect(res2.muxError).toContain("encoding failed");
    await expect(stat(partialFile)).rejects.toThrow(/ENOENT/);
  });
});

describe("local-cdp bounded CDP deadlines, backpressure frame sync and desktop live-media wiring", () => {
  it("bounds never-resolving CDP startup and rollback calls within cdpTimeoutMs", async () => {
    const dir = await makeTempDir();
    const page = { evaluate: vi.fn(async () => ({ x: 0, y: 0 })) } as unknown as Page;

    // Startup Page.startScreencast hangs forever -> times out cleanly.
    const hungStartCdp = {
      on: vi.fn(),
      off: vi.fn(),
      send: vi.fn(() => new Promise(() => {})),
    } as unknown as Pick<CDPSession, "send" | "on" | "off">;
    await expect(
      startLocalCdpMediaSession({
        cdp: hungStartCdp,
        page,
        width: 1280,
        height: 800,
        outputDir: dir,
        cdpTimeoutMs: 40,
      }),
    ).rejects.toThrow(/Page\.startScreencast timed out/);

    // Rollback Page.stopScreencast hangs forever -> original error still rejects promptly.
    const hungStopCdp = {
      on: vi.fn(),
      off: vi.fn(),
      send: vi.fn((method: string) => {
        if (method === "Page.stopScreencast") return new Promise(() => {});
        if (method === "Page.captureScreenshot")
          return Promise.resolve({ data: Buffer.from("jpg").toString("base64") });
        return Promise.resolve({});
      }),
    } as unknown as Pick<CDPSession, "send" | "on" | "off">;
    await expect(
      startLocalCdpMediaSession({
        cdp: hungStopCdp,
        page,
        width: 1280,
        height: 800,
        outputDir: dir,
        cdpTimeoutMs: 40,
        hasFfmpegFn: async () => true,
        startVideoFn: () => {
          throw new Error("spawn failed");
        },
      }),
    ).rejects.toThrow(/spawn failed/);
  });

  it("preserves wall-clock video frame count across stdin backpressure stalls", async () => {
    const dir = await makeTempDir();
    let nowMs = 1_000;
    const fakeProc = new EventEmitter() as ChildProcessWithoutNullStreams & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
    };
    fakeProc.stdin = new PassThrough({ highWaterMark: 1 });
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.kill = vi.fn(() => true);

    const frame = Buffer.alloc(16, 0xaa);
    const recorder = startMjpegVideoRecorder({
      outputPath: path.join(dir, "video.mp4"),
      width: 640,
      height: 480,
      fps: 10,
      getLatestFrame: () => frame,
      now: () => nowMs,
      spawnFn: (() => fakeProc) as unknown as typeof spawn,
    });

    // Advance 500ms while stdin is stalled (nobody reading PassThrough -> write returns false).
    await new Promise((r) => setTimeout(r, 120));
    nowMs += 500;
    // Now drain stdin: recorder must catch up wall-clock frame slots (~6 frames for 500ms @ 10fps).
    fakeProc.stdin.resume();
    await new Promise((r) => setTimeout(r, 120));
    expect(recorder.recordedFrames()).toBeGreaterThanOrEqual(5);

    fakeProc.emit("close", 0);
    await recorder.stop();
  });
});

describe("local-cdp study desktop live-media wiring", () => {
  it("wires local-cdp live media session into study desktop prepare/open/finalize and records desktop.mp4", async () => {
    const dir = await makeTempDir();
    const artifactRoot = await prepareSelectedOutputDirectory(dir, dir);
    const fakeExecutor = {
      executor: {
        observe: async () => ({ screenshot: Buffer.alloc(0), stateSignature: "s0" }),
        execute: async () => {},
      },
      page: { evaluate: vi.fn(async () => ({ x: 0, y: 0 })) } as unknown as Page,
      cdp: { on: vi.fn(), off: vi.fn(), send: vi.fn(async () => ({})) } as unknown as CDPSession,
      width: 1280,
      height: 800,
      userDataDir: dir,
      browser: { familyLabel: "chrome", executablePath: "/usr/bin/chrome" },
      readGeometry: async () => ({ appliedMethods: [] }),
      getTelemetry: () => ({
        paced: true,
        pointer: "glide" as const,
        bootMs: 10,
        totalActions: 0,
        charKeystrokes: 0,
        glideMoves: 0,
        userDataDir: dir,
        browser: { familyLabel: "chrome", executablePath: "/usr/bin/chrome" },
      }),
      close: async () => ({ status: "released" as const, userDataDirRemoved: true }),
    } as unknown as LocalCdpExecutorHandle;

    const config = {
      id: "live-voice-study",
      subject: { source: "app-url", appUrl: "http://127.0.0.1:4123" },
      actor: { type: "computer-use", provider: "google", model: "gemini-live-1" },
      execution: { target: "local-cdp" },
    } as unknown as StudyConfig;

    const localRun = prepareLocalCdpRun({
      cwd: dir,
      config,
      createExecutor: async () => fakeExecutor,
      startMediaSession: async (opts) => {
        const mp4 = path.join(opts.outputDir, "recording.mp4");
        const wav = path.join(opts.outputDir, "think-aloud.wav");
        return {
          recorder: {
            sampleRate: 24_000,
            resetStart: vi.fn(),
            appendPcm: vi.fn(),
            finalizeWav: vi.fn(),
          } as unknown as Awaited<ReturnType<typeof startLocalCdpMediaSession>>["recorder"],
          clockOriginMs: 1_700_000_000_000,
          ffmpegMissing: false,
          getLatestJpegB64: () => "b64-frame",
          captureFreshJpegB64: async () => "b64-frame",
          captureZoomCropNorm1000: async () => ({
            region: { x: 0, y: 0, width: 100, height: 100 },
            jpegB64: "zoom-b64",
          }),
          finalize: async () => {
            await writeFile(mp4, makeMinimalMp4(6_000));
            await writeFile(wav, Buffer.alloc(128));
            return {
              mp4Path: mp4,
              wavPath: wav,
              wav: { path: wav, durationSec: 6, speechDurationSec: 3, totalBytes: 128 },
              ffmpegMissing: false,
            };
          },
        };
      },
    });

    const warnings: string[] = [];
    const run = {
      planned: {
        id: "p1",
        index: 0,
        device: { name: "desktop", preset: { width: 1280, height: 800 } },
        limits: {},
      },
    } as unknown as DesktopParticipantRun;

    const desktop = localRun.localDesktop.desktop(run, warnings, artifactRoot);
    await desktop.prepare();
    const ready = await desktop.openSession();
    expect(ready.liveMedia).toBeDefined();
    expect(ready.liveMedia?.session.getLatestJpegB64()).toBe("b64-frame");
    await desktop.finalize({ failed: false });
    await localRun.close();

    const snap = desktop.snapshot();
    expect(snap.recording).toMatchObject({
      schema: "humanish.desktop-recording.v1",
      path: "recordings/p1/desktop.mp4",
      durationMs: 6_000,
      audioSources: ["speaker-output"],
      complete: true,
    });
    expect((await stat(path.join(dir, "recordings/p1/desktop.mp4"))).size).toBeGreaterThan(0);
  });
});

describe("local-cdp even mobile dimensions, stop frame flush and shutdown WAV fallback", () => {
  it("rounds odd mobile dimensions to even for libx264, flushes pending frames on stop, and preserves WAV path on mux failure", async () => {
    const dir = await makeTempDir();
    const spawnArgs: string[][] = [];
    let nowMs = 1_000;
    const fakeProc = new EventEmitter() as ChildProcessWithoutNullStreams & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
    };
    fakeProc.stdin = new PassThrough({ highWaterMark: 1 });
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.kill = vi.fn(() => true);
    fakeProc.stdin.on("finish", () => fakeProc.emit("close", 0));

    const rec = startMjpegVideoRecorder({
      outputPath: path.join(dir, "mobile.mp4"),
      width: 375,
      height: 667,
      fps: 10,
      getLatestFrame: () => Buffer.alloc(16, 0xbb),
      now: () => nowMs,
      spawnFn: ((_cmd: string, args: string[]) => {
        spawnArgs.push(args);
        return fakeProc;
      }) as unknown as typeof spawn,
    });
    expect(spawnArgs[0]).toContain(
      "scale=376:668:force_original_aspect_ratio=decrease,pad=376:668:(ow-iw)/2:(oh-ih)/2",
    );

    // Advance 400ms while backpressured, call stop(), then drain: stop() must flush target frames before ending stdin.
    await new Promise((r) => setTimeout(r, 120));
    nowMs += 400;
    const stopPromise = rec.stop();
    fakeProc.stdin.resume();
    const outPath = await stopPromise;
    expect(outPath).toBe(path.join(dir, "mobile.mp4"));
    expect(rec.recordedFrames()).toBeGreaterThanOrEqual(5);

    // Verify local-cdp shutdown publishes recording evidence via desktop finalizer and uses bundle WAV path on mux failure.
    const artifactRoot = await prepareSelectedOutputDirectory(dir, dir);
    const warnings: string[] = [];
    const fakeExec = {
      executor: {
        observe: async () => ({ screenshot: Buffer.alloc(0), stateSignature: "s0" }),
        execute: async () => {},
      },
      page: { evaluate: vi.fn(async () => ({ x: 0, y: 0 })) } as unknown as Page,
      cdp: { on: vi.fn(), off: vi.fn(), send: vi.fn(async () => ({})) } as unknown as CDPSession,
      width: 375,
      height: 667,
      userDataDir: dir,
      browser: { familyLabel: "chrome", executablePath: "/usr/bin/chrome" },
      readGeometry: async () => ({ appliedMethods: [] }),
      getTelemetry: () => ({
        paced: true,
        pointer: "glide" as const,
        bootMs: 10,
        totalActions: 0,
        charKeystrokes: 0,
        glideMoves: 0,
        userDataDir: dir,
        browser: { familyLabel: "chrome", executablePath: "/usr/bin/chrome" },
      }),
      close: async () => ({ status: "released" as const, userDataDirRemoved: true }),
    } as unknown as LocalCdpExecutorHandle;

    const localRun = prepareLocalCdpRun({
      cwd: dir,
      config: {
        id: "shutdown-wav-study",
        subject: { source: "app-url", appUrl: "http://127.0.0.1:4123" },
        actor: { type: "computer-use", provider: "google", model: "gemini-live-1" },
        execution: { target: "local-cdp" },
      } as unknown as StudyConfig,
      createExecutor: async () => fakeExec,
      startMediaSession: async (opts) => {
        const wav = path.join(opts.outputDir, "think-aloud.wav");
        return {
          recorder: {
            sampleRate: 24_000,
            resetStart: vi.fn(),
            appendPcm: vi.fn(),
            finalizeWav: vi.fn(),
          } as unknown as Awaited<ReturnType<typeof startLocalCdpMediaSession>>["recorder"],
          clockOriginMs: 1_700_000_000_000,
          ffmpegMissing: false,
          getLatestJpegB64: () => null,
          captureFreshJpegB64: async () => null,
          captureZoomCropNorm1000: async () => ({
            region: { x: 0, y: 0, width: 80, height: 80 },
            jpegB64: "",
          }),
          finalize: async () => {
            await writeFile(wav, Buffer.alloc(128));
            return {
              mp4Path: null,
              wavPath: wav,
              wav: { path: wav, durationSec: 2, speechDurationSec: 1, totalBytes: 128 },
              ffmpegMissing: false,
              muxError: "encoder failed",
              hint: `Saved spoken audio to ${wav}; video mux failed (encoder failed).`,
            };
          },
        };
      },
    });
    const run = {
      planned: {
        id: "p2",
        index: 0,
        device: { name: "mobile", preset: { width: 375, height: 667 } },
        limits: {},
      },
    } as unknown as DesktopParticipantRun;
    const desktop = localRun.localDesktop.desktop(run, warnings, artifactRoot);
    await desktop.prepare();
    // Simulate shutdown closing before desktop.finalize() is explicitly invoked.
    await localRun.close();
    expect((await stat(path.join(dir, "recordings/p2/think-aloud.wav"))).size).toBe(128);
    expect(warnings[0]).toContain("recordings/p2/think-aloud.wav");
    expect(warnings[0]).toContain("video mux failed.");
    expect(warnings[0]).not.toContain(os.tmpdir());
  });
});

describe("local-cdp backpressure frame chronology and throwing muxFn WAV preservation", () => {
  it("fills overdue backpressure slots with the prior frame before introducing a newer frame, and preserves WAV if muxFn throws", async () => {
    const dir = await makeTempDir();
    let nowMs = 1_000;
    const frameA = Buffer.alloc(16, 0x11);
    const frameB = Buffer.alloc(16, 0x22);
    let currentFrame = frameA;
    const chunks: Buffer[] = [];
    const fakeProc = new EventEmitter() as ChildProcessWithoutNullStreams & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
    };
    fakeProc.stdin = new PassThrough({ highWaterMark: 1 });
    fakeProc.stdin.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.kill = vi.fn(() => true);
    fakeProc.stdin.on("finish", () => fakeProc.emit("close", 0));

    // Pause before draining so initial tick backpressures after Frame A.
    fakeProc.stdin.pause();
    const rec = startMjpegVideoRecorder({
      outputPath: path.join(dir, "chrono.mp4"),
      width: 640,
      height: 480,
      fps: 10,
      getLatestFrame: () => currentFrame,
      now: () => nowMs,
      spawnFn: (() => fakeProc) as unknown as typeof spawn,
    });
    await new Promise((r) => setTimeout(r, 120));
    // Now a new frame arrives after 400ms of stall; overdue slots must carry frameA, final slot frameB.
    nowMs += 400;
    currentFrame = frameB;
    const stopPromise = rec.stop();
    fakeProc.stdin.resume();
    await stopPromise;

    const allBytes = Buffer.concat(chunks);
    const frameCount = allBytes.byteLength / 16;
    expect(frameCount).toBeGreaterThanOrEqual(5);
    expect(allBytes.subarray(0, 16).equals(frameA)).toBe(true);
    expect(allBytes.subarray(16, 32).equals(frameA)).toBe(true);
    expect(allBytes.subarray((frameCount - 1) * 16).equals(frameB)).toBe(true);

    // Throwing muxFn must still return a structured WAV-only result instead of rejecting.
    const cdp = {
      on: vi.fn(),
      off: vi.fn(),
      send: vi.fn(async (method: string) =>
        method === "Page.captureScreenshot" ? { data: Buffer.from("jpg").toString("base64") } : {},
      ),
    } as unknown as Pick<CDPSession, "send" | "on" | "off">;
    const page = { evaluate: vi.fn(async () => ({ x: 0, y: 0 })) } as unknown as Page;
    const session = await startLocalCdpMediaSession({
      cdp,
      page,
      width: 640,
      height: 480,
      outputDir: dir,
      hasFfmpegFn: async () => true,
      startVideoFn: (opts) => ({
        outputPath: opts.outputPath,
        startedAtMs: Date.now(),
        recordedFrames: () => 2,
        stop: async () => {
          await writeFile(opts.outputPath, Buffer.from("video"));
          return opts.outputPath;
        },
      }),
      muxFn: async () => {
        throw new Error("unexpected mux crash");
      },
    });
    const res = await session.finalize();
    expect(res.mp4Path).toBeNull();
    expect(res.muxError).toContain("unexpected mux crash");
    expect((await stat(res.wavPath)).size).toBeGreaterThan(0);
  });
});
