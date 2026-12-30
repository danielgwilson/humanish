import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runAutomaticAnalysis } from "../../src/analysis/automatic.js";
import { resolveAutomaticAnalysis } from "../../src/analysis/automatic-config.js";
import { captureEvidence } from "../../src/analysis/evidence.js";
import { runAnalysis } from "../../src/analysis/execute.js";
import type { AnalysisFetch } from "../../src/analysis/provider.js";
import { analyzeRun } from "../../src/analysis/service.js";
import {
  DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
  DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
  discoverRunVideos,
  parseMp4DurationMs,
  resolveVideoAnalysisTier,
} from "../../src/analysis/video.js";
import type { VideoApiFetch } from "../../src/analysis/video-transport.js";
import type { RunBundle } from "../../src/run/bundle.js";
import { runDryRun } from "../../src/run/dry-run.js";
import { resolveRunPath } from "../../src/run/locate.js";
import { syntheticResult } from "./fixtures.js";

const tempDirs: string[] = [];

function makeMp4WithDuration(durationMs: number, payloadBytes = 512): Buffer {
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

function makeFtypOnlyMp4(): Buffer {
  return Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
  ]);
}

async function createRun(
  options: {
    withVideo?: boolean;
    mp4?: Buffer;
    declaredDurationMs?: number;
    complete?: boolean;
  } = {},
) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-video-edge-"));
  tempDirs.push(cwd);
  await cp(path.resolve("fixtures/minimal-app"), cwd, { recursive: true });
  await runDryRun({ cwd, dryRun: true, runId: "edge-study" });
  const runRoot = path.join(cwd, ".humanish/runs/edge-study");
  const bundle = JSON.parse(await readFile(path.join(runRoot, "run.json"), "utf8")) as RunBundle;
  bundle.mode = "live";
  bundle.streams[0]!.status = "complete";
  if (options.withVideo) {
    const rel = "recordings/p1/desktop.mp4";
    const mp4 = options.mp4 ?? makeMp4WithDuration(25_000);
    await mkdir(path.dirname(path.join(runRoot, rel)), { recursive: true });
    await writeFile(path.join(runRoot, rel), mp4);
    bundle.streams[0]!.recording = {
      schema: "humanish.desktop-recording.v1",
      path: rel,
      mimeType: "video/mp4",
      startedAt: "2026-12-30T07:00:00.000Z",
      durationMs: options.declaredDurationMs ?? 25_000,
      bytes: mp4.byteLength,
      audioSources: ["speaker-output"],
      complete: options.complete ?? true,
    };
    bundle.streams[0]!.artifacts.push({ label: "Desktop recording", path: rel, kind: "recording" });
  }
  await writeFile(path.join(runRoot, "run.json"), JSON.stringify(bundle, null, 2) + "\n");
  await rm(path.join(runRoot, "status.json"), { force: true });
  const prepared = (await resolveRunPath(cwd, "edge-study"))!;
  const input = await captureEvidence(prepared, await readFile(path.join(runRoot, "run.json")));
  return { cwd, runRoot, prepared, bundle, input };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MP4 container duration verification, unsigned mvhd words, provider boundary and OpenAI coverage", () => {
  it("reads version-1 mvhd duration words with bit 31 set as unsigned integers", () => {
    const ftyp = makeFtypOnlyMp4();
    const mvhd = Buffer.alloc(40);
    mvhd.writeUInt32BE(40, 0);
    mvhd.write("mvhd", 4, "ascii");
    mvhd[8] = 1; // version 1 (64-bit times/duration)
    mvhd.writeUInt32BE(1_000_000_000, 28); // timescale = 1e9
    mvhd.writeUInt32BE(0, 32); // hi = 0
    mvhd.writeUInt32BE(0x80000000, 36); // lo = 2^31 (bit 31 set!)
    const moov = Buffer.alloc(8 + mvhd.length);
    moov.writeUInt32BE(moov.length, 0);
    moov.write("moov", 4, "ascii");
    mvhd.copy(moov, 8);
    expect(parseMp4DurationMs(Buffer.concat([ftyp, moov]))).toBe(2147);
  });

  it("verifies MP4 container duration conservatively and rejects recordings lacking mvhd duration", async () => {
    // Container is 30s while stale metadata claims 10s -> uses conservative 30_000 ms.
    const longer = await createRun({
      withVideo: true,
      mp4: makeMp4WithDuration(30_000),
      declaredDurationMs: 10_000,
    });
    expect(longer.input.videos?.[0]?.durationMs).toBe(30_000);

    // Missing moov/mvhd even with declared durationMs -> refused with explicit omission warning.
    const headerless = await createRun({
      withVideo: true,
      mp4: makeFtypOnlyMp4(),
      declaredDurationMs: 10_000,
    });
    const omissions = new Set<string>();
    const found = await discoverRunVideos(
      headerless.prepared,
      headerless.bundle,
      headerless.input.coverage.includedStreamIds,
      omissions,
    );
    expect(found).toEqual([]);
    expect([...omissions].some((m) => m.includes("verifiable MP4 duration"))).toBe(true);
  });
});

