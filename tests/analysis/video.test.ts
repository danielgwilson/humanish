import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveAutomaticAnalysis } from "../../src/analysis/automatic-config.js";
import { captureEvidence } from "../../src/analysis/evidence.js";
import { runAnalysis } from "../../src/analysis/execute.js";
import type { AnalysisFetch } from "../../src/analysis/provider.js";
import { analyzeRun } from "../../src/analysis/service.js";
import type {
  AnalysisConfig,
  AnalysisInput,
  AnalysisVideoInput,
} from "../../src/analysis/types.js";
import {
  DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
  DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
  discoverRunVideos,
  estimateVideoInputTokens,
  isMp4Buffer,
  parseMp4DurationMs,
  resolveVideoAnalysisTier,
  selectAnchorImagesForVideo,
  videoAnalysisInstructions,
} from "../../src/analysis/video.js";
import {
  VideoPreparationError,
  prepareVideosForAnalysis,
  withPreparedRequestVideos,
  type PrepareVideosOptions,
  type PreparedVideoSession,
  type VideoApiFetch,
} from "../../src/analysis/video-transport.js";
import type { RunBundle } from "../../src/run/bundle.js";
import { runDryRun } from "../../src/run/dry-run.js";
import { resolveRunPath } from "../../src/run/locate.js";
import { RunSecrets } from "../../src/run/secrets.js";
import { syntheticResult } from "./fixtures.js";

const tempDirs: string[] = [];

/** Minimal valid ISO MP4 `ftyp` + `moov/mvhd` container followed by synthetic payload bytes. */
function makeSyntheticMp4(payloadBytes = 1024, durationMs = 25_000): Buffer {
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
  return Buffer.concat([ftyp, moov, Buffer.alloc(payloadBytes, 0x42)]);
}

async function createSyntheticRun(options: { withVideo?: boolean; videoBytes?: number } = {}) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-video-analysis-"));
  tempDirs.push(cwd);
  await cp(path.resolve("fixtures/minimal-app"), cwd, { recursive: true });
  await runDryRun({ cwd, dryRun: true, runId: "video-study" });
  const runRoot = path.join(cwd, ".humanish/runs/video-study");
  const bundle = JSON.parse(await readFile(path.join(runRoot, "run.json"), "utf8")) as RunBundle;
  bundle.mode = "live";
  bundle.streams[0]!.status = "complete";

  if (options.withVideo) {
    const rel = "recordings/p1/desktop.mp4";
    const abs = path.join(runRoot, rel);
    const mp4 = makeSyntheticMp4(options.videoBytes ?? 2048);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, mp4);
    bundle.streams[0]!.recording = {
      schema: "humanish.desktop-recording.v1",
      path: rel,
      mimeType: "video/mp4",
      startedAt: "2026-12-30T07:00:00.000Z",
      durationMs: 25_000,
      bytes: mp4.byteLength,
      audioSources: ["speaker-output"],
      complete: true,
    };
    bundle.streams[0]!.artifacts.push({
      label: "Desktop recording",
      path: rel,
      kind: "recording",
    });
  }
  await writeFile(path.join(runRoot, "run.json"), JSON.stringify(bundle, null, 2) + "\n");
  await rm(path.join(runRoot, "status.json"), { force: true });
  const prepared = (await resolveRunPath(cwd, "video-study"))!;
  const input = await captureEvidence(prepared, await readFile(path.join(runRoot, "run.json")));
  return { cwd, runRoot, prepared, bundle, input };
}

function makeGeminiAnalysisFetch(input: AnalysisInput) {
  const calls: Array<{
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }> = [];
  const fetch: AnalysisFetch = async (url, init) => {
    calls.push({
      url,
      headers: init.headers,
      body: JSON.parse(init.body) as Record<string, unknown>,
    });
    return new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ text: JSON.stringify(syntheticResult(input)) }] },
          },
        ],
        usageMetadata: {
          promptTokenCount: 8_000,
          candidatesTokenCount: 600,
          totalTokenCount: 8_600,
        },
      }),
    );
  };
  return { fetch, calls };
}

