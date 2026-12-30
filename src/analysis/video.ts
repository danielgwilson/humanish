// 2-tier native MP4 + think-aloud audio post-run analysis: discovery, validation,
// admission token estimation, anchor-frame selection, and tier routing.
//
// Tier 1 (default when a participant video exists and Gemini key is available or provider is
// gemini/google): native multimodal MP4 + audio analysis via `gemini-helium`.
// Tier 2 (opt-in OpenAI video analysis via `--video-analysis` / `gpt-6.3-astra`): OpenAI Files
// API upload + server-side `video_read`, falling back cleanly when no video exists or disabled.

import { createHash } from "node:crypto";

import { analysisApiKey } from "../keys/key-resolution.js";
import type { StoredRunBundle } from "../run/bundle.js";
import { readBoundedFileResult } from "../run/evidence-files.js";
import { isLocalEvidenceArtifactPath, type PreparedRunArtifactPaths } from "../run/paths.js";
import { isSupportedAnalysisModel } from "./models.js";
import type { AnalysisEvidence, AnalysisVideoInput } from "./types.js";

/** Shared warning emitted when video analysis falls back to screenshots and transcripts. */
export const NO_VIDEO_FALLBACK_WARNING =
  "No complete participant MP4 recordings were found; analyzing screenshots and transcripts only.";

/** Tier 1 default model for native MP4 + audio post-run analysis (~$0.033/recording). */
export const DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL = "gemini-helium";

/** Tier 2 opt-in OpenAI model supporting native server-side `video_read`. */
export const DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL = "gpt-6.3-astra";

/** Maximum bytes read for one participant MP4 recording (50 MiB). */
export const VIDEO_ANALYSIS_MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Maximum combined video bytes attached to one analysis request (100 MiB). */
export const VIDEO_ANALYSIS_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

/**
 * MP4 files up to this threshold may be embedded inline as base64 in Gemini `generateContent`
 * requests without a Files API round trip. Larger recordings use the Gemini Files API with
 * guaranteed `DELETE` cleanup after analysis.
 */
export const GEMINI_VIDEO_INLINE_MAX_BYTES = 256 * 1024;

/** Anchor screenshots kept per video-covered stream so citations resolve without double-billing. */
const MAX_ANCHOR_IMAGES_WITH_VIDEO = 8;

/** Conservative admission token ceilings per second of video + audio. */
const VIDEO_TOKENS_PER_SECOND_GEMINI = 300;
const VIDEO_TOKENS_PER_SECOND_OPENAI = 350;

export interface PreparedVideoAttachment {
  readonly streamId: string;
  readonly mimeType: "video/mp4";
  readonly durationMs: number | null;
  readonly hasAudio: boolean;
  readonly inlineBase64?: string;
  readonly geminiFileUri?: string;
  readonly openaiFileId?: string;
}

export type VideoAnalysisTierPlan =
  | { readonly tier: "none" }
  | { readonly tier: "gemini"; readonly model: string; readonly defaultSwitched: boolean }
  | {
      readonly tier: "openai";
      readonly model: typeof DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL;
      readonly defaultSwitched: boolean;
    };

/** Whether `bytes` begins with an ISO `ftyp` MP4 container box header. */
export function isMp4Buffer(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  );
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, false);
}

function readBoxHeader(
  bytes: Uint8Array,
  offset: number,
  end: number,
): { type: string; dataStart: number; boxEnd: number } | null {
  if (offset + 8 > end) return null;
  let size = readUint32BE(bytes, offset);
  const type = String.fromCharCode(
    bytes[offset + 4]!,
    bytes[offset + 5]!,
    bytes[offset + 6]!,
    bytes[offset + 7]!,
  );
  let dataStart = offset + 8;
  if (size === 0) {
    size = end - offset;
  } else if (size === 1) {
    if (offset + 16 > end) return null;
    const hi = readUint32BE(bytes, offset + 8);
    const lo = readUint32BE(bytes, offset + 12);
    size = hi * 2 ** 32 + lo;
    dataStart = offset + 16;
  }
  if (!Number.isSafeInteger(size) || size < dataStart - offset || offset + size > end) return null;
  return { type, dataStart, boxEnd: offset + size };
}

