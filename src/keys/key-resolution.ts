// Provider-key discovery: resolve the keys a live run needs through each vendor's
// native chain instead of demanding a per-repo --dotenv that operators hand-copy keys into.
//
// The chain, per key, fill-only (a rung never overrides anything already present):
//   1. process env, including whatever --dotenv just loaded (explicit always wins);
//   2. `.humanish/local/provider.env`, the project-local overlay this CLI's own --help
//      examples document;
//   3. the owning vendor's native store, where one exists:
//        E2B_API_KEY  <- ~/.e2b/config.json (written by `e2b auth login`);
//        MODAL_TOKEN_ID, MODAL_TOKEN_SECRET <- ~/.modal.toml (written by `modal token new`);
//        GH_TOKEN     <- `gh auth token` (the gh CLI's credential chain);
//   4. the humanish user-level store `$XDG_CONFIG_HOME/humanish/keys.env`, written only by
//      `humanish keys set` (0600, prompted or --stdin), the fallback for vendors that ship
//      no machine chain of their own (OpenAI, Anthropic, Gemini).
//
// Every fill is announced by key name + source, never by value. The subject app's own
// `.env`/`.env.local` are never read: those hold product credentials, a different class
// of secret; this module only reads humanish-owned files and vendor-owned stores.
// `HUMANISH_STRICT_KEYS=1` disables every rung below process env.

import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { parse as parseToml } from "smol-toml";

import { loadEnvFile } from "./env-file.js";
import { cli } from "../cli/invocation.js";
import { humanishConfigFile } from "../cli/user-config.js";
import { EGRESS_PLACEHOLDER } from "../substrates/e2b/egress-keys.js";

/** A provider key humanish knows. */
interface ProviderKey {
  readonly name: string;
  /** The `humanish keys set <vendor>` alias for this key. */
  readonly vendor?: string;
  /** The vendor CLI's own login, whose store discovery reads this key from. */
  readonly login?: string;
  /** The key this name is a second spelling of. It is filled the way that key is. */
  readonly spellingOf?: string;
  /** This key's place in the `humanish keys` list (1 is first) and what humanish uses it for. */
  readonly listed?: { readonly order: number; readonly use: string };
  /** `humanish doctor` reports this key's source on every run, with or without `--study`. */
  readonly doctor?: true;
}

/**
 * The provider keys, in the order `humanish keys set` names their vendors. Implicit discovery fills
 * only these names and the user store holds only these. Everything else in an overlay or store file
 * is ignored and named: a repo-planted NODE_OPTIONS/LD_PRELOAD must never enter process env off a
 * file the operator did not explicitly pass (an explicit --dotenv remains the operator's own
 * full-file load). ANTHROPIC_API_KEY is listed for API participants on Anthropic; doctor reports it
 * only under `--study`, for a study whose participants run on Anthropic, since a Claude Code
 * participant runs on its own login and never receives it. CODEX_API_KEY is an alternative spelling
 * of the OpenAI key for terminal studies. Doctor reports AGENTMAIL_API_KEY only under `--study`, for
 * a study whose email connection names it, since a connection may name another variable, and
 * GEMINI_API_KEY only for a study whose participant or analysis runs on Gemini.
 */