describe("analysis provider boundary and OpenAI multi-recording video_read coverage", () => {
  it("never silently switches default OpenAI analyzeRun to Google, and surfaces omissions when all Gemini videos fail", async () => {
    vi.stubEnv("GEMINI_API_KEY", "synthetic-gemini-key");
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-key");
    const { cwd, input } = await createRun({ withVideo: true });
    const calledUrls: string[] = [];
    const fetch: AnalysisFetch = async (url) => {
      calledUrls.push(url);
      return new Response(
        JSON.stringify({
          id: "resp_oai_default",
          status: "completed",
          output: [
            {
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: JSON.stringify(syntheticResult(input)) }],
            },
          ],
          usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 },
        }),
      );
    };

    const defaultRes = await analyzeRun(
      cwd,
      "edge-study",
      {
        config: {
          model: "gpt-6.1-sol",
          question: null,
          maxCostUsd: 5,
          timeoutMs: 30_000,
          maxOutputTokens: 8192,
        },
        videoAnalysisAutoTier: {},
      },
      { fetch },
    );
    expect(defaultRes.ok).toBe(true);
    expect(calledUrls[0]).toContain("api.openai.com");

    // Gemini analysis where every declared recording is incomplete surfaces omission warning.
    const broken = await createRun({ withVideo: true, complete: false });
    const geminiFetch: AnalysisFetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ text: JSON.stringify(syntheticResult(broken.input)) }] },
            },
          ],
          usageMetadata: {
            promptTokenCount: 1000,
            candidatesTokenCount: 100,
            totalTokenCount: 1100,
          },
        }),
      );
    const geminiRes = await analyzeRun(
      broken.cwd,
      "edge-study",
      {
        config: {
          provider: "gemini",
          model: "gemini-3.8-flash",
          question: null,
          maxCostUsd: 5,
          timeoutMs: 30_000,
          maxOutputTokens: 8192,
        },
        videoAnalysisAutoTier: { explicitProvider: "gemini" },
      },
      { fetch: geminiFetch },
    );
    expect(geminiRes.ok).toBe(true);
    expect(geminiRes.warnings.some((w) => w.includes("incomplete"))).toBe(true);
  });
});

