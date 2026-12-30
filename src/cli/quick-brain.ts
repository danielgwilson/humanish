// Single-key auto-brain selection for zero-config quick-runs. Resolves available model keys in
// one pass (honoring process env, `.humanish/local/provider.env`, and `keys.env` without spawning
// unrelated vendor CLIs) and picks the fastest default computer-use model for the active vendor.

import { DEFAULT_GEMINI_LIVE_MODEL } from "../actors/computer-use/gemini-live-wire.js";
import { participantEffortReason, resolveParticipantModel } from "../actors/computer-use/models.js";
import type { ParticipantVendor } from "../actors/computer-use/providers.js";
import type { ReasoningEffort } from "../actors/reasoning-effort.js";
import {
  discoverProviderKeys,
  MODEL_API_KEYS,
  type KeyResolutionDeps,
} from "../keys/key-resolution.js";
import { cli } from "./invocation.js";

export interface SelectedQuickBrain {
  readonly vendor: ParticipantVendor;
  readonly model: string;
  readonly effort: ReasoningEffort;
  readonly apiKey: string;
  readonly keyName: string;
  readonly keySource: string;
  readonly voice?: boolean;
}

type QuickBrainFailureCode = "HUMANISH_QUICK_INVALID_OPTION" | "HUMANISH_QUICK_KEYS_MISSING";

export type QuickBrainSelection =
  | { readonly ok: true; readonly brain: SelectedQuickBrain }
  | { readonly ok: false; readonly code: QuickBrainFailureCode; readonly message: string };

interface KeyMatch {
  readonly vendor: ParticipantVendor;
  readonly apiKey: string;
  readonly keyName: string;
  readonly keySource: string;
}

const VENDOR_ORDER: readonly ParticipantVendor[] = ["openai", "google", "anthropic"];

/** Normalize CLI `--provider` names (`gemini` maps to the `google` participant vendor). */
export function normalizeQuickProvider(raw: string): ParticipantVendor | undefined {
  const lowered = raw.trim().toLowerCase();
  if (lowered === "openai") return "openai";
  if (lowered === "google" || lowered === "gemini") return "google";
  if (lowered === "anthropic") return "anthropic";
  return undefined;
}

function keyEnvNameForVendor(vendor: ParticipantVendor): string {
  if (vendor === "openai") return "OPENAI_API_KEY";
  if (vendor === "google") return "GEMINI_API_KEY";
  return "ANTHROPIC_API_KEY";
}

function keySetAliasForVendor(vendor: ParticipantVendor): string {
  return vendor === "google" ? "gemini" : vendor;
}

function readKeyFromResolvedEnv(
  env: Readonly<Record<string, string | undefined>>,
  sources: ReadonlyMap<string, string>,
  vendor: ParticipantVendor,
): KeyMatch | null {
  const sourceOf = (name: string): string => sources.get(name) ?? "process env";
  if (vendor === "openai") {
    const val = env.OPENAI_API_KEY?.trim();
    return val
      ? { vendor, apiKey: val, keyName: "OPENAI_API_KEY", keySource: sourceOf("OPENAI_API_KEY") }
      : null;
  }
  if (vendor === "google") {
    const gemini = env.GEMINI_API_KEY?.trim();
    if (gemini) {
      return {
        vendor,
        apiKey: gemini,
        keyName: "GEMINI_API_KEY",
        keySource: sourceOf("GEMINI_API_KEY"),
      };
    }
    const google = env.GOOGLE_API_KEY?.trim();
    if (google) {
      return {
        vendor,
        apiKey: google,
        keyName: "GOOGLE_API_KEY",
        keySource: sourceOf("GOOGLE_API_KEY"),
      };
    }
    return null;
  }
  const anthropic = env.ANTHROPIC_API_KEY?.trim();
  return anthropic
    ? {
        vendor,
        apiKey: anthropic,
        keyName: "ANTHROPIC_API_KEY",
        keySource: sourceOf("ANTHROPIC_API_KEY"),
      }
    : null;
}