function makeOpenAiVideoFetch(input: AnalysisInput) {
  const calls: Array<{
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }> = [];
  const fetch: AnalysisFetch = async (url, init) => {
    calls.push({
      url,
      headers: init.headers,
      body: JSON.parse(init.body) as Record<string, unknown>,
    });
    return new Response(
      JSON.stringify({
        id: "resp_video_1",
        status: "completed",
        output: [
          { type: "video_metadata_call", id: "vm_1", status: "completed", file_id: "file-vid001" },
          { type: "video_metadata_call_output", id: "vm_out_1", status: "completed" },
          { type: "video_read_call", id: "vr_1", status: "completed", file_id: "file-vid001" },
          { type: "video_read_call_output", id: "vr_out_1", status: "completed" },
          {
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: JSON.stringify(syntheticResult(input)) }],
          },
        ],
        usage: { input_tokens: 9_000, output_tokens: 700, total_tokens: 9_700 },
      }),
    );
  };
  return { fetch, calls };
}

function makeMockGeminiFilesFetch(options: { pollProcessingOnce?: boolean } = {}) {
  const ops: Array<{ method: string; url: string }> = [];
  let polls = 0;
  const videoFetch: VideoApiFetch = async (url, init) => {
    ops.push({ method: init.method, url });
    if (init.method === "POST" && url.endsWith("/upload/v1beta/files")) {
      return {
        ok: true,
        status: 200,
        headers: {
          get: (name) =>
            name.toLowerCase() === "x-goog-upload-url"
              ? "https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=abc123"
              : null,
        },
        json: async () => ({}),
        text: async () => "",
      };
    }
    if (init.method === "POST" && url.includes("upload_id=abc123")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          file: {
            name: "files/vid_abc123",
            uri: "https://generativelanguage.googleapis.com/v1beta/files/vid_abc123",
            state: options.pollProcessingOnce ? "PROCESSING" : "ACTIVE",
          },
        }),
        text: async () => "",
      };
    }
    if (init.method === "GET" && url.endsWith("/v1beta/files/vid_abc123")) {
      polls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          name: "files/vid_abc123",
          uri: "https://generativelanguage.googleapis.com/v1beta/files/vid_abc123",
          state: polls >= 1 ? "ACTIVE" : "PROCESSING",
        }),
        text: async () => "",
      };
    }
    if (init.method === "DELETE" && url.endsWith("/v1beta/files/vid_abc123")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({}),
        text: async () => "",
      };
    }
    return {
      ok: false,
      status: 404,
      headers: { get: () => null },
      json: async () => ({}),
      text: async () => "not found",
    };
  };
  return { videoFetch, ops };
}