describe("OpenAI multi-recording video_read coverage verification", () => {
  it("requires completed OpenAI video_read calls covering every attached recording", async () => {
    const { input } = await createRun({ withVideo: true });
    const baseVideo = input.videos![0]!;
    const twoVideosInput = {
      ...input,
      videos: [baseVideo, { ...baseVideo, streamId: "p2", path: "recordings/p2/desktop.mp4" }],
    };
    let nextId = 0;
    const videoFetch: VideoApiFetch = async (_url, init) => {
      if (init.method === "POST") {
        nextId += 1;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ id: `file-vid-${nextId}` }),
          text: async () => "",
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ deleted: true }),
        text: async () => "",
      };
    };
    const cfg = {
      provider: "openai" as const,
      model: DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
      question: null,
      maxCostUsd: 5,
      timeoutMs: 30_000,
      maxOutputTokens: 8192,
      videoAnalysis: true,
    };

    // Reject statusless video_read_call.
    const statusless = await runAnalysis(twoVideosInput, cfg, {
      apiKey: "synthetic-openai-key",
      videoFetch,
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "r1",
            status: "completed",
            output: [
              { type: "video_read_call", id: "vr1", file_id: "file-vid-1" },
              { type: "video_read_call", id: "vr2", file_id: "file-vid-2" },
              {
                type: "message",
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: JSON.stringify(syntheticResult(input)) }],
              },
            ],
            usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
          }),
        ),
    });
    expect(statusless.status).toBe("failed");

    // Reject when only 1 of 2 attached recordings is read.
    const partialCoverage = await runAnalysis(twoVideosInput, cfg, {
      apiKey: "synthetic-openai-key",
      videoFetch,
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "r2",
            status: "completed",
            output: [
              { type: "video_read_call", id: "vr1", status: "completed", file_id: "file-vid-3" },
              {
                type: "message",
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: JSON.stringify(syntheticResult(input)) }],
              },
            ],
            usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
          }),
        ),
    });
    expect(partialCoverage.status).toBe("failed");

    // Accept when both attached recordings have completed video_read_call items.
    const fullCoverage = await runAnalysis(twoVideosInput, cfg, {
      apiKey: "synthetic-openai-key",
      videoFetch,
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "r3",
            status: "completed",
            output: [
              { type: "video_read_call", id: "vr1", status: "completed", file_id: "file-vid-5" },
              { type: "video_read_call", id: "vr2", status: "completed", file_id: "file-vid-6" },
              {
                type: "message",
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: JSON.stringify(syntheticResult(input)) }],
              },
            ],
            usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
          }),
        ),
    });
    expect(fullCoverage.error).toBeNull();

    // Reject missing file_id on video_read_call and reject substring-only matches.
    const missingRef = await runAnalysis(twoVideosInput, cfg, {
      apiKey: "synthetic-openai-key",
      videoFetch,
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "r4",
            status: "completed",
            output: [
              { type: "video_read_call", id: "vr1", status: "completed" },
              { type: "video_read_call", id: "vr2", status: "completed" },
              {
                type: "message",
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: JSON.stringify(syntheticResult(input)) }],
              },
            ],
            usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
          }),
        ),
    });
    expect(missingRef.status).toBe("failed");
  });
});

describe("automatic analysis video model preservation, Gemini default tier and omission warnings", () => {
  it("resolves default Gemini video tier to gemini-helium and preserves omissions on automatic video fallback", async () => {
    vi.stubEnv("GEMINI_API_KEY", "synthetic-gemini-key");
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-key");

    const defaultGemini = resolveAutomaticAnalysis({ provider: "gemini", maxCostUsd: 5 });
    expect(defaultGemini.ok).toBe(true);
    if (!defaultGemini.ok || !defaultGemini.config) throw new Error("expected config");
    const withVid = await createRun({ withVideo: true });
    const urls: string[] = [];
    const resGemini = await runAutomaticAnalysis(withVid.cwd, "edge-study", defaultGemini.config, {
      videoInlineMaxBytes: 100_000,
      fetch: async (url) => {
        urls.push(url);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: "STOP",
                content: { parts: [{ text: JSON.stringify(syntheticResult(withVid.input)) }] },
              },
            ],
            usageMetadata: {
              promptTokenCount: 1000,
              candidatesTokenCount: 100,
              totalTokenCount: 1100,
            },
          }),
        );
      },
    });
    expect(resGemini.state).toBe("partial");
    expect(urls[0]).toContain("models/gemini-helium:generateContent");

    // Explicit OpenAI automatic videoAnalysis on a run with only an incomplete MP4 preserves the omission warning.
    const badVid = await createRun({ withVideo: true, complete: false });
    const autoOai = resolveAutomaticAnalysis({
      provider: "openai",
      maxCostUsd: 5,
      videoAnalysis: true,
    });
    if (!autoOai.ok || !autoOai.config) throw new Error("expected config");
    const fallbackRes = await runAutomaticAnalysis(badVid.cwd, "edge-study", autoOai.config, {
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "r_omit",
            status: "completed",
            output: [
              {
                type: "message",
                status: "completed",
                role: "assistant",
                content: [
                  { type: "output_text", text: JSON.stringify(syntheticResult(badVid.input)) },
                ],
              },
            ],
            usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
          }),
        ),
    });
    expect(fallbackRes.state).toBe("partial");
    expect(fallbackRes.result?.warnings.some((w) => w.includes("incomplete"))).toBe(true);
  });

  it("preserves explicit automatic Gemini model and falls back cleanly on screenshot-only OpenAI videoAnalysis", async () => {
    vi.stubEnv("GEMINI_API_KEY", "synthetic-gemini-key");
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-key");

    const explicitGemini = resolveAutomaticAnalysis({
      provider: "gemini",
      model: "gemini-3.8-flash",
      maxCostUsd: 5,
      videoAnalysis: true,
    });
    expect(explicitGemini.ok).toBe(true);
    if (!explicitGemini.ok || !explicitGemini.config) throw new Error("expected valid config");
    expect(explicitGemini.explicitModel).toBe("gemini-3.8-flash");

    const withVid = await createRun({ withVideo: true });
    const geminiUrls: string[] = [];
    const autoGemini = await runAutomaticAnalysis(
      withVid.cwd,
      "edge-study",
      explicitGemini.config,
      {
        ...(explicitGemini.explicitModel === undefined
          ? {}
          : { explicitModel: explicitGemini.explicitModel }),
        videoInlineMaxBytes: 100_000,
        fetch: async (url) => {
          geminiUrls.push(url);
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  finishReason: "STOP",
                  content: { parts: [{ text: JSON.stringify(syntheticResult(withVid.input)) }] },
                },
              ],
              usageMetadata: {
                promptTokenCount: 1000,
                candidatesTokenCount: 100,
                totalTokenCount: 1100,
              },
            }),
          );
        },
      },
    );
    expect(autoGemini.state).toBe("partial");
    expect(geminiUrls[0]).toContain("models/gemini-3.8-flash:generateContent");

    // OpenAI automatic analysis with videoAnalysis: true and no explicit model falls back cleanly when no MP4 exists.
    const defaultOpenAiVideo = resolveAutomaticAnalysis({
      provider: "openai",
      maxCostUsd: 5,
      videoAnalysis: true,
    });
    expect(defaultOpenAiVideo.ok).toBe(true);
    if (!defaultOpenAiVideo.ok || !defaultOpenAiVideo.config) throw new Error("expected config");
    const noVid = await createRun({ withVideo: false });
    const oaiModels: string[] = [];
    const autoOpenAi = await runAutomaticAnalysis(
      noVid.cwd,
      "edge-study",
      defaultOpenAiVideo.config,
      {
        fetch: async (_url, init) => {
          oaiModels.push(String((JSON.parse(init.body) as { model?: string }).model));
          return new Response(
            JSON.stringify({
              id: "r_fallback",
              status: "completed",
              output: [
                {
                  type: "message",
                  status: "completed",
                  role: "assistant",
                  content: [
                    { type: "output_text", text: JSON.stringify(syntheticResult(noVid.input)) },
                  ],
                },
              ],
              usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
            }),
          );
        },
      },
    );
    expect(autoOpenAi.state).toBe("partial");
    expect(oaiModels[0]).toBe("gpt-6.1-sol");
  });
});

