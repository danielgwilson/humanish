// The OpenAI Responses API wire format of one analysis request: what the request body says and how
// a response becomes an AnalysisProviderResult. provider.ts owns the transport around it.

import { OPENAI_RESPONSES_URL } from "../actors/openai-endpoint.js";
import { isRecord } from "../run/type-guards.js";
import { openaiTextVerbosity } from "./models.js";
import type {
  AnalysisProviderRequest,
  AnalysisProviderResult,
  AnalysisTokenUsage,
  AnalysisWire,
} from "./provider.js";
import { DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL } from "./video.js";

const OPENAI_VIDEO_READ_OUTPUT_TYPES = new Set([
  "message",
  "reasoning",
  "video_read_call",
  "video_read_call_output",
  "video_metadata_call",
  "video_metadata_call_output",
]);

function hasOpenAiVideoAttachments(request: AnalysisProviderRequest | undefined): boolean {
  return (
    request?.model === DEFAULT_OPENAI_VIDEO_ANALYSIS_MODEL &&
    (request.videos?.some((video) => video.openaiFileId !== undefined) ?? false)
  );
}

const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 1e12;

function usageOf(raw: unknown): AnalysisTokenUsage | null {
  const usage = record(record(raw).usage);
  const details = record(usage.input_tokens_details);
  const input = usage.input_tokens;
  const output = usage.output_tokens;
  const cachedInput = details.cached_tokens;
  const cacheWriteInput = details.cache_write_tokens;
  if (
    !count(input) ||
    !count(output) ||
    (cachedInput !== undefined && !count(cachedInput)) ||
    (cacheWriteInput !== undefined && !count(cacheWriteInput)) ||
    ((cachedInput as number | undefined) ?? 0) + ((cacheWriteInput as number | undefined) ?? 0) >
      input
  )
    return null;
  return {
    input,
    output,
    ...(cachedInput === undefined ? {} : { cachedInput: cachedInput as number }),
    ...(cacheWriteInput === undefined ? {} : { cacheWriteInput: cacheWriteInput as number }),
  };
}

/** Text and usage wire shapes reuse the captured closing-report contract; refusal fails closed. */
function extractOpenAiVideoCallFileId(rec: Record<string, unknown>): string | null {
  if (typeof rec.file_id === "string" && rec.file_id.length > 0) return rec.file_id;
  if (typeof rec.video_id === "string" && rec.video_id.length > 0) return rec.video_id;
  const input = record(rec.input);
  if (typeof input.file_id === "string" && input.file_id.length > 0) return input.file_id;
  if (typeof input.video_id === "string" && input.video_id.length > 0) return input.video_id;
  if (typeof rec.arguments === "string") {
    try {
      const parsed = record(JSON.parse(rec.arguments));
      if (typeof parsed.file_id === "string" && parsed.file_id.length > 0) return parsed.file_id;
      if (typeof parsed.video_id === "string" && parsed.video_id.length > 0) return parsed.video_id;
    } catch {
      return null;
    }
  }
  return null;
}