function makeMockOpenAiFilesFetch() {
  const ops: Array<{ method: string; url: string }> = [];
  const videoFetch: VideoApiFetch = async (url, init) => {
    ops.push({ method: init.method, url });
    if (init.method === "POST" && url === "https://api.openai.com/v1/files") {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ id: "file-vid001" }),
        text: async () => "",
      };
    }
    if (init.method === "DELETE" && url === "https://api.openai.com/v1/files/file-vid001") {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ deleted: true }),
        text: async () => "",
      };
    }
    return {
      ok: false,
      status: 404,
      headers: { get: () => null },
      json: async () => ({}),
      text: async () => "not found",
    };
  };
  return { videoFetch, ops };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("video discovery, validation, token estimation and tier routing", () => {
  it("validates MP4 headers, estimates video tokens and formats provider instructions", () => {
    const mp4 = makeSyntheticMp4(512, 30_000);
    expect(isMp4Buffer(mp4)).toBe(true);
    expect(parseMp4DurationMs(mp4)).toBe(30_000);
    expect(isMp4Buffer(Buffer.from("not-an-mp4-file"))).toBe(false);

    const video: AnalysisVideoInput = {
      streamId: "p1",
      path: "recordings/p1/desktop.mp4",
      sha256: "a".repeat(64),
      bytes: mp4.byteLength,
      mimeType: "video/mp4",
      durationMs: 30_000,
      hasAudio: true,
      data: mp4,
    };
    expect(estimateVideoInputTokens([video], "gemini")).toBe(9_000);
    expect(estimateVideoInputTokens([video], "openai")).toBe(10_500);
    expect(Number.isNaN(estimateVideoInputTokens([{ ...video, durationMs: null }], "gemini"))).toBe(
      true,
    );
    expect(videoAnalysisInstructions([video], "gemini")).toContain("spoken think-aloud audio");
    expect(videoAnalysisInstructions([video], "openai")).toContain("video_read tool");
  });

  it("spread-selects anchor screenshots for video-covered streams without dropping uncovered streams", () => {
    const evidence = Array.from({ length: 12 }, (_, idx) => ({
      id: `e${idx}`,
      streamId: idx < 10 ? "p1" : "p2",
      eventId: `ev-${idx}`,
      kind: "capture",
      text: "",
      quoteEligible: false,
      at: null,
      elapsedMs: idx * 1000,
      frame: idx,
      capture: null,
    }));
    const images = evidence.map((e) => ({
      evidenceId: e.id,
      dataUrl: "data:image/jpeg;base64,AA==",
    }));
    const kept = selectAnchorImagesForVideo(images, evidence, new Set(["p1"]), 4);
    expect(kept.filter((i) => Number(i.evidenceId.slice(1)) < 10)).toHaveLength(4);
    expect(kept.filter((i) => Number(i.evidenceId.slice(1)) >= 10)).toHaveLength(2);
  });
});

