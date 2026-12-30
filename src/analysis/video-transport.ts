// Remote video file upload, activation polling and guaranteed `DELETE` cleanup for Tier 1
// (Gemini Files API + inline base64 under threshold) and Tier 2 (OpenAI Files API for
// `gpt-6.3-astra` `video_read`). Enforces origin validation, strict file ID patterns, size caps
// and `RunSecrets` scrubbing.

import path from "node:path";
import {
  Agent,
  FormData as UndiciFormData,
  fetch as undiciFetch,
  type Dispatcher,
  type RequestInit,
} from "undici";

import { redactText } from "../evidence/redaction.js";
import { RunSecrets } from "../run/secrets.js";
import { plural } from "../run/text.js";
import { isRecord } from "../run/type-guards.js";
import type { AnalysisConfig, AnalysisVideoInput } from "./types.js";
import {
  DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL,
  GEMINI_VIDEO_INLINE_MAX_BYTES,
  VIDEO_ANALYSIS_MAX_FILE_BYTES,
  VIDEO_ANALYSIS_MAX_TOTAL_BYTES,
  shouldUseVideoTransport,
  type PreparedVideoAttachment,
} from "./video.js";

const GEMINI_API_ORIGIN = "https://generativelanguage.googleapis.com";
const GEMINI_FILES_UPLOAD_URL = `${GEMINI_API_ORIGIN}/upload/v1beta/files`;
const GEMINI_FILE_NAME_PATTERN = /^files\/[A-Za-z0-9_-]{1,128}$/;

const OPENAI_FILES_URL = "https://api.openai.com/v1/files";
const OPENAI_FILE_ID_PATTERN = /^file-[A-Za-z0-9_-]{1,128}$/;

const CLEANUP_TIMEOUT_MS = 15_000;
const GEMINI_POLL_INTERVAL_MS = 1_500;
const GEMINI_MAX_POLL_ATTEMPTS = 60;

interface VideoApiFetchInit {
  readonly method: "GET" | "POST" | "DELETE";
  readonly redirect: "error";
  readonly signal: AbortSignal;
  readonly headers: Record<string, string>;
  readonly body?: string | Uint8Array | UndiciFormData;
  readonly dispatcher?: Dispatcher;
}

interface VideoApiFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
  readonly body?: { cancel(): Promise<unknown> } | null;
}

export type VideoApiFetch = (
  url: string,
  init: VideoApiFetchInit,
) => Promise<VideoApiFetchResponse>;

interface VideoCleanupResult {
  readonly deleted: readonly string[];
  readonly failed: readonly string[];
}

export interface PreparedVideoSession {
  readonly attachments: readonly PreparedVideoAttachment[];
  readonly uploadedGeminiFiles: readonly string[];
  readonly uploadedOpenAiFiles: readonly string[];
  cleanup(): Promise<VideoCleanupResult>;
}

type VideoPreparationErrorCode =
  | "video_too_large"
  | "video_upload_failed"
  | "video_processing_failed"
  | "video_timeout"
  | "video_cancelled";

export class VideoPreparationError extends Error {
  readonly code: VideoPreparationErrorCode;
  readonly httpStatus?: number;
  readonly cleanupFailedIds?: readonly string[];

  constructor(
    code: VideoPreparationErrorCode,
    message: string,
    httpStatus?: number,
    cleanupFailedIds?: readonly string[],
  ) {
    super(message);
    this.name = "VideoPreparationError";
    this.code = code;
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
    if (cleanupFailedIds !== undefined && cleanupFailedIds.length > 0) {
      this.cleanupFailedIds = [...cleanupFailedIds];
    }
  }
}

function formatCleanupWarning(
  provider: "gemini" | "openai" | null,
  failedIds: readonly string[],
): string {
  const providerLabel = provider === "gemini" ? "Gemini" : "OpenAI";
  const fileList = failedIds.slice(0, 5).join(", ");
  return `Could not delete ${plural(failedIds.length, `uploaded ${providerLabel} video file`)} (${fileList}) after analysis. Remove them from your provider dashboard if needed.`;
}