export function parseAnalysisResponse(
  raw: unknown,
  request?: AnalysisProviderRequest,
): AnalysisProviderResult {
  const root = record(raw);
  const usage = usageOf(raw);
  const output = Array.isArray(root.output) ? root.output : [];
  const contents = output
    .filter((item) => record(item).type === "message")
    .flatMap((item) =>
      Array.isArray(record(item).content) ? (record(item).content as unknown[]) : [],
    );
  const base = { output: null, usage, dispatched: true };
  if (contents.some((item) => record(item).type === "refusal")) {
    return { ...base, status: "refused", errorCode: "refusal" };
  }
  if (root.status === "incomplete")
    return { ...base, status: "incomplete", errorCode: "output_incomplete" };
  const allowVideoRead = hasOpenAiVideoAttachments(request);
  const allowedOutputItem = (type: string): boolean =>
    allowVideoRead
      ? OPENAI_VIDEO_READ_OUTPUT_TYPES.has(type)
      : type === "message" || type === "reasoning";
  if (
    root.status !== "completed" ||
    output.some((item) => !allowedOutputItem(String(record(item).type)))
  ) {
    return { ...base, status: "failed", errorCode: "invalid_response" };
  }
  if (allowVideoRead) {
    const attachedFileIds = (request?.videos ?? [])
      .map((v) => v.openaiFileId)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    const videoItems = output.filter((item) => {
      const t = String(record(item).type);
      return (
        t === "video_read_call" ||
        t === "video_read_call_output" ||
        t === "video_metadata_call" ||
        t === "video_metadata_call_output"
      );
    });
    const anyBadItem = videoItems.some((item) => {
      const rec = record(item);
      const t = String(rec.type);
      if (t === "video_read_call" || t === "video_metadata_call") {
        return rec.status !== "completed";
      }
      if (rec.is_error === true || rec.error != null) return true;
      return rec.status !== undefined && rec.status !== "completed";
    });
    const completedReadCalls = videoItems.filter((item) => {
      const rec = record(item);
      return rec.type === "video_read_call" && rec.status === "completed";
    });
    const coveredFileIds = new Set<string>();
    for (const item of completedReadCalls) {
      const fileId = extractOpenAiVideoCallFileId(record(item));
      if (fileId !== null) coveredFileIds.add(fileId);
    }
    const allCovered =
      attachedFileIds.length > 0 && attachedFileIds.every((id) => coveredFileIds.has(id));
    if (anyBadItem || !allCovered) {
      return { ...base, status: "failed", errorCode: "invalid_response" };
    }
  }
  // A single JSON answer is expected. Do not concatenate multiple answer objects or expose a
  // refusal, reasoning item, or incomplete message as the report's prose.
  const messages = output.filter((item) => record(item).type === "message");
  const texts = contents.filter((item) => record(item).type === "output_text");
  if (
    messages.length !== 1 ||
    record(messages[0]).status !== "completed" ||
    record(messages[0]).role !== "assistant" ||
    texts.length !== 1 ||
    contents.length !== 1 ||
    typeof record(texts[0]).text !== "string"
  ) {
    return { ...base, status: "failed", errorCode: "invalid_response" };
  }
  try {
    return {
      ...base,
      status: "completed",
      output: JSON.parse(record(texts[0]).text as string) as unknown,
      errorCode: null,
    };
  } catch {
    return { ...base, status: "failed", errorCode: "invalid_response" };
  }
}

/** One stateless request: no stored response, no tools, the analysis's reasoning effort, strict
 * schema, and the model's text verbosity from models.ts. */
export const openaiWire: AnalysisWire = {
  url: () => OPENAI_RESPONSES_URL,
  headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }),
  body: (request) => {
    const verbosity = openaiTextVerbosity(request.model);
    const useVideoRead = hasOpenAiVideoAttachments(request);
    const videoContent = useVideoRead
      ? (request.videos ?? []).flatMap((video) =>
          video.openaiFileId === undefined
            ? []
            : [
                {
                  type: "input_text",
                  text: JSON.stringify({
                    videoStreamId: video.streamId,
                    durationMs: video.durationMs,
                    hasAudio: video.hasAudio,
                  }),
                },
                {
                  type: "input_video_reference",
                  execution: "server",
                  file_id: video.openaiFileId,
                },
              ],
        )
      : [];
    return {
      model: request.model,
      instructions: request.instructions,
      input: [
        {
          role: "user",
          content: [
            ...videoContent,
            { type: "input_text", text: request.evidence },
            ...request.images.flatMap((image) => [
              { type: "input_text", text: JSON.stringify({ captureEvidenceId: image.evidenceId }) },
              { type: "input_image", image_url: image.dataUrl, detail: "high" },
            ]),
          ],
        },
      ],
      store: false,
      ...(useVideoRead
        ? { tools: [{ type: "video_read", execution: "server" }] }
        : { tools: [], tool_choice: "none" }),
      truncation: "disabled",
      service_tier: "default",
      reasoning: { effort: request.reasoningEffort },
      max_output_tokens: request.maxOutputTokens,
      text: {
        format: {
          type: "json_schema",
          name: "study_analysis",
          strict: true,
          schema: request.schema,
        },
        ...(verbosity === undefined ? {} : { verbosity }),
      },
    };
  },
  parse: parseAnalysisResponse,
};
