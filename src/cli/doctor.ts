import { readFile, readdir, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import path from "node:path";
import { plural } from "../run/text.js";
import { listRuns } from "../run/stored-runs.js";
import {
  DOCTOR_KEYS,
  analysisKeyNames,
  probeKeySources,
  type KeyResolutionDeps,
  type DotenvLoad,
  type KeySourceProbe,
} from "../keys/key-resolution.js";
import {
  desktopPeerAdvice,
  humanishInstall,
  type HumanishInstall,
} from "../substrates/e2b/peer-install.js";
import {
  concurrentSandboxes,
  describeConcurrentSandboxes,
  describeSandboxCeiling,
  sandboxCeiling,
} from "../substrates/e2b/lifetime.js";
import { nodeSupportsTui, terminalSurfaceMessage, TUI_BUNDLE_URL } from "../tui/contract.js";
import {
  detectLocalAgents,
  localAgentDoctorMessage,
  localAgentReady,
  NO_LOCAL_AGENT_MESSAGE,
  type DetectedLocalAgent,
  type DetectLocalAgentsOptions,
} from "../actors/local-agent/cli.js";
import { leftoverClaudeTranscripts } from "../actors/local-agent/claude-participant.js";
import {
  studySetupChecks,
  studiesByRequiredKey,
  type StudySetupCheckArgs,
} from "../study/doctor.js";
import {
  prepareSelectedOutputDirectory,
  type PreparedSelectedOutputDirectory,
} from "../run/contained-output.js";
import {
  implicitProjectDirectoryExists,
  readImplicitProjectFile,
  validateCwd,
} from "../run/project.js";
import { cli } from "./invocation.js";
import { recordedVersion } from "./update-check.js";
import { CLI_VERSION } from "./version.js";

const DOCTOR_SCHEMA = "humanish.doctor-result.v1";

/**
 * A row's verdict, as the human output prints it. A "note" is advisory: it never fails the run, so
 * its `ok` is true. "not_checked" goes with `checked: false`.
 */
type DoctorStatus = "ok" | "missing" | "not_checked" | "note";

export interface DoctorResult {
  schema: typeof DOCTOR_SCHEMA;
  ok: boolean;
  cwd: string;
  /** The step to take first, such as preparing a local study's runtime. */
  next?: string;
  checks: Array<{
    name: string;
    ok: boolean;
    status: DoctorStatus;
    message: string;
    /**
     * Additive + optional. `false` means the check never ran: the directory could not be read, so
     * there is nothing to report about it either way. Absent means it ran and `ok` is its verdict.
     *
     * It exists so a failed check and an unrun one render differently. Without it an unrun row
     * shows the success text, such as `missing package.json: package.json is present and safe to
     * read` (labs/tui-self-study.yaml).
     */
    checked?: boolean;
  }>;
}

/**
 * Version 2.3.1 stopped holding a launched background command's event stream open. Version 2.3.2
 * also requires an e2b release whose background command handle supports sendStdin and closeStdin,
 * which the optional speech transport needs. On older releases the CLI could stay alive minutes
 * past a written result (measured 2026-09-04 on 2.2.3: twelve minutes).
 */
export const DESKTOP_SDK_FLOOR = "2.3.2";

/** The advisory `doctor` attaches to an installed desktop SDK older than the floor, else undefined. */
export function desktopSdkAdvisory(
  version: string | undefined,
  install: () => HumanishInstall = humanishInstall,
): string | undefined {
  if (version === undefined) return undefined;
  const parse = (value: string): number[] =>
    value
      .split(".")
      .slice(0, 3)
      .map((part) => Number.parseInt(part, 10));
  const have = parse(version);
  const floor = parse(DESKTOP_SDK_FLOOR);
  if (have.length < 3 || have.some((part) => !Number.isFinite(part))) return undefined;
  const older =
    have[0]! < floor[0]! ||
    (have[0] === floor[0] &&
      (have[1]! < floor[1]! || (have[1] === floor[1] && have[2]! < floor[2]!)));
  return older
    ? `@e2b/desktop ${version} is older than ${DESKTOP_SDK_FLOOR}, the supported floor for background command cleanup and stdin handles (older releases could keep the CLI alive for minutes after its result). To update it: ${desktopPeerAdvice(install(), "@e2b/desktop@latest").advice}`
    : undefined;
}

/** The doctor line for an absent desktop SDK, with the install command for where humanish runs from. */
export function missingDesktopSdkMessage(install: HumanishInstall): string {
  const { where, advice } = desktopPeerAdvice(install);
  return `optional peer @e2b/desktop is not installed${where}: dry runs work, but a live run with a desktop participant fails when it starts. ${advice}`;
}

/** The version of the @e2b/desktop that `import("@e2b/desktop")` resolves to from here, if readable. */
async function installedDesktopSdkVersion(): Promise<string | undefined> {
  try {
    const { createRequire } = await import("node:module");
    const manifest = createRequire(import.meta.url).resolve("@e2b/desktop/package.json");
    const parsed = JSON.parse(await readFile(manifest, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/** A row as a check writes it. Doctor derives `status`; an advisory row sets "note" itself. */
export type DoctorCheckDraft = Omit<DoctorResult["checks"][number], "status"> & {
  status?: "note";
};
type DoctorCheck = DoctorCheckDraft;
type StudySetup = Awaited<ReturnType<typeof studySetupChecks>>;

export async function doctor(
  cwdInput: string,
  options: {
    study?: string;
    env?: NodeJS.ProcessEnv;
    localAgents?: DetectLocalAgentsOptions;
    /** Where the key probe looks for vendor stores; tests point it at a temp home. */
    keyDeps?: KeyResolutionDeps;
    /** The hosted Codex participant's operator handshake; tests replace it. */
    codexParticipantReadiness?: StudySetupCheckArgs["codexParticipantReadiness"];
    /** The Codex account analyst's setup check; tests replace it. */
    codexAnalysisReadiness?: StudySetupCheckArgs["codexAnalysisReadiness"];
    /** What `--dotenv` loaded, so a key row names the file that supplied it. */
    dotenv?: DotenvLoad;
  } = {},
): Promise<DoctorResult> {
  const cwd = path.resolve(cwdInput);
  const cwdOk = await validateCwd(cwd)
    .then((error) => error === null)
    .catch(() => false);
  if (!cwdOk) {
    const checks = uncheckedProjectChecks(
      "this directory does not exist, or humanish cannot read it",
      "not checked: the target directory could not be read",
    );
    return { schema: DOCTOR_SCHEMA, ok: false, cwd, checks: withStatus(checks) };
  }

  let projectRoot: PreparedSelectedOutputDirectory;
  try {
    projectRoot = await prepareSelectedOutputDirectory(path.dirname(cwd), cwd);
  } catch {
    const checks = uncheckedProjectChecks(
      "target directory failed containment validation",
      "not checked: the containment check failed first",
    );
    return { schema: DOCTOR_SCHEMA, ok: false, cwd, checks: withStatus(checks) };
  }

  const env = options.env ?? process.env;
  const agents = await detectLocalAgents({ ...options.localAgents, env });
  const { probes, receivingKey } = await probeDoctorKeys(
    cwd,
    env,
    options.study,
    options.keyDeps,
    options.dotenv,
  );
  const keyPresent = (name: string) =>
    probes.some((probe) => probe.name === name && probe.source !== null);
  const setup = options.study
    ? await studySetupChecks({
        cwd,
        study: options.study,
        env,
        agents,
        keyPresent,
        ...(options.codexParticipantReadiness === undefined
          ? {}
          : { codexParticipantReadiness: options.codexParticipantReadiness }),
        ...(options.codexAnalysisReadiness === undefined
          ? {}
          : { codexAnalysisReadiness: options.codexAnalysisReadiness }),
      })
    : undefined;
  // Without --study, each key row names the studies that need it instead of failing.
  const keyUsers = setup ? undefined : await studiesByRequiredKey(cwd, keyPresent);
  const checks: DoctorCheck[] = [
    ...(await projectChecks(projectRoot)),
    await desktopSdkCheck(setup),
    ...(setup?.keys.includes("MODAL_TOKEN_ID") === true ? [await modalSdkCheck()] : []),
    sandboxCeilingCheck(env),
    concurrentSandboxesCheck(env),
    terminalSurfaceCheck(),
    ...versionCheck(env),
    ...localAgentChecks(agents),
    await claudeTranscriptCheck(env),
    ...keyChecks(probes, receivingKey, setup, keyUsers),
    ...(setup?.checks ?? [
      {
        name: "setup route",
        ok: true,
        message: `General capabilities only. Use ${cli("doctor --study <study>")} for the selected participant's requirements and separate analysis readiness.`,
      },
    ]),
  ];

  return {
    schema: DOCTOR_SCHEMA,
    ok: checks.every((check) => check.ok),
    cwd,
    ...(setup?.next === undefined ? {} : { next: setup.next }),
    checks: withStatus(checks),
  };
}

function withStatus(checks: readonly DoctorCheck[]): DoctorResult["checks"] {
  return checks.map((check) => ({
    ...check,
    status: check.ok ? (check.status ?? "ok") : check.checked === false ? "not_checked" : "missing",
  }));
}

/** The rows for a target directory doctor could not open: the failure, then three unrun checks. */
function uncheckedProjectChecks(targetMessage: string, reason: string): DoctorCheck[] {
  return [
    { name: "target cwd", ok: false, message: targetMessage },
    { name: "package.json", ok: false, checked: false, message: reason },
    { name: "humanish source", ok: false, checked: false, message: reason },
    { name: "runtime ignore", ok: false, checked: false, message: reason },
  ];
}

async function safeCheck(check: () => Promise<boolean>): Promise<boolean> {
  try {
    return await check();
  } catch {
    return false;
  }
}

/** The target directory, its package.json, the humanish/ source and the .humanish/ ignore rule. */
async function projectChecks(projectRoot: PreparedSelectedOutputDirectory): Promise<DoctorCheck[]> {
  return [
    {
      name: "target cwd",
      ok: true,
      message: "target directory exists",
    },
    await (async () => {
      try {
        const contents = await readImplicitProjectFile(projectRoot, "package.json");
        return {
          name: "package.json",
          ok: true,
          message:
            contents === null
              ? "package.json is absent; it is optional for humanish, so npm-script integration is skipped"
              : "package.json is present and safe to read",
        };
      } catch {
        return {
          name: "package.json",
          ok: false,
          message: "package.json could not be safely read",
        };
      }
    })(),
    await sourceCheck(projectRoot),
    await runtimeIgnoreCheck(projectRoot),
    await runStorageCheck(projectRoot.physicalPath),
  ];
}

// Each row says what it found, and a failing one names the command that fixes it.
async function sourceCheck(projectRoot: PreparedSelectedOutputDirectory) {
  const ok = await safeCheck(() => implicitProjectDirectoryExists(projectRoot, "humanish"));
  return {
    name: "humanish source",
    ok,
    message: ok
      ? "committed humanish/ source directory is present and safe to read"
      : `no readable humanish/ source directory; run ${cli("init --yes")}`,
  };
}

/** Never fails doctor: the disk a project's runs take is for its owner to judge. */
async function runStorageCheck(projectRoot: string): Promise<DoctorCheck> {
  const listed = await listRuns(projectRoot, { sizes: true });
  const free = await statfs(projectRoot).then(
    ({ bavail, bsize }) => `, ${gigabytes(bavail * bsize)} free on this disk`,
    () => "",
  );
  return {
    name: "run storage",
    ok: true,
    message: `${plural(listed.runs.length, "run")} in .humanish/runs take ${gigabytes(listed.totalBytes ?? 0)}${free}; ${cli("runs prune --older-than 30d")} previews a cleanup`,
  };
}

function gigabytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

async function runtimeIgnoreCheck(projectRoot: PreparedSelectedOutputDirectory) {
  const ok = await safeCheck(
    async () =>
      (await readImplicitProjectFile(projectRoot, ".gitignore"))?.includes(".humanish/") ?? false,
  );
  return {
    name: "runtime ignore",
    ok,
    message: ok
      ? ".gitignore lists .humanish/"
      : `.gitignore does not list .humanish/; run ${cli("init --yes")}`,
  };
}

/** The longest sandbox lifetime the E2B planners allow, and where that number came from. */
function sandboxCeilingCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const ceiling = sandboxCeiling(env);
  return { name: "e2b sandbox ceiling", ok: ceiling.ok, message: describeSandboxCeiling(ceiling) };
}

/** How many sandboxes the E2B planners run at once, and where that number came from. */
function concurrentSandboxesCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const limit = concurrentSandboxes(env);
  return {
    name: "e2b concurrent sandboxes",
    ok: limit.ok,
    message: describeConcurrentSandboxes(limit),
  };
}

/**
 * The optional peer dep every live browser and terminal route needs. `npx -y humanish` does not
 * pull optional peers, so without this check an adopter's first live run fails on it, safely and at
 * $0, but as a burned first impression on the flagship path. Answering it here means the readiness
 * command actually answers readiness.
 */
async function desktopSdkCheck(setup: StudySetup | undefined): Promise<DoctorCheck> {
  const present = await safeCheck(async () => {
    try {
      await import("@e2b/desktop");
      return true;
    } catch {
      return false;
    }
  });
  const version = present ? await installedDesktopSdkVersion() : undefined;
  const advisory = desktopSdkAdvisory(version);
  // Without --study nothing selects a desktop route yet, so an absent SDK is advisory.
  const advisoryOnly = !present && setup === undefined;
  return {
    name: "e2b desktop sdk",
    ok: present || advisoryOnly || setup?.desktop === false,
    ...(advisoryOnly ? { status: "note" as const } : {}),
    message: present
      ? `optional peer @e2b/desktop ${version ?? "(version unread)"} is installed; provider access is not tested${advisory === undefined ? "" : `. ${advisory}`}`
      : setup?.desktop === false
        ? "optional peer @e2b/desktop is absent; not required by the selected route"
        : missingDesktopSdkMessage(humanishInstall()),
  };
}

/** The optional `modal` peer, reported only for a study that runs on Modal, which needs it. */
async function modalSdkCheck(): Promise<DoctorCheck> {
  const present = await safeCheck(async () => {
    try {
      await import("modal");
      return true;
    } catch {
      return false;
    }
  });
  return {
    name: "modal sdk",
    ok: present,
    message: present
      ? "optional peer modal is installed; provider access is not tested"
      : `optional peer modal is absent, and this study runs on Modal. ${desktopPeerAdvice(humanishInstall(), "modal").advice}`,
  };
}

/**
 * The stakeholder surface. Reported as capability, never as a gate: the TUI is optional,
 * and `doctor` is itself mostly run by agents through a pipe, where a TTY requirement says
 * nothing about whether the project is ready. So this row is always ok.
 *
 * Who is reading decides the wording, and a real first-contact study
 * (labs/first-contact.yaml) is why. An agent evaluating humanish read
 * "`humanish tui` is available in an interactive terminal", correctly concluded it was not in
 * one, and dropped it, then wrote a report for a human that never mentioned the human
 * surface at all. Discovery worked; handoff did not. A capability described to a reader who
 * cannot use it has to be phrased as something to pass on, or it reads as "not for you" and
 * dies there.
 */
function terminalSurfaceCheck(): DoctorCheck {
  const supported = nodeSupportsTui();
  const bundlePresent = existsSync(TUI_BUNDLE_URL);
  return {
    name: "terminal surface",
    ok: true,
    ...(supported && bundlePresent ? {} : { status: "note" as const }),
    message: terminalSurfaceMessage({
      supported,
      bundlePresent,
      interactive: process.stdout.isTTY === true,
      nodeVersion: process.version,
    }),
  };
}

/** The latest version the update check recorded on this machine; no row before a check. */
function versionCheck(env: NodeJS.ProcessEnv): DoctorCheck[] {
  const recorded = recordedVersion(CLI_VERSION, env, env.HOME ?? homedir());
  if (recorded === undefined) return [];
  return [
    {
      name: "humanish version",
      ok: true,
      ...(recorded.newer ? { status: "note" as const } : {}),
      message: recorded.message,
    },
  ];
}

/** Probes the live-run keys, plus every key a live plan of the study requires, the participant
 * vendor's key, the receiving-email key a real-comms study names and the Gemini key a study
 * analyzed on Gemini reads. */
async function probeDoctorKeys(
  cwd: string,
  env: NodeJS.ProcessEnv,
  study: string | undefined,
  keyDeps: KeyResolutionDeps | undefined,
  dotenv: DotenvLoad | undefined,
): Promise<{ probes: KeySourceProbe[]; receivingKey: string | null }> {
  const keyNames = new Set(DOCTOR_KEYS);
  let receivingKey: string | null = null;
  if (study) {
    const { resolveStudyManifest } = await import("../study/discover.js");
    const resolved = await resolveStudyManifest(cwd, study);
    // The plan names the keys its route requires, such as the Modal token pair for either Modal
    // target. It is planned live whatever the file's mode, so a dry-run study lists the keys its
    // live run would need.
    const { planStudy } = await import("../study/plan.js");
    const planned = resolved.ok
      ? planStudy(resolved.config, { cwd, dryRun: false, env })
      : undefined;
    const target = resolved.ok ? resolved.config.execution?.target : undefined;
    if (planned?.ok === true) {
      for (const requirement of planned.planned.plan.requirements)
        if (requirement.kind === "key") keyNames.add(requirement.name);
    } else if (target === "modal-desktop" || target === "modal-terminal") {
      // A refused plan lists no keys. A study on Modal still gets its token rows, so the person
      // sees whether the tokens resolve while they fix the refusal.
      const modal = await import("../substrates/modal/sdk.js");
      keyNames.add(modal.MODAL_TOKEN_ID_ENV).add(modal.MODAL_TOKEN_SECRET_ENV);
    }
    // A study whose participants run on another vendor than OpenAI reads that vendor's key.
    const { actorParticipantModel } = await import("../actors/computer-use/models.js");
    const { PARTICIPANT_VENDORS } = await import("../actors/computer-use/providers.js");
    const participant = resolved.ok ? actorParticipantModel(resolved.config.actor) : undefined;
    if (participant?.ok === true) keyNames.add(PARTICIPANT_VENDORS[participant.vendor].keyName);
    // A study analyzed on Gemini or Anthropic reads that vendor's key, which no other study needs.
    const analysis = resolved.ok ? resolved.config.review?.analysis : undefined;
    if (typeof analysis === "object" && analysis !== null && analysis.provider === "gemini")
      keyNames.add(analysisKeyNames("gemini")[0]!);
    if (typeof analysis === "object" && analysis !== null && analysis.provider === "anthropic")
      keyNames.add(analysisKeyNames("anthropic")[0]!);
    if (resolved.ok && resolved.config.comms?.email?.kind === "real") {
      const { receivingRequiredKey } = await import("../comms/setup.js");
      receivingKey = await receivingRequiredKey(cwd, resolved.config.comms.email.connection);
      if (receivingKey) keyNames.add(receivingKey);
    }
  }
  const probes = await probeKeySources([...keyNames], {
    cwd,
    env,
    ...(keyDeps === undefined ? {} : { deps: keyDeps }),
    ...(dotenv === undefined ? {} : { dotenv }),
  });
  return { probes, receivingKey };
}

/**
 * The operator's own coding agents, one row each, reported as a capability and never a gate: a
 * machine with none is not broken, it just needs a provider key. These rows exist because "go make
 * an API key" is where most people trying humanish stop, and a developer very often already has one
 * of these signed in. An agent that cannot run participants (not signed in under the participant's
 * environment, sign-in unknown, or a Claude Code below the floor) is a note; `--study` fails on it
 * when the study selects that agent.
 */
function localAgentChecks(agents: readonly DetectedLocalAgent[]): DoctorCheck[] {
  if (agents.length === 0)
    return [{ name: "local agents", ok: true, message: NO_LOCAL_AGENT_MESSAGE }];
  return agents.map((agent) => ({
    name: `local agent ${agent.bin}`,
    ok: true,
    ...(localAgentReady(agent) ? {} : { status: "note" as const }),
    message: localAgentDoctorMessage(agent),
  }));
}

/**
 * Earlier releases let Claude Code save a transcript for every participant, with each screenshot it
 * read, under its projects folder and outside `.humanish/`. Participants now run with
 * `--no-session-persistence`; this row counts what earlier runs left and prints the command that
 * removes it. doctor never deletes anything.
 */
async function claudeTranscriptCheck(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const found = await leftoverClaudeTranscripts(env, env.HOME ?? homedir(), (directory) =>
    readdir(directory),
  );
  const name = "claude participant transcripts";
  if ("unreadable" in found)
    return {
      name,
      ok: true,
      status: "note",
      message: `could not list ${found.directory} (${found.unreadable}), so transcripts from earlier Claude Code participants were not counted. Check the folder for names ending in -humanish-claude-session-XXXXXX.`,
    };
  const count = found.names.length;
  const folders = `${count} transcript folder${count === 1 ? "" : "s"} from earlier Claude Code participants under ${found.directory} hold every screenshot those runs read, unblurred.`;
  return {
    name,
    ok: true,
    ...(count === 0 ? {} : { status: "note" as const }),
    message:
      count === 0
        ? `no transcript from an earlier Claude Code participant under ${found.directory}`
        : found.removeCommand === undefined
          ? `${folders} Remove these folders there: ${found.names.join(", ")}`
          : `${folders} Remove them with: ${found.removeCommand}`,
  };
}

/** "try-live", "try-live and local-browser", "a, b and c". */
function studyList(studies: readonly string[]): string {
  return studies.length < 2
    ? studies.join("")
    : `${studies.slice(0, -1).join(", ")} and ${studies.at(-1)}`;
}

/**
 * Provider-key discovery: which source supplies each live-run key, through the same
 * chain a live command resolves (env/--dotenv, project overlay, vendor stores, the
 * humanish user store). Values never appear; sources and fill commands do.
 *
 * With --study, a key the selected route requires fails when missing. Without it, `keyUsers` maps
 * each key to the project's labs that need it, and a key row never fails: a missing key one of
 * them needs is a note.
 */
function keyChecks(
  probes: readonly KeySourceProbe[],
  receivingKey: string | null,
  setup: StudySetup | undefined,
  keyUsers: ReadonlyMap<string, readonly string[]> | undefined,
): DoctorCheck[] {
  return probes.map((probe) => {
    const present = probe.source !== null;
    const hint =
      probe.name === receivingKey
        ? `provide ${probe.name} through process env or --dotenv`
        : probe.hint;
    if (probe.placeholder) {
      // A participant in a terminal study's sandbox reads this row. It names the placeholder so the
      // participant is not told it holds a key.
      const required = setup?.keys.includes(probe.name) === true;
      return {
        name: `key ${probe.name}`,
        ok: !required,
        ...(required ? {} : { status: "note" as const }),
        message: `not a key: ${probe.name} holds the placeholder humanish sets in a terminal study's sandbox, so no usable ${probe.name} is available here; ${hint}`,
      };
    }
    if (!setup) {
      const users = keyUsers?.get(probe.name) ?? [];
      const usedBy = users.length > 0 ? `used by ${studyList(users)}` : undefined;
      return {
        name: `key ${probe.name}`,
        ok: true,
        ...(present || usedBy === undefined ? {} : { status: "note" as const }),
        message: present
          ? `supplied by ${probe.source}; presence only, validity not tested${usedBy ? `; ${usedBy}` : ""}`
          : `missing; ${usedBy ?? "not used by any study in this project"}; ${hint}`,
      };
    }
    // GH_TOKEN is needed only for private clone subjects, so its absence is informational.
    const required = setup.keys.includes(probe.name);
    // A key the study is known not to read says so, so a present but unused key does not read as
    // one the run will use.
    const unused = setup.reads !== undefined && !setup.reads.has(probe.name);
    return {
      name: `key ${probe.name}`,
      ok: present || !required,
      message: present
        ? unused
          ? `present (${probe.source}), not used by this study`
          : `supplied by ${probe.source}; presence only, validity not tested`
        : required
          ? `missing from every source; ${hint}`
          : `not required for the selected participant route; ${hint}`,
    };
  });
}