class VideoUploadAgent extends Agent {
  override dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean {
    return super.dispatch({ ...options, headersTimeout: 0, bodyTimeout: 0 }, handler);
  }
}

function defaultVideoFetch(url: string, init: VideoApiFetchInit): Promise<VideoApiFetchResponse> {
  const undiciInit: RequestInit = {
    method: init.method,
    redirect: init.redirect,
    signal: init.signal,
    headers: init.headers,
  };
  if (init.body !== undefined) undiciInit.body = init.body;
  if (init.dispatcher !== undefined) undiciInit.dispatcher = init.dispatcher;
  return undiciFetch(url, undiciInit) as unknown as Promise<VideoApiFetchResponse>;
}

function makeDeadlineController(
  timeoutMs: number,
  parentSignal: AbortSignal | undefined,
): { controller: AbortController; timedOut: () => boolean; dispose: () => void } {
  const controller = new AbortController();
  let isTimedOut = false;
  const onAbort = () => controller.abort();
  if (parentSignal?.aborted) controller.abort();
  else parentSignal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    isTimedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  return {
    controller,
    timedOut: () => isTimedOut,
    dispose: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onAbort);
    },
  };
}

function defaultDelayMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function cancelBody(res: VideoApiFetchResponse): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}

/** Drain a small OK response body so HTTP keep-alive connections remain cleanly reusable. */
async function drainSmallBody(res: VideoApiFetchResponse): Promise<void> {
  try {
    await res.text();
  } catch {
    await cancelBody(res);
  }
}

async function uploadGeminiVideoFile(args: {
  readonly video: AnalysisVideoInput;
  readonly apiKey: string;
  readonly fetchFn: VideoApiFetch;
  readonly dispatcher?: Dispatcher;
  readonly signal: AbortSignal;
  readonly delayFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly onUploaded: (fileName: string) => void;
}): Promise<{ readonly name: string; readonly uri: string }> {
  const { video, apiKey, fetchFn, dispatcher, signal, delayFn, onUploaded } = args;
  const bytes = video.data;
  if (!bytes) {
    throw new VideoPreparationError("video_upload_failed", "Video bytes were unavailable.");
  }

  const startRes = await fetchFn(GEMINI_FILES_UPLOAD_URL, {
    method: "POST",
    redirect: "error",
    signal,
    ...(dispatcher === undefined ? {} : { dispatcher }),
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(bytes.byteLength),
      "X-Goog-Upload-Header-Content-Type": video.mimeType,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: path.basename(video.path) } }),
  });
  if (!startRes.ok) {
    await cancelBody(startRes);
    throw new VideoPreparationError(
      "video_upload_failed",
      `Gemini Files API start answered HTTP ${startRes.status}.`,
      startRes.status,
    );
  }
  const uploadUrl = startRes.headers.get("x-goog-upload-url");
  await drainSmallBody(startRes);
  if (!uploadUrl || !uploadUrl.startsWith(`${GEMINI_API_ORIGIN}/`)) {
    throw new VideoPreparationError(
      "video_upload_failed",
      "Gemini Files API returned an invalid upload URL.",
    );
  }

  const uploadBody = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const finalizeRes = await fetchFn(uploadUrl, {
    method: "POST",
    redirect: "error",
    signal,
    ...(dispatcher === undefined ? {} : { dispatcher }),
    headers: {
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: uploadBody,
  });
  if (!finalizeRes.ok) {
    await cancelBody(finalizeRes);
    throw new VideoPreparationError(
      "video_upload_failed",
      `Gemini Files API upload answered HTTP ${finalizeRes.status}.`,
      finalizeRes.status,
    );
  }
  const meta = (await finalizeRes.json()) as unknown;
  let fileObj = isRecord(meta) && isRecord(meta.file) ? meta.file : isRecord(meta) ? meta : null;
  const fileName = typeof fileObj?.name === "string" ? fileObj.name : "";
  if (!GEMINI_FILE_NAME_PATTERN.test(fileName)) {
    throw new VideoPreparationError(
      "video_upload_failed",
      "Gemini Files API returned an invalid file identifier.",
    );
  }
  onUploaded(fileName);

  const checkReady = (
    obj: Record<string, unknown> | null,
  ): { name: string; uri: string } | null => {
    const state = typeof obj?.state === "string" ? obj.state : "";
    const uri = typeof obj?.uri === "string" ? obj.uri : "";
    if (state === "ACTIVE") {
      if (!uri.startsWith(`${GEMINI_API_ORIGIN}/`)) {
        throw new VideoPreparationError(
          "video_processing_failed",
          "Gemini Files API returned an invalid file URL.",
        );
      }
      return { name: fileName, uri };
    }
    if (state === "FAILED") {
      throw new VideoPreparationError(
        "video_processing_failed",
        "Gemini Files API failed to process the video file.",
      );
    }
    return null;
  };

  const initialReady = checkReady(fileObj);
  if (initialReady) return initialReady;

  for (let attempt = 0; attempt < GEMINI_MAX_POLL_ATTEMPTS; attempt += 1) {
    await delayFn(GEMINI_POLL_INTERVAL_MS, signal);
    const pollRes = await fetchFn(`${GEMINI_API_ORIGIN}/v1beta/${fileName}`, {
      method: "GET",
      redirect: "error",
      signal,
      ...(dispatcher === undefined ? {} : { dispatcher }),
      headers: { "x-goog-api-key": apiKey },
    });
    if (!pollRes.ok) {
      await cancelBody(pollRes);
      throw new VideoPreparationError(
        "video_processing_failed",
        `Gemini Files API poll answered HTTP ${pollRes.status}.`,
        pollRes.status,
      );
    }
    const polled = (await pollRes.json()) as unknown;
    fileObj = isRecord(polled) ? polled : null;
    const ready = checkReady(fileObj);
    if (ready) return ready;
  }
  throw new VideoPreparationError(
    "video_processing_failed",
    "Gemini Files API video did not become active before the poll limit.",
  );
}