const PROVIDER_KEYS: readonly ProviderKey[] = [
  {
    name: "OPENAI_API_KEY",
    vendor: "openai",
    listed: { order: 2, use: "participant model and analysis" },
    doctor: true,
  },
  {
    name: "E2B_API_KEY",
    vendor: "e2b",
    login: "e2b auth login",
    listed: { order: 1, use: "hosted desktops" },
    doctor: true,
  },
  {
    name: "MODAL_TOKEN_ID",
    vendor: "modal",
    login: "modal token new",
  },
  { name: "MODAL_TOKEN_SECRET", login: "modal token new" },
  // Which Modal environment sandboxes are created in; not a secret, but it names the account.
  { name: "MODAL_ENVIRONMENT" },
  {
    name: "ANTHROPIC_API_KEY",
    vendor: "anthropic",
    listed: { order: 6, use: "participant model on Anthropic" },
  },
  {
    name: "GH_TOKEN",
    vendor: "github",
    login: "gh auth login",
    listed: { order: 3, use: "private repository subjects" },
    doctor: true,
  },
  { name: "GITHUB_TOKEN", spellingOf: "GH_TOKEN" },
  { name: "CODEX_API_KEY", doctor: true },
  { name: "AGENTMAIL_API_KEY", vendor: "agentmail", listed: { order: 4, use: "email in studies" } },
  {
    name: "GEMINI_API_KEY",
    vendor: "gemini",
    listed: { order: 5, use: "participant model and analysis on Gemini" },
  },
  // Google's client libraries also read GOOGLE_API_KEY, and prefer it when both are set. humanish
  // reads GEMINI_API_KEY first: a GOOGLE_API_KEY exported for Maps or Firebase must not take the
  // place of the key `humanish keys set gemini` stored.
  { name: "GOOGLE_API_KEY", spellingOf: "GEMINI_API_KEY" },
];
const PROVIDER_KEY_SET = new Set(PROVIDER_KEYS.map((key) => key.name));
const providerKey = (name: string): ProviderKey | undefined =>
  PROVIDER_KEYS.find((key) => key.name === name);

/**
 * Every env name of the key `name` is a spelling of, in the order humanish reads them: the key's
 * own name, then its second spellings. Discovery treats them as one key.
 */
function keyNames(name: string): readonly string[] {
  const own = providerKey(name)?.spellingOf ?? name;
  return [own, ...PROVIDER_KEYS.filter((key) => key.spellingOf === own).map((key) => key.name)];
}

/** The key each API analyst reads, under its first spelling. */
const ANALYSIS_KEYS = {
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
} as const;

/** The model API key names used by computer-use participants and API analysts (no CLI logins). */
export const MODEL_API_KEYS: ReadonlySet<string> = new Set([
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "ANTHROPIC_API_KEY",
]);

/** The env names an API analyst's key may have, in the order they are read. */
export const analysisKeyNames = (vendor: keyof typeof ANALYSIS_KEYS): readonly string[] =>
  keyNames(ANALYSIS_KEYS[vendor]);

/** An API analyst's key from `env`: the first of its names with a non-blank value, else "". */
export function analysisApiKey(
  vendor: keyof typeof ANALYSIS_KEYS,
  env: Readonly<Record<string, string | undefined>>,
): string {
  for (const name of analysisKeyNames(vendor)) if (env[name]?.trim()) return env[name]!;
  return "";
}

/** The vendor aliases `humanish keys set` accepts. A raw ENV_NAME is also accepted. */
export const KEY_VENDORS = PROVIDER_KEYS.flatMap((key) =>
  key.vendor === undefined ? [] : [key.vendor],
);

/** The keys `humanish keys` lists, in its order, each with what humanish uses it for. */
export const LISTED_KEYS = PROVIDER_KEYS.flatMap(({ name, listed }) =>
  listed === undefined ? [] : [{ name, ...listed }],
)
  .sort((a, b) => a.order - b.order)
  .map(({ name, use }) => ({ name, use }));

/** The keys `humanish doctor` reports on every run, in its row order. */
export const DOCTOR_KEYS = PROVIDER_KEYS.flatMap(({ name, doctor }) => (doctor ? [name] : []));

/** An env for a vendor CLI that discovery runs: the caller's, without any provider key name. */
function withoutProviderKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !PROVIDER_KEY_SET.has(name)));
}

export interface ResolvedKeyFill {
  name: string;
  /** Human-readable source label (a path or command name), never a value. */
  source: string;
}

export interface KeyResolutionDeps {
  /** Injectable for tests: run `gh auth token`-style probes. Resolves to trimmed single-line
   *  stdout, or null on any failure (missing binary, non-zero exit, empty/multi-line output). */
  execText?: (
    command: string,
    args: string[],
    timeoutMs: number,
    env?: NodeJS.ProcessEnv,
  ) => Promise<string | null>;
  homeDir?: string;
}

