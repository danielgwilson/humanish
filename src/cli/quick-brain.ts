// Single-key auto-brain selection for zero-config quick-runs. Prefers explicit process
// environment keys before falling back to humanish's key discovery chain, so exporting
// GEMINI_API_KEY or ANTHROPIC_API_KEY selects that vendor even if another key sits in keys.env.

import { participantEffortReason, resolveParticipantModel } from "../actors/computer-use/models.js";
import type { ParticipantVendor } from "../actors/computer-use/providers.js";
import type { ReasoningEffort } from "../actors/reasoning-effort.js";
import { discoverProviderKeys, type KeyResolutionDeps } from "../keys/key-resolution.js";

export interface SelectedQuickBrain {
  readonly vendor: ParticipantVendor;
  readonly model: string;
  readonly effort: ReasoningEffort;
  readonly apiKey: string;
  readonly keyName: string;
  readonly keySource: string;
  readonly transport: "http" | "websocket";
  readonly imageFormat: "png" | "jpeg";
}

export type QuickBrainSelection =
  | { readonly ok: true; readonly brain: SelectedQuickBrain }
  | { readonly ok: false; readonly message: string };

/**
 * Optional extension hook allowing alternate quick-run transports (such as a streaming voice
 * session) to customize the resolved brain without duplicating single-key discovery.
 */
export type QuickBrainCustomizer = (
  selected: SelectedQuickBrain,
  context: {
    readonly explicitProvider: boolean;
    readonly explicitModel: boolean;
    readonly explicitEffort: boolean;
  },
) => QuickBrainSelection | undefined;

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

function readExplicitKey(
  env: Readonly<Record<string, string | undefined>>,
  vendor: ParticipantVendor,
): KeyMatch | null {
  if (vendor === "openai") {
    const val = env.OPENAI_API_KEY?.trim();
    return val
      ? { vendor, apiKey: val, keyName: "OPENAI_API_KEY", keySource: "process env" }
      : null;
  }
  if (vendor === "google") {
    const gemini = env.GEMINI_API_KEY?.trim();
    if (gemini)
      return { vendor, apiKey: gemini, keyName: "GEMINI_API_KEY", keySource: "process env" };
    const google = env.GOOGLE_API_KEY?.trim();
    if (google)
      return { vendor, apiKey: google, keyName: "GOOGLE_API_KEY", keySource: "process env" };
    return null;
  }
  const anthropic = env.ANTHROPIC_API_KEY?.trim();
  return anthropic
    ? { vendor, apiKey: anthropic, keyName: "ANTHROPIC_API_KEY", keySource: "process env" }
    : null;
}

async function resolveKeyForVendor(
  vendor: ParticipantVendor,
  cwd: string,
  env: NodeJS.ProcessEnv,
  deps?: KeyResolutionDeps,
): Promise<KeyMatch | null> {
  const direct = readExplicitKey(env, vendor);
  if (direct) return direct;
  const scratch: NodeJS.ProcessEnv = { ...env };
  const fills = await discoverProviderKeys({
    cwd,
    env: scratch,
    announce: () => {},
    ...(deps === undefined ? {} : { deps }),
  });
  const byName = new Map(fills.map((fill) => [fill.name, fill.source]));
  const discovered = readExplicitKey(scratch, vendor);
  if (!discovered) return null;
  return {
    ...discovered,
    keySource: byName.get(discovered.keyName) ?? "discovered store",
  };
}

function defaultBrainForVendor(
  vendor: ParticipantVendor,
): Pick<SelectedQuickBrain, "model" | "effort" | "transport" | "imageFormat"> {
  if (vendor === "openai") {
    return {
      model: "gpt-6.1-terra",
      effort: "low",
      transport: "websocket",
      imageFormat: "jpeg",
    };
  }
  if (vendor === "google") {
    return {
      model: "gemini-helium",
      effort: "low",
      transport: "http",
      imageFormat: "jpeg",
    };
  }
  return {
    model: "claude-sonnet-5-6",
    effort: "low",
    transport: "http",
    imageFormat: "jpeg",
  };
}

function finalizeBrain(
  brain: SelectedQuickBrain,
  options: {
    readonly provider?: string;
    readonly model?: string;
    readonly effort?: ReasoningEffort;
    readonly customize?: QuickBrainCustomizer;
  },
): QuickBrainSelection {
  if (options.customize === undefined) return { ok: true, brain };
  const customized = options.customize(brain, {
    explicitProvider: options.provider !== undefined,
    explicitModel: options.model !== undefined,
    explicitEffort: options.effort !== undefined,
  });
  return customized ?? { ok: true, brain };
}

/**
 * Pick the fastest available computer-use brain from whichever single API key is set.
 * Supports explicit `--provider`, `--model`, and `--effort` overrides, plus a clean
 * `customize` seam for alternate quick-run transports.
 */