describe("video tier routing and declared bundle discovery", () => {
  it("routes Tier 1 Gemini on opt-in/Gemini provider, Tier 2 OpenAI opt-in, and preserves OpenAI default boundary", () => {
    // Unflagged OpenAI-default call never silently switches providers to Google.
    expect(
      resolveVideoAnalysisTier({
        hasVideos: true,
        env: { GEMINI_API_KEY: "synthetic-gemini-key", OPENAI_API_KEY: "synthetic-openai-key" },
      }),
    ).toEqual({ tier: "none" });

    // Explicit --video-analysis (or allowProviderSwitch) without pinned provider uses Tier 1 Gemini when key exists.
    expect(
      resolveVideoAnalysisTier({
        hasVideos: true,
        videoAnalysis: true,
        env: { GEMINI_API_KEY: "synthetic-gemini-key", OPENAI_API_KEY: "synthetic-openai-key" },
      }),
    ).toEqual({
      tier: "gemini",
      model: DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
      defaultSwitched: true,
    });

    expect(
      resolveVideoAnalysisTier({
        hasVideos: true,
        allowProviderSwitch: true,
        env: { GEMINI_API_KEY: "synthetic-gemini-key" },
      }),
    ).toEqual({
      tier: "gemini",
      model: DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
      defaultSwitched: true,
    });

    expect(
      resolveVideoAnalysisTier({
        hasVideos: true,
        explicitProvider: "google",
        env: { GEMINI_API_KEY: "synthetic-gemini-key" },
      }),
    ).toEqual({
      tier: "gemini",
      model: DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
      defaultSwitched: true,
    });

    expect(
      resolveVideoAnalysisTier({
        hasVideos: true,
        explicitProvider: "openai",
        videoAnalysis: true,
        env: { OPENAI_API_KEY: "synthetic-openai-key" },
      }),
    ).toEqual({
      tier: "openai",
      model: DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
      defaultSwitched: true,
    });

    // OpenAI without --video-analysis stays on screenshot+transcript analysis.
    expect(
      resolveVideoAnalysisTier({
        hasVideos: true,
        explicitProvider: "openai",
        env: { OPENAI_API_KEY: "synthetic-openai-key" },
      }),
    ).toEqual({ tier: "none" });

    // Screenshot-only runs and --no-video-analysis never activate video tiers.
    expect(
      resolveVideoAnalysisTier({ hasVideos: false, env: { GEMINI_API_KEY: "AIza-test" } }),
    ).toEqual({ tier: "none" });
    expect(
      resolveVideoAnalysisTier({
        hasVideos: true,
        videoAnalysis: false,
        env: { GEMINI_API_KEY: "synthetic-gemini-key" },
      }),
    ).toEqual({ tier: "none" });
  });

  it("discovers only declared complete MP4 recordings, ignores undeclared files, and refuses symlinks or non-MP4 files", async () => {
    const noVideo = await createSyntheticRun({ withVideo: false });
    await writeFile(path.join(noVideo.runRoot, "recording.mp4"), makeSyntheticMp4(512));
    const rechecked = await captureEvidence(
      noVideo.prepared,
      await readFile(path.join(noVideo.runRoot, "run.json")),
    );
    expect(rechecked.videos).toBeUndefined();

    const withVideo = await createSyntheticRun({ withVideo: true });
    expect(withVideo.input.videos).toHaveLength(1);
    expect(withVideo.input.videos?.[0]?.mimeType).toBe("video/mp4");

    const incompleteBundle = structuredClone(withVideo.bundle);
    incompleteBundle.streams[0]!.recording!.complete = false;
    const incompleteOmissions = new Set<string>();
    const incompleteVideos = await discoverRunVideos(
      withVideo.prepared,
      incompleteBundle,
      withVideo.input.coverage.includedStreamIds,
      incompleteOmissions,
    );
    expect(incompleteVideos).toEqual([]);
    expect([...incompleteOmissions].some((o) => o.includes("incomplete"))).toBe(true);

    // Non-MP4 bytes at declared recording path produce an omission and no attached video.
    const badPath = path.join(withVideo.runRoot, "recordings/p1/desktop.mp4");
    await writeFile(badPath, Buffer.from("plain text not mp4"));
    const omissions = new Set<string>();
    const rejected = await discoverRunVideos(
      withVideo.prepared,
      withVideo.bundle,
      withVideo.input.coverage.includedStreamIds,
      omissions,
    );
    expect(rejected).toEqual([]);
    expect([...omissions].some((o) => o.includes("not valid MP4"))).toBe(true);

    // Symlinked recording file is refused by bounded reader.
    const outside = path.join(withVideo.cwd, "outside.mp4");
    await writeFile(outside, makeSyntheticMp4(512));
    await rm(badPath);
    await symlink(outside, badPath);
    const symlinkOmissions = new Set<string>();
    const symlinked = await discoverRunVideos(
      withVideo.prepared,
      withVideo.bundle,
      withVideo.input.coverage.includedStreamIds,
      symlinkOmissions,
    );
    expect(symlinked).toEqual([]);
    expect([...symlinkOmissions].some((o) => o.includes("unavailable or unsafe"))).toBe(true);
  });
});

