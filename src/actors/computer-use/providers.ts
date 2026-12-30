// The vendors an API-keyed computer-use participant runs on: the environment key each one reads,
// how its CuaProvider is built, the model it runs when a study names none, the effort levels it
// documents and the screenshots it can read. A study's brain names the vendor; planning reads the
// limits, the route reads the key and the session builds the provider through this table, so a
// vendor plugs in here, in its model rows (models.ts) and nowhere else in the participant path.

import { REASONING_EFFORTS, type ReasoningEffort } from "../reasoning-effort.js";
import {
  DEFAULT_ANTHROPIC_CU_EFFORT,
  DEFAULT_ANTHROPIC_CU_MODEL,
  createAnthropicMessagesProvider,
} from "./anthropic-provider.js";
import { ANTHROPIC_EFFORTS, frameSizeReason } from "./anthropic-wire.js";
import { DEFAULT_GEMINI_LIVE_MODEL, createGeminiLiveProvider } from "./gemini-live-provider.js";
import { createGeminiComputerUseProvider } from "./google-provider.js";
import {
  DEFAULT_GEMINI_CU_EFFORT,
  DEFAULT_GEMINI_CU_MODEL,
  GEMINI_EFFORTS,
} from "./google-wire.js";
import type { CuaProvider } from "./loop.js";
import {
  DEFAULT_OPENAI_CU_MODEL,
  DEFAULT_OPENAI_CU_REASONING_EFFORT,
  createOpenAiResponsesProvider,
} from "./openai-provider.js";
import type { FetchLike } from "./provider-http.js";

/** What the route decides about an API participant's provider, and the transport tests replace. */
export interface ParticipantProviderOptions {
  apiKey: string;
  /** Absent runs the vendor's default model. */
  model?: string;
  /** Absent sends the vendor's default effort, which the provider records in modelSettings. */
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
  /** OpenAI Fast or Ultrafast mode. Validation refuses it for a model without that tier's rate. */
  serviceTier?: "fast" | "ultrafast";
  /** One HTTP dispatch per turn, so a request whose usage is lost is never sent twice. */
  singleDispatch?: boolean;
  fetchFn?: FetchLike;
  delayFn?: (ms: number) => Promise<void>;
}

interface ParticipantVendorEntry {
  /** The environment variable that holds the vendor's API key. */
  readonly keyName: string;
  /** Additional env names checked in order when `keyName` is unset. */
  readonly fallbackKeyNames?: readonly string[];
  /** The model a participant on this vendor runs when the study names none. */
  readonly defaultModel: string;
  /** The reasoning effort a participant on this vendor runs when the study names none. */
  readonly defaultEffort: ReasoningEffort;
  /** Every effort level the vendor documents; a model it does not list is checked against these. */
  readonly efforts: readonly ReasoningEffort[];
  /** Why the vendor's models cannot read a width x height screenshot; absent when any size works. */
  readonly frameReason?: (width: number, height: number) => string | undefined;
  create(options: ParticipantProviderOptions): CuaProvider;
}

const VENDORS = {
  openai: {
    keyName: "OPENAI_API_KEY",
    defaultModel: DEFAULT_OPENAI_CU_MODEL,
    defaultEffort: DEFAULT_OPENAI_CU_REASONING_EFFORT,
    efforts: REASONING_EFFORTS,
    create: (options) =>
      createOpenAiResponsesProvider({
        ...options,
        transport: options.fetchFn === undefined ? "websocket" : "http",
      }),
  },
  anthropic: {
    keyName: "ANTHROPIC_API_KEY",
    defaultModel: DEFAULT_ANTHROPIC_CU_MODEL,
    defaultEffort: DEFAULT_ANTHROPIC_CU_EFFORT,
    efforts: ANTHROPIC_EFFORTS,
    frameReason: frameSizeReason,
    create: ({ serviceTier, ...options }) => {
      if (serviceTier !== undefined)
        throw new Error(
          "serviceTier is OpenAI Fast mode or Ultrafast mode, which Anthropic participants do not have.",
        );
      return createAnthropicMessagesProvider(options);
    },
  },
  google: {
    keyName: "GEMINI_API_KEY",
    fallbackKeyNames: ["GOOGLE_API_KEY"],
    defaultModel: DEFAULT_GEMINI_CU_MODEL,
    defaultEffort: DEFAULT_GEMINI_CU_EFFORT,
    efforts: GEMINI_EFFORTS,
    create: ({ serviceTier, ...options }) => {
      if (serviceTier !== undefined)
        throw new Error(
          "serviceTier is OpenAI Fast mode or Ultrafast mode, which Google Gemini participants do not have.",
        );
      if (options.model === DEFAULT_GEMINI_LIVE_MODEL) {
        return createGeminiLiveProvider({
          apiKey: options.apiKey,
          model: options.model,
          ...(options.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: options.reasoningEffort }),
          ...(options.delayFn === undefined ? {} : { delayFn: options.delayFn }),
        }).provider;
      }
      return createGeminiComputerUseProvider(options);
    },
  },
} as const satisfies Record<string, ParticipantVendorEntry>;

export type ParticipantVendor = keyof typeof VENDORS;

/** The environment variable names of the vendors' keys. */
export type ParticipantKeyName = (typeof VENDORS)[ParticipantVendor]["keyName"];

export const PARTICIPANT_VENDORS: Readonly<
  Record<ParticipantVendor, ParticipantVendorEntry & { readonly keyName: ParticipantKeyName }>
> = VENDORS;

/** The vendor names a study's actor.provider may take, in table order. */
export const PARTICIPANT_VENDOR_NAMES = Object.keys(PARTICIPANT_VENDORS) as ParticipantVendor[];

export const isParticipantVendor = (value: unknown): value is ParticipantVendor =>
  typeof value === "string" && Object.hasOwn(PARTICIPANT_VENDORS, value);

/** Every env name accepted for a participant key (primary first, then fallbacks). */
export function participantKeyNames(keyName: string): readonly string[] {
  const vendor = Object.values(PARTICIPANT_VENDORS).find((entry) => entry.keyName === keyName);
  return vendor?.fallbackKeyNames === undefined ? [keyName] : [keyName, ...vendor.fallbackKeyNames];
}

/**
 * Every vendor's key as `env` holds it, trimmed, empty when unset. A run reads all of them, whatever
 * vendor its participants use, so its scrub removes each one from what it records.
 */
export function participantKeys(
  env: Record<string, string | undefined>,
): Record<ParticipantVendor, string> {
  const keys = Object.entries(PARTICIPANT_VENDORS).map(([vendor, entry]) => {
    const names = [entry.keyName, ...(entry.fallbackKeyNames ?? [])];
    const value = names.map((name) => env[name]?.trim() ?? "").find((item) => item !== "") ?? "";
    return [vendor, value];
  });
  return Object.fromEntries(keys) as Record<ParticipantVendor, string>;
}
