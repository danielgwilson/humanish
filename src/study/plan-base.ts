// What every route planner shares: the plan fields common to all routes, the frozen residual config,
// and the requirement and subject helpers.

import { actorParticipantModel, resolveParticipantModel } from "../actors/computer-use/models.js";
import { PARTICIPANT_VENDORS } from "../actors/computer-use/providers.js";
import { redactEncodedText } from "../evidence/encoded-text.js";
import type {
  Brain,
  ComputerUsePlan,
  NonEmpty,
  PlannedAnalysis,
  ProvisionedSubject,
  Requirement,
  ResidualConfig,
} from "./plan-types.js";
import type { StudyConfig } from "./types.js";

export type Base = Omit<
  ComputerUsePlan,
  | "route"
  | "actor"
  | "runner"
  | "concurrency"
  | "arrivals"
  | "sessionBudgetMs"
  | "sandboxMs"
  | "caps"
  | "rerun"
>;

// A YAML alias can make a parsed record contain itself (an inline persona that names its own
// anchor), and structuredClone keeps the cycle, so each object is frozen once.
function deepFreeze<T>(value: T, frozen = new WeakSet<object>()): T {
  if (typeof value === "object" && value !== null && !frozen.has(value)) {
    frozen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, frozen);
    Object.freeze(value);
  }
  return value;
}

function residualOf(config: StudyConfig): Readonly<ResidualConfig> {
  const { comms, policies, defaults, review } = config;
  return deepFreeze(
    structuredClone({
      ...(comms === undefined ? {} : { comms }),
      ...(policies === undefined ? {} : { policies }),
      ...(defaults === undefined ? {} : { defaults }),
      ...(review === undefined ? {} : { review }),
      ...(config.execution?.desktop === undefined &&
      config.execution?.target === undefined &&
      config.execution?.network === undefined
        ? {}
        : {
            execution: {
              ...(config.execution?.desktop === undefined
                ? {}
                : { desktop: config.execution.desktop }),
              ...(config.execution?.target === undefined
                ? {}
                : { target: config.execution.target }),
              ...(config.execution?.network === undefined
                ? {}
                : { network: config.execution.network }),
            },
          }),
      subject: {
        ...(config.subject.clone === undefined ? {} : { clone: config.subject.clone }),
        ...(config.subject.localTree === undefined ? {} : { localTree: config.subject.localTree }),
        ...(config.subject.repos === undefined ? {} : { repos: config.subject.repos }),
        ...(config.subject.envValues === undefined ? {} : { envValues: config.subject.envValues }),
      },
    }),
  );
}

export function isNonEmpty<T>(values: readonly T[]): values is NonEmpty<T> {
  return values.length > 0;
}

export function planCaps(config: StudyConfig): ComputerUsePlan["caps"] {
  const caps = config.caps;
  return {
    ...(caps?.maxUsd === undefined ? {} : { maxUsd: caps.maxUsd }),
    ...(caps?.maxTotalUsd === undefined ? {} : { maxTotalUsd: caps.maxTotalUsd }),
  };
}

export function provisionedSubject(config: StudyConfig): ProvisionedSubject | undefined {
  const { serve, state } = config.subject;
  const env = config.subject.env ?? [];
  if (serve === undefined) return undefined;
  const withState = state === undefined ? {} : { state };
  if (config.subject.source === "local-tree")
    return { kind: "local-tree", serve, env, ...withState };
  const repo = config.subject.repos?.[0];
  if (config.subject.source !== "clone" || repo === undefined) return undefined;
  return { kind: "clone", repo, serve, env, ...withState };
}