describe("Tier 1 Gemini and Tier 2 OpenAI video analysis end-to-end", () => {
  it("runs Tier 1 gemini-helium inline base64 under threshold with zero Files API calls", async () => {
    const { input } = await createSyntheticRun({ withVideo: true, videoBytes: 2048 });
    const { fetch, calls } = makeGeminiAnalysisFetch(input);
    const videoFetch = vi.fn<VideoApiFetch>();
    const config: AnalysisConfig = {
      provider: "gemini",
      model: DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
      question: null,
      maxCostUsd: 5,
      timeoutMs: 30_000,
      maxOutputTokens: 8192,
    };

    const artifact = await runAnalysis(input, config, {
      apiKey: "synthetic-gemini-key",
      fetch,
      videoFetch,
      videoInlineMaxBytes: 100_000,
    });
    expect(artifact.status).toBe("partial");
    expect(artifact.error).toBeNull();
    expect(videoFetch).not.toHaveBeenCalled();
    expect(calls[0]!.url).toContain("models/gemini-helium:generateContent");
    const parts = (calls[0]!.body.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!
      .parts;
    const inlinePart = parts.find(
      (p) => (p.inlineData as { mimeType?: string } | undefined)?.mimeType === "video/mp4",
    )?.inlineData as { data?: string } | undefined;
    expect(inlinePart?.data).toBeDefined();
    expect(isMp4Buffer(Buffer.from(inlinePart!.data!, "base64"))).toBe(true);
  });

  it("uploads to Gemini Files API above threshold, polls active state, and deletes the file even if generateContent fails", async () => {
    const { input } = await createSyntheticRun({ withVideo: true, videoBytes: 4096 });
    const { videoFetch, ops } = makeMockGeminiFilesFetch({ pollProcessingOnce: true });
    const { fetch, calls } = makeGeminiAnalysisFetch(input);
    const config: AnalysisConfig = {
      provider: "gemini",
      model: DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
      question: null,
      maxCostUsd: 5,
      timeoutMs: 30_000,
      maxOutputTokens: 8192,
    };

    // Success path: resumable upload -> GET `ACTIVE` poll -> generateContent with fileData -> `DELETE`.
    const opts: PrepareVideosOptions = {
      provider: "gemini",
      model: DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
      apiKey: "synthetic-gemini-key",
      videos: input.videos!,
      timeoutMs: 30_000,
      inlineMaxBytes: 128,
      fetchFn: videoFetch,
      delayFn: async () => {},
    };
    const preparedSession: PreparedVideoSession = await prepareVideosForAnalysis(opts);
    expect(preparedSession.uploadedGeminiFiles).toEqual(["files/vid_abc123"]);
    expect(preparedSession.attachments[0]?.geminiFileUri).toBe(
      "https://generativelanguage.googleapis.com/v1beta/files/vid_abc123",
    );
    expect((await preparedSession.cleanup()).deleted).toEqual(["files/vid_abc123"]);

    // Full runAnalysis path through Files API + cleanup.
    ops.length = 0;
    const artifact = await runAnalysis(input, config, {
      apiKey: "synthetic-gemini-key",
      fetch,
      videoFetch,
      videoInlineMaxBytes: 128,
    });
    expect(artifact.error).toBeNull();
    const parts = (calls[0]!.body.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!
      .parts;
    expect(
      parts.some(
        (p) =>
          (p.fileData as { fileUri?: string } | undefined)?.fileUri ===
          "https://generativelanguage.googleapis.com/v1beta/files/vid_abc123",
      ),
    ).toBe(true);
    expect(
      ops.some((o) => o.method === "DELETE" && o.url.endsWith("/v1beta/files/vid_abc123")),
    ).toBe(true);

    // Failure path: generateContent HTTP 500 still triggers guaranteed `DELETE` cleanup.
    ops.length = 0;
    const failingFetch: AnalysisFetch = async () => new Response("upstream error", { status: 500 });
    const failed = await runAnalysis(input, config, {
      apiKey: "synthetic-gemini-key",
      fetch: failingFetch,
      videoFetch,
      videoInlineMaxBytes: 128,
    });
    expect(failed.status).toBe("failed");
    expect(
      ops.some((o) => o.method === "DELETE" && o.url.endsWith("/v1beta/files/vid_abc123")),
    ).toBe(true);
  });
});

describe("Tier 2 OpenAI video_read, auto-tier promotion and secret scrubbing", () => {
  it("runs Tier 2 opt-in OpenAI gpt-6.3-astra video_read and deletes the uploaded file afterward", async () => {
    const { input } = await createSyntheticRun({ withVideo: true, videoBytes: 2048 });
    const { fetch, calls } = makeOpenAiVideoFetch(input);
    const { videoFetch, ops } = makeMockOpenAiFilesFetch();
    const config: AnalysisConfig = {
      provider: "openai",
      model: DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
      question: null,
      maxCostUsd: 5,
      timeoutMs: 30_000,
      maxOutputTokens: 8192,
      videoAnalysis: true,
    };

    const artifact = await runAnalysis(input, config, {
      apiKey: "synthetic-openai-key",
      fetch,
      videoFetch,
    });
    expect(artifact.error).toBeNull();
    expect(artifact.status).toBe("partial");
    expect(calls[0]!.body.tools).toEqual([{ type: "video_read", execution: "server" }]);
    expect(calls[0]!.body.tool_choice).toBeUndefined();
    const content = (calls[0]!.body.input as Array<{ content: Array<Record<string, unknown>> }>)[0]!
      .content;
    expect(content).toContainEqual({
      type: "input_video_reference",
      execution: "server",
      file_id: "file-vid001",
    });
    expect(ops).toEqual([
      { method: "POST", url: "https://api.openai.com/v1/files" },
      { method: "DELETE", url: "https://api.openai.com/v1/files/file-vid001" },
    ]);
  });

  it("promotes analyzeRun to Tier 1 gemini-helium when video analysis is opted in with a Gemini key", async () => {
    vi.stubEnv("GEMINI_API_KEY", "synthetic-auto-tier1-key");
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-key");
    const { cwd, input } = await createSyntheticRun({ withVideo: true, videoBytes: 2048 });
    const { fetch, calls } = makeGeminiAnalysisFetch(input);

    const res = await analyzeRun(
      cwd,
      "video-study",
      {
        config: {
          model: DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
          question: null,
          maxCostUsd: 5,
          timeoutMs: 30_000,
          maxOutputTokens: 8192,
          videoAnalysis: true,
        },
        videoAnalysisAutoTier: { videoAnalysis: true },
      },
      { fetch, videoInlineMaxBytes: 100_000 },
    );
    expect(res).toMatchObject({ ok: true });
    expect(calls[0]!.url).toContain("models/gemini-helium:generateContent");
  });

  it("scrubs secrets and returns stable VideoPreparationError codes on upload failures", async () => {
    const { input } = await createSyntheticRun({ withVideo: true, videoBytes: 2048 });
    const failingVideoFetch: VideoApiFetch = async () => ({
      ok: false,
      status: 403,
      headers: { get: () => null },
      json: async () => ({}),
      text: async () => "forbidden",
    });
    const secrets = new RunSecrets(["synthetic-secret-999"]);
    const result = await withPreparedRequestVideos<{ ok: true } | { ok: false; code: string }>(
      {
        config: {
          provider: "gemini",
          model: DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
          question: null,
          maxCostUsd: 5,
          timeoutMs: 30_000,
          maxOutputTokens: 8192,
        },
        videos: input.videos,
        apiKey: "synthetic-secret-999",
        inlineMaxBytes: 16,
        secrets,
        videoFetch: failingVideoFetch,
      },
      async () => ({ ok: true as const }),
      (error) => {
        expect(error).toBeInstanceOf(VideoPreparationError);
        expect(error.code).toBe("video_upload_failed");
        expect(error.httpStatus).toBe(403);
        expect(error.message).not.toContain("synthetic-secret-999");
        return { ok: false as const, code: error.code };
      },
    );
    expect(result).toEqual({ ok: false, code: "video_upload_failed" });
  });
});

describe("OpenAI video model refusal and video_read inspection verification", () => {
  it("refuses incompatible explicit OpenAI video models and rejects skipped video_read responses", async () => {
    const badCfg = resolveAutomaticAnalysis({
      provider: "openai",
      model: "gpt-6.1-sol",
      maxCostUsd: 2,
      videoAnalysis: true,
    });
    expect(badCfg.ok).toBe(false);
    if (!badCfg.ok) expect(badCfg.message).toContain(DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL);

    const { input } = await createSyntheticRun({ withVideo: true, videoBytes: 2048 });
    const skipVideoFetch: AnalysisFetch = async () =>
      new Response(
        JSON.stringify({
          id: "resp_no_video_read",
          status: "completed",
          output: [
            {
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: JSON.stringify(syntheticResult(input)) }],
            },
          ],
          usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
        }),
      );
    const { videoFetch: oaiFiles } = makeMockOpenAiFilesFetch();
    const skippedRes = await runAnalysis(
      input,
      {
        provider: "openai",
        model: DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
        question: null,
        maxCostUsd: 5,
        timeoutMs: 30_000,
        maxOutputTokens: 8192,
        videoAnalysis: true,
      },
      { apiKey: "synthetic-openai-key", fetch: skipVideoFetch, videoFetch: oaiFiles },
    );
    expect(skippedRes.status).toBe("failed");
    expect(skippedRes.error).toBe("analysis_invalid_response");
  });
});