/** Parse container duration in milliseconds from an MP4 `moov/mvhd` box, or null if absent. */
export function parseMp4DurationMs(bytes: Uint8Array): number | null {
  if (!isMp4Buffer(bytes)) return null;
  let pos = 0;
  while (pos + 8 <= bytes.byteLength) {
    const box = readBoxHeader(bytes, pos, bytes.byteLength);
    if (!box) return null;
    if (box.type === "moov") {
      let inner = box.dataStart;
      while (inner + 8 <= box.boxEnd) {
        const child = readBoxHeader(bytes, inner, box.boxEnd);
        if (!child) return null;
        if (child.type === "mvhd") {
          const d = child.dataStart;
          if (d + 20 > child.boxEnd) return null;
          const version = bytes[d]!;
          if (version === 0) {
            const timescale = readUint32BE(bytes, d + 12);
            const duration = readUint32BE(bytes, d + 16);
            return timescale > 0 && duration > 0 ? Math.round((duration / timescale) * 1000) : null;
          }
          if (version === 1) {
            if (d + 32 > child.boxEnd) return null;
            const timescale = readUint32BE(bytes, d + 20);
            const hi = readUint32BE(bytes, d + 24);
            const lo = readUint32BE(bytes, d + 28);
            const duration = hi * 2 ** 32 + lo;
            return timescale > 0 && duration > 0 && Number.isFinite(duration)
              ? Math.round((duration / timescale) * 1000)
              : null;
          }
          return null;
        }
        inner = child.boxEnd;
      }
      return null;
    }
    pos = box.boxEnd;
  }
  return null;
}

/**
 * Conservative admission input-token estimate for attached participant MP4 recordings.
 * Returns `NaN` when a recording lacks verifiable duration metadata so admission refuses rather
 * than underestimating a compressed static desktop recording.
 */
export function estimateVideoInputTokens(
  videos: readonly AnalysisVideoInput[] | undefined,
  provider: "openai" | "gemini",
): number {
  if (!videos || videos.length === 0) return 0;
  const perSecond =
    provider === "gemini" ? VIDEO_TOKENS_PER_SECOND_GEMINI : VIDEO_TOKENS_PER_SECOND_OPENAI;
  let total = 0;
  for (const video of videos) {
    if (video.durationMs === null || !Number.isFinite(video.durationMs) || video.durationMs <= 0) {
      return Number.NaN;
    }
    const durationSec = Math.max(1, Math.ceil(video.durationMs / 1000));
    total += durationSec * perSecond;
  }
  return total;
}

/** Return an actionable error when OpenAI video analysis is paired with a model lacking `video_read`. */
export function incompatibleOpenAiVideoModelMessage(args: {
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly videoAnalysis?: boolean | undefined;
}): string | null {
  const normalized = args.provider === "google" ? "gemini" : args.provider;
  if (
    normalized === undefined &&
    args.videoAnalysis === true &&
    args.model !== undefined &&
    isSupportedAnalysisModel(args.model, "gemini")
  ) {
    return null;
  }
  if (
    (normalized === undefined || normalized === "openai") &&
    args.videoAnalysis === true &&
    args.model !== undefined &&
    args.model !== DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL
  ) {
    return `OpenAI native video analysis requires model ${DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL} (or omit model).`;
  }
  return null;
}

/**
 * Decide which video-analysis tier runs when participant video recordings exist.
 *
 * - Tier 1 (`gemini`, default `gemini-helium`): activates when videos exist and the caller chose
 *   `gemini`/`google`, or opted into video analysis (`videoAnalysis: true` / `allowProviderSwitch`)
 *   without pinning OpenAI while a Gemini key is available.
 * - Tier 2 (`openai`, `gpt-6.3-astra` `video_read`): opt-in when `videoAnalysis` is enabled on
 *   OpenAI (or with `gpt-6.3-astra` when no Gemini key is present).
 * - Preserves the existing provider boundary: an unflagged OpenAI-default invocation without
 *   `videoAnalysis: true` or `allowProviderSwitch: true` never silently switches to Google.
 * - Returns `{ tier: "none" }` when no video exists, video analysis is disabled, or Codex runs.
 */