export async function selectQuickBrain(options: {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
  readonly keyDeps?: KeyResolutionDeps;
  readonly customize?: QuickBrainCustomizer;
}): Promise<QuickBrainSelection> {
  const { cwd, env, provider, model, effort, keyDeps } = options;

  let normalizedProvider: ParticipantVendor | undefined;
  if (provider !== undefined) {
    normalizedProvider = normalizeQuickProvider(provider);
    if (normalizedProvider === undefined) {
      return {
        ok: false,
        message: `Unsupported --provider "${provider}". Use openai, google (or gemini), or anthropic.`,
      };
    }
  }

  if (model !== undefined) {
    const resolved = resolveParticipantModel(model, normalizedProvider);
    if (!resolved.ok) {
      return { ok: false, message: resolved.reason };
    }
    const effortError = participantEffortReason(resolved, effort, "--effort");
    if (effortError !== undefined) {
      return { ok: false, message: effortError };
    }
    const key = await resolveKeyForVendor(resolved.vendor, cwd, env, keyDeps);
    if (!key) {
      const envName = keyEnvNameForVendor(resolved.vendor);
      return {
        ok: false,
        message: `Model ${model} needs ${envName}. Export ${envName} or run \`humanish keys set ${keySetAliasForVendor(resolved.vendor)}\`.`,
      };
    }
    const defaults = defaultBrainForVendor(resolved.vendor);
    return finalizeBrain(
      {
        vendor: resolved.vendor,
        model: resolved.model,
        effort: effort ?? defaults.effort,
        apiKey: key.apiKey,
        keyName: key.keyName,
        keySource: key.keySource,
        transport: defaults.transport,
        imageFormat: defaults.imageFormat,
      },
      options,
    );
  }

  if (normalizedProvider !== undefined) {
    const defaults = defaultBrainForVendor(normalizedProvider);
    const resolved = resolveParticipantModel(defaults.model, normalizedProvider);
    if (resolved.ok) {
      const effortError = participantEffortReason(resolved, effort, "--effort");
      if (effortError !== undefined) return { ok: false, message: effortError };
    }
    const key = await resolveKeyForVendor(normalizedProvider, cwd, env, keyDeps);
    if (!key) {
      const envName = keyEnvNameForVendor(normalizedProvider);
      return {
        ok: false,
        message: `Provider ${normalizedProvider} needs ${envName}. Export ${envName} or run \`humanish keys set ${keySetAliasForVendor(normalizedProvider)}\`.`,
      };
    }
    return finalizeBrain(
      {
        vendor: normalizedProvider,
        model: defaults.model,
        effort: effort ?? defaults.effort,
        apiKey: key.apiKey,
        keyName: key.keyName,
        keySource: key.keySource,
        transport: defaults.transport,
        imageFormat: defaults.imageFormat,
      },
      options,
    );
  }

  // Check explicit process env first so a single exported key always wins over stored keys.
  for (const vendor of VENDOR_ORDER) {
    const explicit = readExplicitKey(env, vendor);
    if (!explicit) continue;
    const defaults = defaultBrainForVendor(vendor);
    const resolved = resolveParticipantModel(defaults.model, vendor);
    if (resolved.ok) {
      const effortError = participantEffortReason(resolved, effort, "--effort");
      if (effortError !== undefined) return { ok: false, message: effortError };
    }
    return finalizeBrain(
      {
        vendor,
        model: defaults.model,
        effort: effort ?? defaults.effort,
        apiKey: explicit.apiKey,
        keyName: explicit.keyName,
        keySource: explicit.keySource,
        transport: defaults.transport,
        imageFormat: defaults.imageFormat,
      },
      options,
    );
  }

  // No explicit process env key: check the humanish key discovery chain.
  for (const vendor of VENDOR_ORDER) {
    const found = await resolveKeyForVendor(vendor, cwd, env, keyDeps);
    if (!found) continue;
    const defaults = defaultBrainForVendor(vendor);
    const resolved = resolveParticipantModel(defaults.model, vendor);
    if (resolved.ok) {
      const effortError = participantEffortReason(resolved, effort, "--effort");
      if (effortError !== undefined) return { ok: false, message: effortError };
    }
    return finalizeBrain(
      {
        vendor,
        model: defaults.model,
        effort: effort ?? defaults.effort,
        apiKey: found.apiKey,
        keyName: found.keyName,
        keySource: found.keySource,
        transport: defaults.transport,
        imageFormat: defaults.imageFormat,
      },
      options,
    );
  }

  return {
    ok: false,
    message:
      "No model API key found. Export any one key (OPENAI_API_KEY, GEMINI_API_KEY, or ANTHROPIC_API_KEY) or save one with `humanish keys set openai|gemini|anthropic`.",
  };
}