/** Keys, env and local tools a live run checks right before it acquires anything. */
export function desktopRequirements(
  config: StudyConfig,
  args: {
    e2b: boolean;
    modal?: boolean;
    brain: Brain;
    localVm: boolean;
    hostBrowser?: boolean;
    externalCatch: boolean;
  },
): Requirement[] {
  const requirements: Requirement[] = [];
  if (args.e2b) requirements.push({ kind: "key", name: "E2B_API_KEY" });
  if (args.modal === true)
    requirements.push(
      { kind: "key", name: "MODAL_TOKEN_ID" },
      { kind: "key", name: "MODAL_TOKEN_SECRET" },
    );
  if (args.localVm) requirements.push({ kind: "local-vm" });
  if (args.hostBrowser === true) requirements.push({ kind: "host-browser" });
  if (args.brain.kind === "provider-key")
    requirements.push({ kind: "key", name: PARTICIPANT_VENDORS[args.brain.vendor].keyName });
  if (args.brain.kind === "local-agent")
    requirements.push({ kind: "local-agent", agent: args.brain.agent });
  const env = config.subject.source === "clone" || config.subject.source === "local-tree";
  const names = env ? (config.subject.env ?? []) : [];
  if (isNonEmpty(names)) requirements.push({ kind: "subject-env", names });
  const email = config.comms?.email;
  if (args.externalCatch && email?.kind === "fake" && email.external !== undefined)
    requirements.push({ kind: "external-catch", url: email.external.catchBaseUrl });
  if (email?.kind === "real")
    requirements.push({ kind: "receiving-connection", connection: email.connection });
  return requirements;
}

export function brainOf(config: StudyConfig, callerProvider: boolean): Brain {
  const actor = config.actor;
  if (callerProvider) return callerBrainOf(config);
  const declared = declaredModelOf(config);
  if (actor?.type === "local-agent")
    return { kind: "local-agent", agent: actor.localAgent ?? "codex", ...declared };
  // The planner refused a model actorParticipantModel cannot resolve before it asks for the brain.
  // An actor of no API participant type keeps the OpenAI default it always planned with.
  const resolved = actorParticipantModel(actor) ?? resolveParticipantModel(undefined);
  if (!resolved.ok) throw new Error(resolved.reason);
  return { kind: "provider-key", vendor: resolved.vendor, model: resolved.model, ...declared };
}

/** The brain of a run whose provider the library caller supplies. */
export function callerBrainOf(config: StudyConfig): Extract<Brain, { kind: "caller" }> {
  return { kind: "caller", ...declaredModelOf(config) };
}

function declaredModelOf(config: StudyConfig): { declaredModel?: string } {
  const model = config.actor?.model;
  return model === undefined ? {} : { declaredModel: model };
}

/**
 * The model a participant's spend is priced at when its provider reports none. A local agent or
 * a library caller runs a model humanish does not choose, so it keeps the gpt-5.6-sol rates it
 * was priced at before the computer-use default moved to a cheaper model.
 */
export function pricedModel(brain: Brain): string {
  if (brain.declaredModel !== undefined) return brain.declaredModel;
  return brain.kind === "provider-key" ? brain.model : UNREPORTED_MODEL_RATE;
}

const UNREPORTED_MODEL_RATE = "gpt-5.6-sol";

/** The fields every plan shares, from a config whose analysis already resolved. */
export function planBase(
  config: StudyConfig,
  input: {
    readonly dryRun: boolean;
    readonly analysis?: {
      readonly config?: PlannedAnalysis["config"] | undefined;
      readonly preferLargerOutput?: boolean | undefined;
      readonly explicitModel?: string | undefined;
    };
  },
): Base {
  const analysis = input.analysis?.config;
  return {
    studyId: config.id,
    // Every bundle writer takes the title from here, and review.md, run.json and the Observer show
    // it, so a key or sandbox URL in it, as written or encoded, would make verify grade the run
    // blocked.
    ...(config.title === undefined ? {} : { title: redactEncodedText(config.title) }),
    residual: residualOf(config),
    dryRun: input.dryRun,
    ...(analysis === undefined
      ? {}
      : {
          analysis: {
            config: analysis,
            trigger: config.review?.analysis === undefined ? "default" : "explicit",
            preferLargerOutput: input.analysis?.preferLargerOutput === true,
            ...(input.analysis?.explicitModel === undefined
              ? {}
              : { explicitModel: input.analysis.explicitModel }),
          },
        }),
    requirements: [],
  };
}