async function uploadOpenAiVideoFile(args: {
  readonly video: AnalysisVideoInput;
  readonly apiKey: string;
  readonly fetchFn: VideoApiFetch;
  readonly dispatcher?: Dispatcher;
  readonly signal: AbortSignal;
  readonly onUploaded: (fileId: string) => void;
}): Promise<string> {
  const { video, apiKey, fetchFn, dispatcher, signal, onUploaded } = args;
  const bytes = video.data;
  if (!bytes) {
    throw new VideoPreparationError("video_upload_failed", "Video bytes were unavailable.");
  }
  const form = new UndiciFormData();
  form.append("purpose", "user_data");
  const rawCopy = new Uint8Array(bytes.byteLength);
  rawCopy.set(bytes);
  form.append("file", new Blob([rawCopy], { type: video.mimeType }), path.basename(video.path));
  const res = await fetchFn(OPENAI_FILES_URL, {
    method: "POST",
    redirect: "error",
    signal,
    ...(dispatcher === undefined ? {} : { dispatcher }),
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  if (!res.ok) {
    await cancelBody(res);
    throw new VideoPreparationError(
      "video_upload_failed",
      `OpenAI Files API upload answered HTTP ${res.status}.`,
      res.status,
    );
  }
  const body = (await res.json()) as unknown;
  const fileId = isRecord(body) && typeof body.id === "string" ? body.id : "";
  if (!OPENAI_FILE_ID_PATTERN.test(fileId)) {
    throw new VideoPreparationError(
      "video_upload_failed",
      "OpenAI Files API returned an invalid file identifier.",
    );
  }
  onUploaded(fileId);
  return fileId;
}

/** Delete uploaded remote Gemini and OpenAI files using a fresh timeout independent of abort state. */
async function cleanupUploadedVideoFiles(args: {
  readonly geminiFiles: readonly string[];
  readonly openAiFiles: readonly string[];
  readonly apiKey: string;
  readonly fetchFn?: VideoApiFetch;
}): Promise<VideoCleanupResult> {
  const fetchFn = args.fetchFn ?? defaultVideoFetch;
  const deleted: string[] = [];
  const failed: string[] = [];

  for (const fileName of args.geminiFiles) {
    if (!GEMINI_FILE_NAME_PATTERN.test(fileName)) continue;
    const deadline = makeDeadlineController(CLEANUP_TIMEOUT_MS, undefined);
    try {
      const res = await fetchFn(`${GEMINI_API_ORIGIN}/v1beta/${fileName}`, {
        method: "DELETE",
        redirect: "error",
        signal: deadline.controller.signal,
        headers: { "x-goog-api-key": args.apiKey },
      });
      await drainSmallBody(res);
      if (res.ok || res.status === 404) deleted.push(fileName);
      else failed.push(fileName);
    } catch {
      failed.push(fileName);
    } finally {
      deadline.dispose();
    }
  }

  for (const fileId of args.openAiFiles) {
    if (!OPENAI_FILE_ID_PATTERN.test(fileId)) continue;
    const deadline = makeDeadlineController(CLEANUP_TIMEOUT_MS, undefined);
    try {
      const res = await fetchFn(`${OPENAI_FILES_URL}/${encodeURIComponent(fileId)}`, {
        method: "DELETE",
        redirect: "error",
        signal: deadline.controller.signal,
        headers: { Authorization: `Bearer ${args.apiKey}` },
      });
      if (res.status === 404) {
        await drainSmallBody(res);
        deleted.push(fileId);
      } else if (res.ok) {
        const body = await res.json().catch(() => null);
        if (isRecord(body) && body.deleted === true) deleted.push(fileId);
        else failed.push(fileId);
      } else {
        await drainSmallBody(res);
        failed.push(fileId);
      }
    } catch {
      failed.push(fileId);
    } finally {
      deadline.dispose();
    }
  }

  return { deleted, failed };
}

export interface PrepareVideosOptions {
  readonly provider: "openai" | "gemini";
  readonly model: string;
  readonly apiKey: string;
  readonly videos: readonly AnalysisVideoInput[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly inlineMaxBytes?: number;
  readonly secrets?: RunSecrets;
  readonly fetchFn?: VideoApiFetch;
  readonly delayFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Prepare participant MP4 recordings for a Gemini or OpenAI analysis request and return a session
 * whose `cleanup()` always deletes any remotely uploaded files.
 */
export async function prepareVideosForAnalysis(
  options: PrepareVideosOptions,
): Promise<PreparedVideoSession> {
  const { provider, model, apiKey, videos, timeoutMs } = options;
  const fetchFn = options.fetchFn ?? defaultVideoFetch;
  const delayFn = options.delayFn ?? defaultDelayMs;
  const inlineMaxBytes = options.inlineMaxBytes ?? GEMINI_VIDEO_INLINE_MAX_BYTES;
  const ownSecrets = new RunSecrets([apiKey]);
  const scrub = (text: string): string => {
    const first = ownSecrets.scrub(text);
    const second = options.secrets ? options.secrets.scrub(first) : first;
    return redactText(second);
  };

  let totalBytes = 0;
  for (const video of videos) {
    if (video.bytes > VIDEO_ANALYSIS_MAX_FILE_BYTES) {
      throw new VideoPreparationError(
        "video_too_large",
        "Participant video exceeds the per-file size cap.",
      );
    }
    totalBytes += video.bytes;
    if (totalBytes > VIDEO_ANALYSIS_MAX_TOTAL_BYTES) {
      throw new VideoPreparationError(
        "video_too_large",
        "Combined participant videos exceed the total size cap.",
      );
    }
  }

  const uploadedGeminiFiles: string[] = [];
  const uploadedOpenAiFiles: string[] = [];
  const attachments: PreparedVideoAttachment[] = [];
  const deadline = makeDeadlineController(timeoutMs, options.signal);
  const dispatcher = options.fetchFn === undefined ? new VideoUploadAgent() : undefined;

  const cleanup = (): Promise<VideoCleanupResult> =>
    cleanupUploadedVideoFiles({
      geminiFiles: uploadedGeminiFiles,
      openAiFiles: uploadedOpenAiFiles,
      apiKey,
      fetchFn,
    });

  try {
    if (deadline.controller.signal.aborted) {
      throw new VideoPreparationError("video_cancelled", "Video preparation was cancelled.");
    }
    for (const video of videos) {
      if (provider === "gemini") {
        if (video.data && video.bytes <= inlineMaxBytes) {
          attachments.push({
            streamId: video.streamId,
            mimeType: "video/mp4",
            durationMs: video.durationMs,
            hasAudio: video.hasAudio,
            inlineBase64: Buffer.from(
              video.data.buffer,
              video.data.byteOffset,
              video.data.byteLength,
            ).toString("base64"),
          });
        } else {
          const uploaded = await uploadGeminiVideoFile({
            video,
            apiKey,
            fetchFn,
            ...(dispatcher === undefined ? {} : { dispatcher }),
            signal: deadline.controller.signal,
            delayFn,
            onUploaded: (name) => uploadedGeminiFiles.push(name),
          });
          attachments.push({
            streamId: video.streamId,
            mimeType: "video/mp4",
            durationMs: video.durationMs,
            hasAudio: video.hasAudio,
            geminiFileUri: uploaded.uri,
          });
        }
      } else if (model === DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL) {
        const fileId = await uploadOpenAiVideoFile({
          video,
          apiKey,
          fetchFn,
          ...(dispatcher === undefined ? {} : { dispatcher }),
          signal: deadline.controller.signal,
          onUploaded: (id) => uploadedOpenAiFiles.push(id),
        });
        attachments.push({
          streamId: video.streamId,
          mimeType: "video/mp4",
          durationMs: video.durationMs,
          hasAudio: video.hasAudio,
          openaiFileId: fileId,
        });
      }
    }
    return {
      attachments,
      uploadedGeminiFiles: [...uploadedGeminiFiles],
      uploadedOpenAiFiles: [...uploadedOpenAiFiles],
      cleanup,
    };
  } catch (error) {
    const cleaned = await cleanup();
    const failedIds = cleaned.failed.length > 0 ? cleaned.failed : undefined;
    if (error instanceof VideoPreparationError) {
      throw new VideoPreparationError(
        error.code,
        scrub(error.message),
        error.httpStatus,
        failedIds,
      );
    }
    if (deadline.controller.signal.aborted) {
      throw new VideoPreparationError(
        deadline.timedOut() ? "video_timeout" : "video_cancelled",
        deadline.timedOut()
          ? "Video upload or processing timed out."
          : "Video preparation was cancelled.",
        undefined,
        failedIds,
      );
    }
    throw new VideoPreparationError(
      "video_upload_failed",
      "Video upload failed.",
      undefined,
      failedIds,
    );
  } finally {
    deadline.dispose();
    try {
      if (typeof dispatcher?.destroy === "function") await dispatcher.destroy();
    } catch {
      // Agent belonged solely to this upload sequence.
    }
  }
}

/** Run `runWithAttachments` with prepared video files and always delete uploaded files afterward. */
export async function withPreparedRequestVideos<T>(
  args: {
    readonly config: AnalysisConfig;
    readonly videos: readonly AnalysisVideoInput[] | undefined;
    readonly apiKey: string | undefined;
    readonly signal?: AbortSignal;
    readonly inlineMaxBytes?: number;
    readonly secrets?: RunSecrets;
    readonly videoFetch?: VideoApiFetch;
    readonly warnings?: string[];
  },
  runWithAttachments: (attachments: readonly PreparedVideoAttachment[] | undefined) => Promise<T>,
  onPreparationError: (error: VideoPreparationError) => T,
): Promise<T> {
  const videoTransport = shouldUseVideoTransport(args.config, args.videos);
  let session: PreparedVideoSession | undefined;
  try {
    if (videoTransport !== null && args.videos && args.videos.length > 0) {
      if (!args.apiKey || !args.apiKey.trim()) {
        throw new VideoPreparationError(
          "video_upload_failed",
          "Video transport requires a non-empty API key.",
        );
      }
      session = await prepareVideosForAnalysis({
        provider: videoTransport,
        model: args.config.model,
        apiKey: args.apiKey,
        videos: args.videos,
        timeoutMs: args.config.timeoutMs,
        ...(args.signal === undefined ? {} : { signal: args.signal }),
        ...(args.inlineMaxBytes === undefined ? {} : { inlineMaxBytes: args.inlineMaxBytes }),
        ...(args.secrets === undefined ? {} : { secrets: args.secrets }),
        ...(args.videoFetch === undefined ? {} : { fetchFn: args.videoFetch }),
      });
    }
    return await runWithAttachments(session?.attachments);
  } catch (error) {
    if (error instanceof VideoPreparationError) {
      if (error.cleanupFailedIds && error.cleanupFailedIds.length > 0) {
        args.warnings?.push(formatCleanupWarning(videoTransport, error.cleanupFailedIds));
      }
      return onPreparationError(error);
    }
    throw error;
  } finally {
    if (session !== undefined) {
      const cleaned = await session.cleanup();
      if (cleaned.failed.length > 0) {
        args.warnings?.push(formatCleanupWarning(videoTransport, cleaned.failed));
      }
    }
  }
}

/** Execute one analysis cohort request with optional prepared video files and guaranteed cleanup. */
export function executeCohortWithVideos<
  TResponse extends {
    readonly status: string;
    readonly errorCode?: string | null;
    readonly output: unknown;
  },
  TResult,
  TRejected,
>(args: {
  readonly config: AnalysisConfig;
  readonly videos: readonly AnalysisVideoInput[] | undefined;
  readonly apiKey: string | undefined;
  readonly signal?: AbortSignal;
  readonly inlineMaxBytes?: number;
  readonly secrets?: RunSecrets;
  readonly videoFetch?: VideoApiFetch;
  readonly warnings?: string[];
  readonly dispatch: (preparedVideos?: readonly PreparedVideoAttachment[]) => Promise<TResponse>;
  readonly shouldRetry: (response: TResponse) => boolean;
  readonly settleRetries: () => void;
  readonly onValidating: () => void;
  readonly check: (
    output: unknown,
  ) => { ok: true; result: TResult } | { ok: false; error: string; rejected?: TRejected };
}): Promise<
  | { ok: true; result: TResult }
  | { ok: false; status: "failed" | "cancelled"; error: string; rejected?: TRejected }
> {
  return withPreparedRequestVideos(
    {
      config: args.config,
      videos: args.videos,
      apiKey: args.apiKey,
      ...(args.signal === undefined ? {} : { signal: args.signal }),
      ...(args.inlineMaxBytes === undefined ? {} : { inlineMaxBytes: args.inlineMaxBytes }),
      ...(args.secrets === undefined ? {} : { secrets: args.secrets }),
      ...(args.videoFetch === undefined ? {} : { videoFetch: args.videoFetch }),
      ...(args.warnings === undefined ? {} : { warnings: args.warnings }),
    },
    async (preparedVideos) => {
      let response = await args.dispatch(preparedVideos);
      // A request that ran out of output is sent once more while the cap admits it.
      while (!args.signal?.aborted && args.shouldRetry(response)) {
        response = await args.dispatch(preparedVideos);
      }
      args.settleRetries();
      if (response.status !== "completed") {
        return {
          ok: false,
          status: response.status === "cancelled" ? "cancelled" : "failed",
          error: `analysis_${response.errorCode ?? "provider_failed"}`,
        };
      }
      args.onValidating();
      const checked = args.check(response.output);
      return checked.ok ? checked : { ...checked, status: "failed" };
    },
    (error) => {
      args.settleRetries();
      const isCancelled = error.code === "video_cancelled";
      return {
        ok: false,
        status: isCancelled ? "cancelled" : "failed",
        error: isCancelled ? "analysis_cancelled" : `analysis_${error.code}`,
      };
    },
  );
}