describe("inferred Gemini video model, offline dry-run pricing and upload cleanup warnings", () => {
  it("preserves explicit Gemini effort and resolves offline --video-analysis --dry-run to video tier", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");

    const inferred = resolveAutomaticAnalysis({
      model: "gemini-helium",
      maxCostUsd: 5,
      videoAnalysis: true,
    });
    expect(inferred.ok).toBe(true);
    if (!inferred.ok || !inferred.config) throw new Error("expected inferred gemini config");
    expect(inferred.config.provider).toBe("gemini");
    expect(inferred.config.model).toBe("gemini-helium");

    const explicitTier = resolveVideoAnalysisTier({
      hasVideos: true,
      explicitModel: DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
      videoAnalysis: true,
      env: { GEMINI_API_KEY: "synthetic-key" },
    });
    expect(explicitTier).toEqual({
      tier: "gemini",
      model: DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
      defaultSwitched: false,
    });

    // Offline --video-analysis --dry-run with no keys still prices Tier 1 Gemini video.
    const { cwd } = await createRun({ withVideo: true });
    const dry = await analyzeRun(cwd, "edge-study", {
      dryRun: true,
      config: {
        model: "gpt-6.1-sol",
        question: null,
        maxCostUsd: 5,
        timeoutMs: 30_000,
        maxOutputTokens: 8192,
        videoAnalysis: true,
      },
      videoAnalysisAutoTier: { videoAnalysis: true },
    });
    expect(dry.ok).toBe(true);
    expect(dry.admission?.inputTokenAllowance).toBeGreaterThan(7_000);
  });
});