export function resolveVideoAnalysisTier(args: {
  readonly hasVideos: boolean;
  readonly explicitProvider?: string | undefined;
  readonly explicitModel?: string | undefined;
  readonly videoAnalysis?: boolean | undefined;
  readonly allowProviderSwitch?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): VideoAnalysisTierPlan {
  if (!args.hasVideos || args.videoAnalysis === false) return { tier: "none" };
  const env = args.env ?? process.env;
  const normalizedProvider = args.explicitProvider === "google" ? "gemini" : args.explicitProvider;
  if (normalizedProvider === "codex" || normalizedProvider === "anthropic") return { tier: "none" };

  if (normalizedProvider === "gemini") {
    const model = args.explicitModel ?? DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL;
    return isSupportedAnalysisModel(model, "gemini")
      ? { tier: "gemini", model, defaultSwitched: args.explicitModel === undefined }
      : { tier: "none" };
  }

  if (normalizedProvider === "openai") {
    if (args.videoAnalysis !== true) return { tier: "none" };
    const model = args.explicitModel ?? DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL;
    return model === DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL
      ? {
          tier: "openai",
          model: DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
          defaultSwitched: args.explicitModel === undefined,
        }
      : { tier: "none" };
  }

  if (args.videoAnalysis !== true && args.allowProviderSwitch !== true) {
    return { tier: "none" };
  }

  if (args.videoAnalysis === true && args.explicitModel === DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL) {
    return {
      tier: "openai",
      model: DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
      defaultSwitched: false,
    };
  }
  const hasGeminiKey = analysisApiKey("gemini", env).trim() !== "";
  if (
    hasGeminiKey &&
    (args.explicitModel === undefined || isSupportedAnalysisModel(args.explicitModel, "gemini"))
  ) {
    return {
      tier: "gemini",
      model: args.explicitModel ?? DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
      defaultSwitched: args.explicitModel === undefined,
    };
  }
  const hasOpenAiKey = analysisApiKey("openai", env).trim() !== "";
  if (
    args.videoAnalysis === true &&
    hasOpenAiKey &&
    (args.explicitModel === undefined || args.explicitModel === DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL)
  ) {
    return {
      tier: "openai",
      model: DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
      defaultSwitched: args.explicitModel === undefined,
    };
  }
  if (args.dryRun === true && args.videoAnalysis === true) {
    if (
      args.explicitModel === undefined ||
      isSupportedAnalysisModel(args.explicitModel, "gemini")
    ) {
      return {
        tier: "gemini",
        model: args.explicitModel ?? DEFAULT_GEMINI_VIDEO_ANALYSIS_MODEL,
        defaultSwitched: args.explicitModel === undefined,
      };
    }
  }
  return { tier: "none" };
}

/** Whether an analysis config should attach videos on the wire for a cohort. */
export function shouldUseVideoTransport(
  config: {
    readonly provider?: "openai" | "gemini" | "anthropic" | "codex" | undefined;
    readonly model: string;
    readonly videoAnalysis?: boolean | undefined;
  },
  videos: readonly AnalysisVideoInput[] | undefined,
): "gemini" | "openai" | null {
  if (!videos || videos.length === 0 || config.videoAnalysis === false) return null;
  if (config.provider === "gemini") return "gemini";
  if (
    (config.provider === undefined || config.provider === "openai") &&
    config.videoAnalysis === true &&
    config.model === DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL
  ) {
    return "openai";
  }
  return null;
}

/** Spread-select up to `maxPerStream` anchor screenshots for streams covered by a full MP4. */
export function selectAnchorImagesForVideo(
  images: readonly { evidenceId: string; dataUrl: string }[],
  evidence: readonly AnalysisEvidence[],
  videoStreamIds: ReadonlySet<string>,
  maxPerStream = MAX_ANCHOR_IMAGES_WITH_VIDEO,
): { evidenceId: string; dataUrl: string }[] {
  if (videoStreamIds.size === 0) return [...images];
  const streamByEvidenceId = new Map(evidence.map((entry) => [entry.id, entry.streamId]));
  const byVideoStream = new Map<string, { evidenceId: string; dataUrl: string }[]>();
  for (const image of images) {
    const streamId = streamByEvidenceId.get(image.evidenceId);
    if (streamId && videoStreamIds.has(streamId)) {
      const list = byVideoStream.get(streamId) ?? [];
      list.push(image);
      byVideoStream.set(streamId, list);
    }
  }
  const keptIds = new Set<string>();
  for (const list of byVideoStream.values()) {
    if (list.length <= maxPerStream) {
      for (const item of list) keptIds.add(item.evidenceId);
      continue;
    }
    for (let i = 0; i < maxPerStream; i += 1) {
      const index = Math.min(
        list.length - 1,
        Math.round((i * (list.length - 1)) / Math.max(1, maxPerStream - 1)),
      );
      keptIds.add(list[index]!.evidenceId);
    }
  }
  return images.filter((image) => {
    const streamId = streamByEvidenceId.get(image.evidenceId);
    return !streamId || !videoStreamIds.has(streamId) || keptIds.has(image.evidenceId);
  });
}

/** Extra analyst instructions appended only when participant video recordings are attached. */
export function videoAnalysisInstructions(
  videos: readonly AnalysisVideoInput[],
  provider: "openai" | "gemini",
): string {
  const hasAudio = videos.some((video) => video.hasAudio);
  const audioClause = hasAudio
    ? " and listen carefully to the participant's spoken think-aloud audio track"
    : "";
  const toolClause =
    provider === "openai"
      ? "Use the video_read tool to inspect the attached session video recording"
      : "Watch the attached full session video recording";
  return `${toolClause}${audioClause} alongside the structured evidence packet. Catch transient UI states, layout shifts, hesitation pauses, dead-control detours, and any discrepancy between spoken participant reactions and visible screen state. Still cite only evidence entry id values from the supplied packet (matching the nearest capture or event for each observation).`;
}

/** Optional video token field for `estimateAnalysisCost` when video transport is active. */
export function cohortVideoTokenField(
  config: {
    readonly provider?: "openai" | "gemini" | "anthropic" | "codex" | undefined;
    readonly model: string;
    readonly videoAnalysis?: boolean | undefined;
  },
  videos: readonly AnalysisVideoInput[] | undefined,
): { videoTokens?: number } {
  const transport = shouldUseVideoTransport(config, videos);
  return transport === null ? {} : { videoTokens: estimateVideoInputTokens(videos, transport) };
}

/** Apply video instructions, anchor image selection and video attachments to a cohort request. */
export function cohortVideoRequestFields(
  cohort: {
    readonly images: { evidenceId: string; dataUrl: string }[];
    readonly evidence: readonly AnalysisEvidence[];
    readonly videos?: AnalysisVideoInput[];
  },
  config: {
    readonly provider?: "openai" | "gemini" | "anthropic" | "codex" | undefined;
    readonly model: string;
    readonly videoAnalysis?: boolean | undefined;
  },
  baseInstructions: string,
): {
  instructions: string;
  images: { evidenceId: string; dataUrl: string }[];
  videos?: AnalysisVideoInput[];
} {
  const transport = shouldUseVideoTransport(config, cohort.videos);
  const videos = transport !== null && cohort.videos?.length ? cohort.videos : undefined;
  if (!videos) return { instructions: baseInstructions, images: cohort.images };
  return {
    instructions: `${baseInstructions}\n\n${videoAnalysisInstructions(videos, transport!)}`,
    images: selectAnchorImagesForVideo(
      cohort.images,
      cohort.evidence,
      new Set(videos.map((v) => v.streamId)),
    ),
    videos,
  };
}

interface CandidateVideoRef {
  readonly path: string;
  readonly durationMs: number | null;
  readonly hasAudio: boolean;
  readonly expectedBytes: number | null;
  readonly complete: boolean;
}

function candidateVideosForStream(stream: StoredRunBundle["streams"][number]): CandidateVideoRef[] {
  const candidates: CandidateVideoRef[] = [];
  const seen = new Set<string>();
  const add = (candidate: CandidateVideoRef): void => {
    if (seen.has(candidate.path) || !isLocalEvidenceArtifactPath(candidate.path)) return;
    seen.add(candidate.path);
    candidates.push(candidate);
  };

  // Only recordings explicitly attributable to this stream in run.json are eligible;
  // unrelated MP4 files in the run directory are never auto-discovered or uploaded.
  if (stream.recording?.path) {
    add({
      path: stream.recording.path,
      durationMs: stream.recording.durationMs,
      hasAudio: stream.recording.audioSources.length > 0,
      expectedBytes: stream.recording.bytes,
      complete: stream.recording.complete,
    });
  }
  for (const artifact of stream.artifacts ?? []) {
    if (artifact.kind === "recording" && artifact.path.toLowerCase().endsWith(".mp4")) {
      const matchesRecording = stream.recording?.path === artifact.path;
      add({
        path: artifact.path,
        durationMs: matchesRecording ? (stream.recording?.durationMs ?? null) : null,
        hasAudio: matchesRecording ? (stream.recording?.audioSources.length ?? 0) > 0 : false,
        expectedBytes: matchesRecording ? (stream.recording?.bytes ?? null) : null,
        complete: matchesRecording ? (stream.recording?.complete ?? false) : true,
      });
    }
  }
  return candidates;
}

/**
 * Safely discover and bound-read valid, complete participant MP4 recordings declared in a run
 * bundle. Uses `readBoundedFileResult` (no symlinks, no path traversal, bounded bytes).
 * Incomplete or mismatched recordings are omitted so full screenshot coverage is retained.
 */
export async function discoverRunVideos(
  prepared: PreparedRunArtifactPaths,
  bundle: StoredRunBundle,
  includedStreamIds: readonly string[],
  videoOmissions: Set<string>,
): Promise<AnalysisVideoInput[]> {
  const included = new Set(includedStreamIds);
  const videos: AnalysisVideoInput[] = [];
  let totalBytes = 0;

  for (const stream of bundle.streams) {
    if (!included.has(stream.id)) continue;
    for (const candidate of candidateVideosForStream(stream)) {
      if (!candidate.complete) {
        videoOmissions.add("Some incomplete video recordings were excluded from video analysis.");
        break;
      }
      const remaining = VIDEO_ANALYSIS_MAX_TOTAL_BYTES - totalBytes;
      const limit = Math.min(VIDEO_ANALYSIS_MAX_FILE_BYTES, remaining);
      if (limit <= 0) {
        videoOmissions.add("Some video recordings were omitted by the video byte limit.");
        break;
      }
      const read = await readBoundedFileResult(prepared, candidate.path, limit);
      if (read.state === "unavailable") {
        videoOmissions.add("Some video recordings were unavailable or unsafe.");
        break;
      }
      if (read.state === "limit") {
        videoOmissions.add("Some video recordings were omitted by the video byte limit.");
        break;
      }
      if (!isMp4Buffer(read.bytes)) {
        videoOmissions.add("Some video recordings were not valid MP4 files.");
        break;
      }
      if (candidate.expectedBytes !== null && read.bytes.byteLength !== candidate.expectedBytes) {
        videoOmissions.add("Some video recordings did not match their recorded byte size.");
        break;
      }
      const containerDurationMs = parseMp4DurationMs(read.bytes);
      if (containerDurationMs === null) {
        videoOmissions.add("Some video recordings lacked a verifiable MP4 duration header.");
        break;
      }
      const durationMs =
        candidate.durationMs === null
          ? containerDurationMs
          : Math.max(containerDurationMs, candidate.durationMs);
      totalBytes += read.bytes.byteLength;
      videos.push({
        streamId: stream.id,
        path: candidate.path,
        sha256: createHash("sha256").update(read.bytes).digest("hex"),
        bytes: read.bytes.byteLength,
        mimeType: "video/mp4",
        durationMs,
        hasAudio: candidate.hasAudio,
        data: read.bytes,
      });
      break;
    }
  }
  return videos;
}