const PROJECT_OVERLAY_RELATIVE = path.join(".humanish", "local", "provider.env");

export function userKeyStorePath(env: NodeJS.ProcessEnv, deps: KeyResolutionDeps = {}): string {
  return humanishConfigFile(env, "keys.env", deps.homeDir);
}

function e2bConfigPath(deps: KeyResolutionDeps): string {
  return path.join(deps.homeDir ?? homedir(), ".e2b", "config.json");
}

/**
 * The token pair and environment of the Modal CLI's profile, as Modal picks it: MODAL_PROFILE
 * when set, else the profile marked `active`, else the only profile. Null when there is none.
 */
function readModalProfile(
  env: NodeJS.ProcessEnv,
  deps: KeyResolutionDeps,
): { tokenId: string; tokenSecret: string; environment?: string } | null {
  try {
    const file =
      env.MODAL_CONFIG_PATH?.trim() || path.join(deps.homeDir ?? homedir(), ".modal.toml");
    if (!isRegularFile(file)) return null;
    const profiles: [string, Record<string, unknown>][] = [];
    for (const [name, values] of Object.entries(parseToml(readFileSync(file, "utf8")) as object))
      if (values !== null && typeof values === "object" && !Array.isArray(values))
        profiles.push([name, values as Record<string, unknown>]);
    const named = env.MODAL_PROFILE?.trim();
    const profile = named
      ? profiles.find(([name]) => name === named)?.[1]
      : (profiles.find(([, values]) => values.active === true)?.[1] ??
        (profiles.length === 1 ? profiles[0]?.[1] : undefined));
    const text = (value: unknown): string | undefined =>
      typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
    const tokenId = text(profile?.token_id);
    const tokenSecret = text(profile?.token_secret);
    if (tokenId === undefined || tokenSecret === undefined) return null;
    const environment = text(profile?.environment);
    return { tokenId, tokenSecret, ...(environment === undefined ? {} : { environment }) };
  } catch {
    return null;
  }
}

/** Default exec: bounded, quiet, stdin closed; null on any failure. Never throws. */
function defaultExecText(
  command: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "ignore"],
        ...(env === undefined ? {} : { env }),
      });
    } catch {
      resolve(null);
      return;
    }
    let out = "";
    let settled = false;
    const settle = (value: string | null): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // best effort
      }
      settle(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", () => settle(null));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        settle(null);
        return;
      }
      const trimmed = out.trim();
      settle(trimmed.length > 0 && !trimmed.includes("\n") ? trimmed : null);
    });
  });
}

/** Read the E2B team key from the e2b CLI's own config. Defensive on shape: accept the
 *  documented `teamApiKey`, fall back to `apiKey`; anything else is a miss, never an error. */