async function resolveAvailableModelKeys(
  cwd: string,
  env: NodeJS.ProcessEnv,
  deps?: KeyResolutionDeps,
): Promise<{
  readonly resolvedEnv: NodeJS.ProcessEnv;
  readonly sources: ReadonlyMap<string, string>;
}> {
  const resolvedEnv: NodeJS.ProcessEnv = { ...env };
  const fills = await discoverProviderKeys({
    cwd,
    env: resolvedEnv,
    announce: () => {},
    only: MODEL_API_KEYS,
    ...(deps === undefined ? {} : { deps }),
  });
  return {
    resolvedEnv,
    sources: new Map(fills.map((fill) => [fill.name, fill.source])),
  };
}

function defaultBrainForVendor(
  vendor: ParticipantVendor,
): Pick<SelectedQuickBrain, "model" | "effort"> {
  if (vendor === "openai") return { model: "gpt-6.1-terra", effort: "low" };
  if (vendor === "google") return { model: "gemini-helium", effort: "low" };
  return { model: "claude-sonnet-5-6", effort: "low" };
}

async function selectVoiceQuickBrain(args: {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly normalizedProvider: ParticipantVendor | undefined;
  readonly model: string | undefined;
  readonly effort: ReasoningEffort | undefined;
  readonly keyDeps: KeyResolutionDeps | undefined;
}): Promise<QuickBrainSelection> {
  const { cwd, env, normalizedProvider, model, effort, keyDeps } = args;
  if (normalizedProvider !== undefined && normalizedProvider !== "google") {
    return {
      ok: false,
      code: "HUMANISH_QUICK_INVALID_OPTION",
      message: `--voice requires Google Gemini Live (${DEFAULT_GEMINI_LIVE_MODEL}); omit --provider or pass --provider google.`,
    };
  }
  if (model !== undefined && model !== DEFAULT_GEMINI_LIVE_MODEL) {
    return {
      ok: false,
      code: "HUMANISH_QUICK_INVALID_OPTION",
      message: `--voice uses ${DEFAULT_GEMINI_LIVE_MODEL}; omit --model or pass --model ${DEFAULT_GEMINI_LIVE_MODEL}.`,
    };
  }
  const resolved = resolveParticipantModel(DEFAULT_GEMINI_LIVE_MODEL, "google");
  if (resolved.ok) {
    const effortError = participantEffortReason(resolved, effort, "--effort");
    if (effortError !== undefined) {
      return { ok: false, code: "HUMANISH_QUICK_INVALID_OPTION", message: effortError };
    }
  }
  const { resolvedEnv, sources } = await resolveAvailableModelKeys(cwd, env, keyDeps);
  const key = readKeyFromResolvedEnv(resolvedEnv, sources, "google");
  if (!key) {
    return {
      ok: false,
      code: "HUMANISH_QUICK_KEYS_MISSING",
      message: `Voice mode (--voice / ${DEFAULT_GEMINI_LIVE_MODEL}) needs GEMINI_API_KEY (or GOOGLE_API_KEY). Export GEMINI_API_KEY or run \`${cli("keys set gemini")}\`.`,
    };
  }
  return {
    ok: true,
    brain: {
      vendor: "google",
      model: DEFAULT_GEMINI_LIVE_MODEL,
      effort: effort ?? "low",
      apiKey: key.apiKey,
      keyName: key.keyName,
      keySource: key.keySource,
      voice: true,
    },
  };
}

/**
 * Pick the fastest available computer-use brain from whichever single API key is configured.
 * Supports explicit `--provider`, `--model`, and `--effort` overrides and discovers model keys
 * once without spawning unrelated vendor CLIs.
 */