describe("video upload cleanup warnings and omitted-provider automatic Gemini routing", () => {
  it("reports provider and file IDs when OpenAI delete returns deleted:false or rollback cleanup fails", async () => {
    const { input } = await createRun({ withVideo: true });
    const badDeleteFetch: VideoApiFetch = async (_url, init) => {
      if (init.method === "POST") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ id: "file-del-false" }),
          text: async () => "",
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ deleted: false }),
        text: async () => '{"deleted":false}',
      };
    };
    const warnings: string[] = [];
    const res = await runAnalysis(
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
      {
        apiKey: "synthetic-openai-key",
        videoFetch: badDeleteFetch,
        warnings,
        fetch: async () =>
          new Response(
            JSON.stringify({
              id: "r_del",
              status: "completed",
              output: [
                {
                  type: "video_read_call",
                  id: "vr1",
                  status: "completed",
                  file_id: "file-del-false",
                },
                {
                  type: "message",
                  status: "completed",
                  role: "assistant",
                  content: [{ type: "output_text", text: JSON.stringify(syntheticResult(input)) }],
                },
              ],
              usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
            }),
          ),
      },
    );
    expect(res.error).toBeNull();
    expect(warnings.some((w) => w.includes("OpenAI") && w.includes("file-del-false"))).toBe(true);

    // Rollback cleanup failure after second upload fails includes failed file ID in warning.
    const twoVideos = {
      ...input,
      videos: [
        input.videos![0]!,
        { ...input.videos![0]!, streamId: "p2", path: "recordings/p2/desktop.mp4" },
      ],
    };
    let postCount = 0;
    const rollbackWarnings: string[] = [];
    const rollbackRes = await runAnalysis(
      twoVideos,
      {
        provider: "openai",
        model: DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
        question: null,
        maxCostUsd: 5,
        timeoutMs: 30_000,
        maxOutputTokens: 8192,
        videoAnalysis: true,
      },
      {
        apiKey: "synthetic-openai-key",
        warnings: rollbackWarnings,
        videoFetch: async (_url, init) => {
          if (init.method === "POST") {
            postCount += 1;
            if (postCount === 1) {
              return {
                ok: true,
                status: 200,
                headers: { get: () => null },
                json: async () => ({ id: "file-rb-fail" }),
                text: async () => "",
              };
            }
            return {
              ok: false,
              status: 500,
              headers: { get: () => null },
              json: async () => ({}),
              text: async () => "",
            };
          }
          return {
            ok: false,
            status: 500,
            headers: { get: () => null },
            json: async () => ({}),
            text: async () => "",
          };
        },
        fetch: async () => new Response("{}"),
      },
    );
    expect(rollbackRes.status).toBe("failed");
    expect(rollbackWarnings.some((w) => w.includes("OpenAI") && w.includes("file-rb-fail"))).toBe(
      true,
    );
  });
});

describe("omitted-provider automatic Gemini video routing", () => {
  it("routes automatic analysis with omitted provider and videoAnalysis: true to Gemini when GEMINI_API_KEY is set", async () => {
    vi.stubEnv("GEMINI_API_KEY", "synthetic-gemini-key");
    vi.stubEnv("OPENAI_API_KEY", "");
    const resolved = resolveAutomaticAnalysis({ maxCostUsd: 5, videoAnalysis: true });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || !resolved.config) throw new Error("expected config");
    expect(resolved.config.provider).toBeUndefined();

    const makeGeminiFetch =
      (urls: string[], input: Awaited<ReturnType<typeof createRun>>["input"]) =>
      async (url: string) => {
        urls.push(url);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: "STOP",
                content: { parts: [{ text: JSON.stringify(syntheticResult(input)) }] },
              },
            ],
            usageMetadata: {
              promptTokenCount: 1000,
              candidatesTokenCount: 100,
              totalTokenCount: 1100,
            },
          }),
        );
      };

    const { cwd, input } = await createRun({ withVideo: true });
    const urls: string[] = [];
    const outcome = await runAutomaticAnalysis(cwd, "edge-study", resolved.config, {
      videoInlineMaxBytes: 100_000,
      fetch: makeGeminiFetch(urls, input),
    });
    expect(outcome.state).toBe("partial");
    expect(urls[0]).toContain("models/gemini-helium:generateContent");

    // Screenshot-only run with omitted provider, videoAnalysis: true, and only GEMINI_API_KEY
    // retains Gemini instead of falling back to an unconfigured OpenAI key.
    const noVid = await createRun({ withVideo: false });
    const fallbackUrls: string[] = [];
    const fallbackOutcome = await runAutomaticAnalysis(noVid.cwd, "edge-study", resolved.config, {
      fetch: makeGeminiFetch(fallbackUrls, noVid.input),
    });
    expect(fallbackOutcome.state).toBe("partial");
    expect(fallbackUrls[0]).toContain("models/gemini-helium:generateContent");
  });
});