function readE2bConfigKey(deps: KeyResolutionDeps): string | null {
  try {
    const raw = readFileSync(e2bConfigPath(deps), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    for (const field of ["teamApiKey", "apiKey"]) {
      const value = record[field];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
    return null;
  } catch {
    return null;
  }
}

/** Refuse to read a store through a symlink: a repo-local overlay that is secretly a link to
 *  an unrelated file is exactly the retargeting shape the artifact paths refuse elsewhere. */
function isRegularFile(filePath: string): boolean {
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Fill missing provider keys into `env` from the discovery chain, announcing each fill as
 * `NAME from SOURCE`. Returns the fills. Opt-out: HUMANISH_STRICT_KEYS=1 returns [] untouched.
 * With `announced`, every key is still filled, and only the fills it names are announced.
 */
export async function discoverProviderKeys(args: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  announce: (line: string) => void;
  deps?: KeyResolutionDeps;
  announced?: ReadonlySet<string>;
  /** When provided, only inspect and fill keys in this set (skipping unrelated vendor CLI logins). */
  only?: ReadonlySet<string>;
}): Promise<ResolvedKeyFill[]> {
  const { cwd, env, announce, announced, only } = args;
  const deps = args.deps ?? {};
  if (env.HUMANISH_STRICT_KEYS?.trim() === "1") return [];
  const fills: ResolvedKeyFill[] = [];
  const ignored: string[] = [];
  // Fill-only means presence wins, including an explicitly-set empty value: an operator who
  // exported OPENAI_API_KEY="" said "off", and a rung that "fixes" that has overridden them.
  // Only a truly-unset name is fillable, and only while no spelling of its key was set before
  // discovery: a repo overlay's GOOGLE_API_KEY must not stand beside, and outrank, an exported
  // GEMINI_API_KEY. Spellings that discovery itself fills may stand together.
  const explicit = new Set(Object.keys(env).filter((name) => env[name] !== undefined));
  const wanted = (name: string): boolean => only === undefined || only.has(name);
  const fillable = (name: string): boolean =>
    wanted(name) &&
    env[name] === undefined &&
    keyNames(name).every((spelling) => !explicit.has(spelling));
  const fill = (name: string, value: string, source: string): void => {
    env[name] = value;
    fills.push({ name, source });
  };

  // Rung 2: the documented project-local overlay. Parsed atomically against a scratch env so a
  // file loadEnvFile rejects can never half-apply: otherwise lines before the parse error would
  // land in env unannounced. Only allowlisted provider names cross
  // from the file into the real env.
  const overlayPath = path.resolve(cwd, PROJECT_OVERLAY_RELATIVE);
  if (isRegularFile(overlayPath) && !dirIsSymlink(overlayPath)) {
    const scratch: NodeJS.ProcessEnv = {};
    const overlay = await loadEnvFile(cwd, PROJECT_OVERLAY_RELATIVE, scratch);
    if (overlay.ok) {
      for (const name of overlay.loaded) {
        const value = scratch[name];
        if (value === undefined) continue;
        if (!PROVIDER_KEY_SET.has(name)) {
          if (only === undefined) ignored.push(`${name} (${PROJECT_OVERLAY_RELATIVE})`);
          continue;
        }
        if (!fillable(name)) continue;
        fill(name, value, PROJECT_OVERLAY_RELATIVE);
      }
    }
  }

  // Rung 3a: the e2b CLI's own login store.
  if (fillable("E2B_API_KEY")) {
    const teamKey = readE2bConfigKey(deps);
    if (teamKey !== null) fill("E2B_API_KEY", teamKey, "~/.e2b/config.json (e2b auth login)");
  }

  // Rung 3b: the modal CLI's profile. Both tokens come from the same profile or neither does.
  if (fillable("MODAL_TOKEN_ID") && fillable("MODAL_TOKEN_SECRET")) {
    const profile = readModalProfile(env, deps);
    if (profile !== null) {
      const source = "~/.modal.toml (modal token new)";
      fill("MODAL_TOKEN_ID", profile.tokenId, source);
      fill("MODAL_TOKEN_SECRET", profile.tokenSecret, source);
      if (profile.environment !== undefined && fillable("MODAL_ENVIRONMENT"))
        fill("MODAL_ENVIRONMENT", profile.environment, source);
    }
  }

  // Rung 3c: the gh CLI's credential chain. Only consulted when neither GitHub env name is
  // present; fills GH_TOKEN (the name humanish reads first). gh runs without any provider key in
  // its environment, so the keys the rungs above just filled stay in this process.
  if (wanted("GH_TOKEN") && keyNames("GH_TOKEN").every((name) => env[name] === undefined)) {
    const exec = deps.execText ?? defaultExecText;
    const token = await exec("gh", ["auth", "token"], 3_000, withoutProviderKeys(env));
    if (token !== null) fill("GH_TOKEN", token, "gh auth token");
  }

  // Rung 4: the humanish user-level store, read with the same lenient parser `keys set`/`list`
  // use, so one hand-mangled line degrades to that line alone instead of silently voiding the
  // whole store, as the strict parser would.
  const storePath = userKeyStorePath(env, deps);
  if (isRegularFile(storePath) && !dirIsSymlink(storePath)) {
    for (const [name, value] of readStoreEntries(storePath)) {
      if (!PROVIDER_KEY_SET.has(name)) {
        if (only === undefined) ignored.push(`${name} (${storeLabel(env, deps)})`);
        continue;
      }
      if (!fillable(name)) continue;
      fill(name, value, storeLabel(env, deps));
    }
  }

  for (const fill_ of fills)
    if (announced === undefined || announced.has(fill_.name))
      announce(`humanish keys: ${fill_.name} from ${fill_.source}`);
  for (const name of ignored)
    announce(
      `humanish keys: ignored ${name}, which is not a provider key. Discovery loads provider keys only; pass the file with --dotenv to load every name in it.`,
    );
  return fills;
}

/** Extract model key names that have a non-empty assignment in `filePath` without retaining values. */
function readNonEmptyModelKeyNames(filePath: string): ReadonlySet<string> {
  const names = new Set<string>();
  if (!isRegularFile(filePath) || dirIsSymlink(filePath)) return names;
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return names;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trimStart() : trimmed;
    const sep = withoutExport.indexOf("=");
    if (sep <= 0) continue;
    const name = withoutExport.slice(0, sep).trim();
    if (!MODEL_API_KEYS.has(name)) continue;
    const rhs = withoutExport
      .slice(sep + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, "$2")
      .trim();
    if (rhs.length > 0) names.add(name);
  }
  return names;
}

/**
 * Inspect which model API key names exist across `env`, the project-local overlay, and the user
 * store without returning secret values, mutating `env`, loading credential maps, or spawning
 * external CLIs. Honors `HUMANISH_STRICT_KEYS=1` and explicit empty-string env overrides so
 * `--dry-run` selects the same vendor as a live run.
 */
export async function listAvailableModelKeyNames(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  deps: KeyResolutionDeps = {},
): Promise<ReadonlySet<string>> {
  const available = new Set<string>();
  const explicit = new Set(Object.keys(env).filter((name) => env[name] !== undefined));
  for (const name of MODEL_API_KEYS) {
    if ((env[name]?.trim() ?? "") !== "") available.add(name);
  }
  if (env.HUMANISH_STRICT_KEYS?.trim() === "1") return available;

  const fillable = (name: string): boolean =>
    MODEL_API_KEYS.has(name) &&
    !available.has(name) &&
    keyNames(name).every((spelling) => !explicit.has(spelling));

  const overlayPath = path.resolve(cwd, PROJECT_OVERLAY_RELATIVE);
  for (const name of readNonEmptyModelKeyNames(overlayPath)) {
    if (fillable(name)) available.add(name);
  }

  const storePath = userKeyStorePath(env as NodeJS.ProcessEnv, deps);
  for (const name of readNonEmptyModelKeyNames(storePath)) {
    if (fillable(name)) available.add(name);
  }
  return available;
}

/** True when the file's parent directory is (or traverses) a symlink at its last component:
 *  the dir-level retarget that defeats a file-level lstat check. */
function dirIsSymlink(filePath: string): boolean {
  try {
    return lstatSync(path.dirname(filePath)).isSymbolicLink();
  } catch {
    return false;
  }
}

function storeLabel(env: NodeJS.ProcessEnv, deps: KeyResolutionDeps): string {
  const home = deps.homeDir ?? homedir();
  return userKeyStorePath(env, deps).replace(home, "~");
}

/** What `--dotenv` loaded: the path as given, and the names it set because they were unset. */
export interface DotenvLoad {
  path: string;
  names: readonly string[];
}

export interface KeySourceProbe {
  name: string;
  /** The source that supplies the key right now, or null when missing everywhere. */
  source: string | null;
  /** The command/path that would fill it when missing. */
  hint: string;
  /** Set when the env holds the inert value a terminal study's sandbox gets in place of a key, and
   *  no other source supplies one. `source` is then null. */
  placeholder?: true;
}

/** The nearest fill instruction for a missing key. Doctor rows use it, and it is appended to
 *  *_KEYS_MISSING errors so the failure names the fix. */
export function missingKeyHint(name: string): string {
  const named = providerKey(name);
  const key = named?.spellingOf === undefined ? named : providerKey(named.spellingOf);
  const set = `\`${cli(`keys set ${key?.vendor ?? name}`)}\``;
  return key?.login === undefined ? `run ${set}` : `run \`${key.login}\`, or ${set}`;
}

/** One shared suffix for *_KEYS_MISSING messages: where discovery looked, and what fills each
 *  missing key. Pure text; never values. */
export function describeMissingKeys(names: string[], env: NodeJS.ProcessEnv): string {
  const hints = names.map((name) => `${name}: ${missingKeyHint(name)}`).join("; ");
  const strict = env.HUMANISH_STRICT_KEYS?.trim() === "1";
  const chain = strict
    ? "key discovery is disabled (HUMANISH_STRICT_KEYS=1); only process env and --dotenv are read"
    : `also checked ${PROJECT_OVERLAY_RELATIVE}, ~/.e2b/config.json, ~/.modal.toml, gh auth token, and ${path.join("~", ".config", "humanish", "keys.env")}`;
  return `${chain}. Fill: ${hints}.`;
}

/**
 * Non-mutating probe for doctor: report, per key, the source that currently supplies it.
 * Runs the same chain against a scratch copy of env so nothing observable changes.
 */
export async function probeKeySources(
  names: readonly string[],
  args: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    deps?: KeyResolutionDeps;
    /** The names `--dotenv` put into `env`, so their rows name the file, not the process env. */
    dotenv?: DotenvLoad;
  },
): Promise<KeySourceProbe[]> {
  // A terminal study's sandbox sets CODEX_API_KEY to an inert placeholder so Codex starts; the key
  // itself stays in the host-side egress proxy. The placeholder is no key, so it counts as unset and
  // discovery may still find a real one.
  const placeholder = (name: string): boolean => args.env[name]?.trim() === EGRESS_PLACEHOLDER;
  const scratch: NodeJS.ProcessEnv = { ...args.env };
  for (const name of names) if (placeholder(name)) delete scratch[name];
  const fills = await discoverProviderKeys({
    cwd: args.cwd,
    env: scratch,
    announce: () => {},
    ...(args.deps === undefined ? {} : { deps: args.deps }),
  });
  const bySource = new Map(
    fills
      .filter((fill) => (scratch[fill.name]?.trim() ?? "") !== "")
      .map((fill) => [fill.name, fill.source]),
  );
  const setInEnv = (name: string): boolean =>
    args.env[name] !== undefined && args.env[name]?.trim() !== "";
  return names.map((name) => {
    const inEnv = setInEnv(name) && !placeholder(name);
    // A second spelling of the key in the env or discovered stores (such as GITHUB_TOKEN for
    // GH_TOKEN, or GOOGLE_API_KEY for GEMINI_API_KEY) is the same credential; reporting "missing"
    // while it is present would disagree with runtime admission.
    const spelling = PROVIDER_KEYS.find(
      (key) => key.spellingOf === name && setInEnv(key.name) && !placeholder(key.name),
    )?.name;
    const discoveredSpelling = PROVIDER_KEYS.find(
      (key) => key.spellingOf === name && bySource.has(key.name),
    );
    const source = inEnv
      ? args.dotenv?.names.includes(name)
        ? `--dotenv ${args.dotenv.path}`
        : "process env"
      : spelling !== undefined
        ? `process env (${spelling})`
        : (bySource.get(name) ??
          (discoveredSpelling === undefined
            ? null
            : `${bySource.get(discoveredSpelling.name)!} (${discoveredSpelling.name})`));
    return {
      name,
      source,
      hint: missingKeyHint(name),
      ...(source === null && placeholder(name) ? { placeholder: true as const } : {}),
    };
  });
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Resolve a `humanish keys set` target: a vendor alias or a raw env name. Null = invalid. */
export function resolveKeyName(vendorOrName: string): string | null {
  const vendor = vendorOrName.toLowerCase();
  const key = PROVIDER_KEYS.find((candidate) => candidate.vendor === vendor);
  if (key !== undefined) return key.name;
  return ENV_NAME.test(vendorOrName) ? vendorOrName : null;
}

/** Write one key into the user store (0700 dir, 0600 file). Only allowlisted provider names
 *  are storable (the store feeds implicit discovery, so an arbitrary-name store would be an env
 *  injection vector with extra steps). The value must be a single non-empty line that
 *  round-trips the store's own parser byte-identically, and the write refuses symlinks at the
 *  file and its parent directory. */
export function setUserKey(
  name: string,
  value: string,
  env: NodeJS.ProcessEnv,
  deps: KeyResolutionDeps = {},
): { path: string } {
  const trimmed = value.trim();
  if (trimmed.length === 0 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("The key value must be a single non-empty line without control characters.");
  }
  if (!ENV_NAME.test(name)) {
    throw new Error(`Not a valid env name: ${name}`);
  }
  if (!PROVIDER_KEY_SET.has(name)) {
    throw new Error(
      `The store holds provider keys only (${[...PROVIDER_KEY_SET].join(", ")}). For anything else, use an explicit --dotenv.`,
    );
  }
  const storePath = userKeyStorePath(env, deps);
  const dir = path.dirname(storePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) {
    throw new Error(`Refusing to write through a symlinked store directory: ${dir}`);
  }
  if (existsSync(storePath) && !lstatSync(storePath).isFile()) {
    throw new Error(`Refusing to write the store: ${storePath} is not a regular file.`);
  }
  const entries = readStoreEntries(storePath);
  entries.set(name, trimmed);
  // The written line must read back byte-identically through the store's own parser: a value
  // that parses differently (an embedded '#', a leading quote the env parser would strip)
  // would silently resolve to a different secret on the next run.
  const roundTrip = parseStoreLine(`${name}=${trimmed}`);
  if (roundTrip === null || roundTrip[0] !== name || roundTrip[1] !== trimmed) {
    throw new Error(
      "The value does not round-trip the store format (avoid leading quotes and '#'); pass it via --dotenv instead.",
    );
  }
  writeStore(storePath, entries);
  return { path: storePath };
}

/** Remove one key from the user store. Returns whether it was present. */
export function unsetUserKey(
  name: string,
  env: NodeJS.ProcessEnv,
  deps: KeyResolutionDeps = {},
): boolean {
  const storePath = userKeyStorePath(env, deps);
  if (!isRegularFile(storePath) || dirIsSymlink(storePath)) return false;
  const entries = readStoreEntries(storePath);
  const had = entries.delete(name);
  if (had) writeStore(storePath, entries);
  return had;
}

/** The names (never values) currently in the user store. */
export function listUserKeys(env: NodeJS.ProcessEnv, deps: KeyResolutionDeps = {}): string[] {
  const storePath = userKeyStorePath(env, deps);
  if (!isRegularFile(storePath) || dirIsSymlink(storePath)) return [];
  return [...readStoreEntries(storePath).keys()];
}

function readStoreEntries(storePath: string): Map<string, string> {
  const entries = new Map<string, string>();
  if (!existsSync(storePath)) return entries;
  const text = readFileSync(storePath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseStoreLine(line);
    if (parsed !== null) entries.set(parsed[0], parsed[1]);
  }
  return entries;
}

function writeStore(storePath: string, entries: Map<string, string>): void {
  const body = [...entries.entries()].map(([name, value]) => `${name}=${value}`).join("\n");
  const text = body.length > 0 ? `${body}\n` : "";
  // O_NOFOLLOW: a symlinked keys.env must never carry the write to its target, which would put a
  // secret into an attacker-chosen file.
  const fd = openSync(
    storePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, text, 0, "utf8");
  } finally {
    closeSync(fd);
  }
  // mkdir/open modes are masked by umask; enforce the final bits explicitly.
  chmodSync(storePath, 0o600);
}

/** The store's line grammar, shared by read and the set-time round-trip check. */
function parseStoreLine(line: string): [string, string] | null {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  const separator = trimmed.indexOf("=");
  if (separator <= 0) return null;
  const name = trimmed.slice(0, separator).trim();
  if (!ENV_NAME.test(name)) return null;
  return [name, trimmed.slice(separator + 1).trim()];
}