export async function selectQuickBrain(options: {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
  readonly voice?: boolean;
  readonly keyDeps?: KeyResolutionDeps;
}): Promise<QuickBrainSelection> {
  const { cwd, env, provider, model, effort, voice, keyDeps } = options;

  let normalizedProvider: ParticipantVendor | undefined;
  if (provider !== undefined) {
    normalizedProvider = normalizeQuickProvider(provider);
    if (normalizedProvider === undefined) {
      return {
        ok: false,
        code: "HUMANISH_QUICK_INVALID_OPTION",
        message: `Unsupported --provider "${provider}". Use openai, google (or gemini), or anthropic.`,
      };
    }
  }

  if (voice === true) {
    return selectVoiceQuickBrain({ cwd, env, normalizedProvider, model, effort, keyDeps });
  }

  if (model !== undefined) {
    const resolved = resolveParticipantModel(model, normalizedProvider);
    if (!resolved.ok) {
      return { ok: false, code: "HUMANISH_QUICK_INVALID_OPTION", message: resolved.reason };
    }
    const effortError = participantEffortReason(resolved, effort, "--effort");
    if (effortError !== undefined) {
      return { ok: false, code: "HUMANISH_QUICK_INVALID_OPTION", message: effortError };
    }
    const { resolvedEnv, sources } = await resolveAvailableModelKeys(cwd, env, keyDeps);
    const key = readKeyFromResolvedEnv(resolvedEnv, sources, resolved.vendor);
    if (!key) {
      const envName = keyEnvNameForVendor(resolved.vendor);
      return {
        ok: false,
        code: "HUMANISH_QUICK_KEYS_MISSING",
        message: `Model ${model} needs ${envName}. Export ${envName} or run \`${cli(`keys set ${keySetAliasForVendor(resolved.vendor)}`)}\`.`,
      };
    }
    const defaults = defaultBrainForVendor(resolved.vendor);
    return {
      ok: true,
      brain: {
        vendor: resolved.vendor,
        model: resolved.model,
        effort: effort ?? defaults.effort,
        apiKey: key.apiKey,
        keyName: key.keyName,
        keySource: key.keySource,
        ...(resolved.model === DEFAULT_GEMINI_LIVE_MODEL ? { voice: true } : {}),
      },
    };
  }

  if (normalizedProvider !== undefined) {
    const defaults = defaultBrainForVendor(normalizedProvider);
    const resolved = resolveParticipantModel(defaults.model, normalizedProvider);
    if (resolved.ok) {
      const effortError = participantEffortReason(resolved, effort, "--effort");
      if (effortError !== undefined) {
        return { ok: false, code: "HUMANISH_QUICK_INVALID_OPTION", message: effortError };
      }
    }
    const { resolvedEnv, sources } = await resolveAvailableModelKeys(cwd, env, keyDeps);
    const key = readKeyFromResolvedEnv(resolvedEnv, sources, normalizedProvider);
    if (!key) {
      const envName = keyEnvNameForVendor(normalizedProvider);
      return {
        ok: false,
        code: "HUMANISH_QUICK_KEYS_MISSING",
        message: `Provider ${normalizedProvider} needs ${envName}. Export ${envName} or run \`${cli(`keys set ${keySetAliasForVendor(normalizedProvider)}`)}\`.`,
      };
    }
    return {
      ok: true,
      brain: {
        vendor: normalizedProvider,
        model: defaults.model,
        effort: effort ?? defaults.effort,
        apiKey: key.apiKey,
        keyName: key.keyName,
        keySource: key.keySource,
      },
    };
  }

  const { resolvedEnv, sources } = await resolveAvailableModelKeys(cwd, env, keyDeps);
  const geminiOnly =
    readKeyFromResolvedEnv(resolvedEnv, sources, "openai") === null &&
    readKeyFromResolvedEnv(resolvedEnv, sources, "anthropic") === null;
  for (const vendor of VENDOR_ORDER) {
    const found = readKeyFromResolvedEnv(resolvedEnv, sources, vendor);
    if (!found) continue;
    const useGeminiLiveDefault = vendor === "google" && geminiOnly;
    const defaults = useGeminiLiveDefault
      ? { model: DEFAULT_GEMINI_LIVE_MODEL, effort: "low" as const }
      : defaultBrainForVendor(vendor);
    const resolved = resolveParticipantModel(defaults.model, vendor);
    if (resolved.ok) {
      const effortError = participantEffortReason(resolved, effort, "--effort");
      if (effortError !== undefined) {
        return { ok: false, code: "HUMANISH_QUICK_INVALID_OPTION", message: effortError };
      }
    }
    return {
      ok: true,
      brain: {
        vendor,
        model: defaults.model,
        effort: effort ?? defaults.effort,
        apiKey: found.apiKey,
        keyName: found.keyName,
        keySource: found.keySource,
        ...(useGeminiLiveDefault ? { voice: true } : {}),
      },
    };
  }

  return {
    ok: false,
    code: "HUMANISH_QUICK_KEYS_MISSING",
    message: `No model API key found. Export any one key (OPENAI_API_KEY, GEMINI_API_KEY, or ANTHROPIC_API_KEY) or save one with \`${cli("keys set openai|gemini|anthropic")}\`.`,
  };
}
