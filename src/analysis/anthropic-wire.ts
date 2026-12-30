// The Anthropic Messages API wire format of one analysis request
// (platform.claude.com/docs/en/api/messages, read 2026-12-25): what the request body says and how
// a response becomes an AnalysisProviderResult. provider.ts owns the transport around it.

import { isRecord } from "../run/type-guards.js";
import { INPUT_IMAGE_DATA_URL } from "./image-tokens.js";
import type { AnalysisProviderResult, AnalysisTokenUsage, AnalysisWire } from "./provider.js";

const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
/** Wire key for a message speaker, kept out of identifier spellings. */
const SPEAKER_KEY = "role";

const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 1e12;

/**
 * The response schema as Anthropic accepts it, and the constraints it leaves out. The Messages
 * API refuses output schemas carrying unsupported numeric bounds (`maxItems`, `minLength`,
 * `maxLength`) with HTTP 400, so those limits travel in the system instructions and
 * validation.ts checks the full schema after parsing.
 */
function withoutUnsupportedSchemaLimits(schema: unknown): { schema: unknown; limits: string[] } {
  const limits: string[] = [];
  const strip = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => strip(item, path));
    if (!isRecord(value)) return value;
    const label = path || "the answer";
    if (typeof value.maxItems === "number") limits.push(`${label} maxItems <= ${value.maxItems}`);
    if (typeof value.minLength === "number")
      limits.push(`${label} minLength >= ${value.minLength}`);
    if (typeof value.maxLength === "number")
      limits.push(`${label} maxLength <= ${value.maxLength}`);
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "maxItems" && key !== "minLength" && key !== "maxLength")
        .map(([key, child]) => [
          key,
          key === "properties" && isRecord(child)
            ? Object.fromEntries(
                Object.entries(child).map(([name, field]) => [
                  name,
                  strip(field, path ? `${path}.${name}` : name),
                ]),
              )
            : strip(child, key === "items" ? `${path}[]` : path),
        ]),
    );
  };
  return { schema: strip(schema, ""), limits };
}

/**
 * Anthropic's `input_tokens` counts uncached input only, while cache reads and cache writes are
 * separate parts of the full input billed on the request. Thinking tokens are part of
 * `output_tokens`. Replies served outside the standard global tier or with 1-hour cache writes
 * leave usage unpriced (null) rather than pricing them at the wrong rate.
 */
function usageOf(raw: unknown): AnalysisTokenUsage | null {
  const usage = record(record(raw).usage);
  const uncached = usage.input_tokens;
  const output = usage.output_tokens;
  const cached = usage.cache_read_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  if (!count(uncached) || !count(output) || !count(cached) || !count(write)) return null;
  if (typeof usage.service_tier === "string" && usage.service_tier !== "standard") return null;
  if (typeof usage.inference_geo === "string" && usage.inference_geo !== "global") return null;
  const cacheCreation = record(usage.cache_creation);
  const hourWrites = cacheCreation.ephemeral_1h_input_tokens ?? 0;
  if (!count(hourWrites) || hourWrites > 0) return null;
  const input = uncached + cached + write;
  if (!count(input)) return null;
  return {
    input,
    output,
    ...(cached > 0 ? { cachedInput: cached } : {}),
    ...(write > 0 ? { cacheWriteInput: write } : {}),
  };
}

/** One Messages reply whose only non-thinking content block is the JSON answer. */
function parseAnthropicMessage(raw: unknown): AnalysisProviderResult {
  const root = record(raw);
  const base = { output: null, usage: usageOf(raw), dispatched: true };
  if (root.type !== undefined && root.type !== "message") {
    return { ...base, status: "failed", errorCode: "invalid_response" };
  }
  const stopReason = typeof root.stop_reason === "string" ? root.stop_reason : undefined;
  if (stopReason === "refusal") return { ...base, status: "refused", errorCode: "refusal" };
  if (stopReason === "max_tokens") {
    return { ...base, status: "incomplete", errorCode: "output_incomplete" };
  }
  if (stopReason === "model_context_window_exceeded") {
    return { ...base, status: "failed", errorCode: "context_limit" };
  }
  if (stopReason !== "end_turn") {
    return { ...base, status: "failed", errorCode: "invalid_response" };
  }
  const content = Array.isArray(root.content) ? (root.content as unknown[]) : null;
  if (content === null) return { ...base, status: "failed", errorCode: "invalid_response" };
  const answerBlocks: Record<string, unknown>[] = [];
  for (const item of content) {
    if (!isRecord(item)) return { ...base, status: "failed", errorCode: "invalid_response" };
    if (item.type === "thinking" || item.type === "redacted_thinking") continue;
    if (item.type !== "text" || typeof item.text !== "string") {
      return { ...base, status: "failed", errorCode: "invalid_response" };
    }
    answerBlocks.push(item);
  }
  if (answerBlocks.length !== 1) {
    return { ...base, status: "failed", errorCode: "invalid_response" };
  }
  try {
    return {
      ...base,
      status: "completed",
      output: JSON.parse(answerBlocks[0]!.text as string) as unknown,
      errorCode: null,
    };
  } catch {
    return { ...base, status: "failed", errorCode: "invalid_response" };
  }
}

/**
 * One stateless request: no tools, adaptive thinking with the analysis's effort level, JSON
 * constrained to the schema via output_config.format, and base64 captures labelled by evidence key.
 */
export const anthropicWire: AnalysisWire = {
  url: () => ANTHROPIC_MESSAGES_URL,
  headers: (apiKey) => ({
    "x-api-key": apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
    "Content-Type": "application/json",
  }),
  body: (request) => {
    const { schema, limits } = withoutUnsupportedSchemaLimits(request.schema);
    const limitText =
      limits.length === 0
        ? ""
        : `\n\nThe response schema sent with this request omits its array and string length limits. Keep each field within its limit, by path: ${limits.join("; ")}.`;
    return {
      model: request.model,
      max_tokens: request.maxOutputTokens,
      system: [{ type: "text", text: request.instructions + limitText }],
      thinking: { type: "adaptive", display: "summarized" },
      output_config: {
        effort: request.reasoningEffort,
        format: { type: "json_schema", schema },
      },
      messages: [
        {
          [SPEAKER_KEY]: "user",
          content: [
            { type: "text", text: request.evidence },
            ...request.images.flatMap((image) => {
              const [, type, data] = INPUT_IMAGE_DATA_URL.exec(image.dataUrl)!;
              return [
                { type: "text", text: JSON.stringify({ captureEvidenceId: image.evidenceId }) },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: `image/${type}`,
                    data,
                  },
                },
              ];
            }),
          ],
        },
      ],
    };
  },
  parse: parseAnthropicMessage,
};
