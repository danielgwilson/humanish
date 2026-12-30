// Host Chrome and Chromium discovery for the local CDP browser substrate. Checks an explicit
// environment override first, then common system browser installations across macOS, Linux and
// Windows, and finally Playwright's own cached Chromium binary.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { shellQuote } from "../shell.js";

const execFileAsync = promisify(execFile);

export interface LocalBrowserBinary {
  readonly executablePath: string;
  readonly source: "env" | "system" | "playwright-cache";
  /** Major Chrome or Chromium milestone parsed from `--version`, when available. */
  readonly majorVersion?: number;
  /** Public-safe browser family label for run bundles (never a host filesystem path). */
  readonly familyLabel: "chrome" | "chromium" | "edge" | "brave";
}

interface Candidate {
  readonly executablePath: string;
  readonly source: LocalBrowserBinary["source"];
}

async function resolveFromPath(command: string): Promise<string | null> {
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync("where", [command], {
        timeout: 3_000,
        maxBuffer: 128 * 1024,
      });
      const first = stdout.trim().split(/\r?\n/)[0]?.trim();
      return first ? first : null;
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await execFileAsync("sh", ["-lc", `command -v ${shellQuote(command)}`], {
      timeout: 3_000,
      maxBuffer: 128 * 1024,
    });
    const first = stdout.trim().split(/\r?\n/)[0]?.trim();
    return first ? first : null;
  } catch {
    return null;
  }
}

async function resolveEnvOverride(
  env: Readonly<Record<string, string | undefined>>,
): Promise<Candidate | null> {
  const value = env.HUMANISH_BROWSER_COMMAND?.trim();
  if (!value) return null;
  const resolved = path.isAbsolute(value) ? value : await resolveFromPath(value);
  return resolved ? { executablePath: resolved, source: "env" } : null;
}

async function systemCandidates(
  env: Readonly<Record<string, string | undefined>>,
): Promise<Candidate[]> {
  const found: Candidate[] = [];
  const push = (executablePath: string | null | undefined) => {
    if (executablePath && executablePath.trim() !== "") {
      found.push({ executablePath: executablePath.trim(), source: "system" });
    }
  };

  if (process.platform === "darwin") {
    for (const appPath of [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]) {
      if (existsSync(appPath)) push(appPath);
    }
  } else if (process.platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(
      (dir): dir is string => Boolean(dir),
    );
    for (const root of roots) {
      for (const rel of [
        path.join("Google", "Chrome", "Application", "chrome.exe"),
        path.join("Microsoft", "Edge", "Application", "msedge.exe"),
        path.join("BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      ]) {
        const full = path.join(root, rel);
        if (existsSync(full)) push(full);
      }
    }
  }

  for (const name of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
    push(await resolveFromPath(name));
  }

  return found;
}

function playwrightCachedCandidate(): Candidate | null {
  try {
    const cached = chromium.executablePath();
    if (cached && existsSync(cached)) {
      return { executablePath: cached, source: "playwright-cache" };
    }
  } catch {
    // Playwright has no downloaded Chromium binary yet.
  }
  return null;
}

/** Parse the Chrome or Chromium major milestone from `--version` stdout, if present. */
export function parseChromeMajorVersion(versionOutput: string): number | undefined {
  const match = /\b(\d{2,3})\.\d+\.\d+\.\d+\b/.exec(versionOutput);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 80 && parsed <= 999 ? parsed : undefined;
}

function familyLabelOf(
  executablePath: string,
  versionOutput: string,
): LocalBrowserBinary["familyLabel"] {
  const combined = `${path.basename(executablePath)} ${versionOutput}`.toLowerCase();
  if (combined.includes("edge") || combined.includes("msedge")) return "edge";
  if (combined.includes("brave")) return "brave";
  if (combined.includes("chromium")) return "chromium";
  return "chrome";
}

/** Probe an executable with `--version` and return its parsed version metadata, or null. */
export async function probeLocalBrowser(
  executablePath: string,
  source: LocalBrowserBinary["source"] = "env",
): Promise<LocalBrowserBinary | null> {
  if (!existsSync(executablePath)) return null;
  try {
    const { stdout } = await execFileAsync(executablePath, ["--version"], {
      timeout: 5_000,
      maxBuffer: 256 * 1024,
    });
    const majorVersion = parseChromeMajorVersion(stdout);
    return {
      executablePath,
      source,
      familyLabel: familyLabelOf(executablePath, stdout),
      ...(majorVersion === undefined ? {} : { majorVersion }),
    };
  } catch {
    return null;
  }
}

const WIN_OS_TOKEN = ["Windows", "NT", "10.0;", "Win64;", "x64"].join(" ");
const MAC_OS_TOKEN = ["Macintosh;", "Intel", "Mac", "OS", "X", "10_15_7"].join(" ");
const LINUX_OS_TOKEN = ["X11;", "Linux", "x86_64"].join(" ");
const ENGINE_TOKEN = ["AppleWebKit/537.36", "(KHTML,", "like", "Gecko)"].join(" ");

/**
 * Standard desktop Chrome user-agent string without the HeadlessChrome marker, so target apps'
 * analytics and session-replay SDKs treat the browser like a real desktop session.
 */
export function defaultChromeUserAgent(
  majorVersion?: number,
  platform: NodeJS.Platform = process.platform,
): string {
  const major = majorVersion ?? 136;
  const osToken =
    platform === "darwin" ? MAC_OS_TOKEN : platform === "win32" ? WIN_OS_TOKEN : LINUX_OS_TOKEN;
  return [
    "Mozilla/5.0",
    `(${osToken})`,
    ENGINE_TOKEN,
    `Chrome/${major}.0.0.0`,
    "Safari/537.36",
  ].join(" ");
}

/** Locate a runnable local Chrome or Chromium binary with zero extra downloads when possible. */
export async function findLocalBrowser(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<LocalBrowserBinary | null> {
  const candidates: Candidate[] = [];
  const envCandidate = await resolveEnvOverride(env);
  if (envCandidate) candidates.push(envCandidate);
  candidates.push(...(await systemCandidates(env)));
  const pwCandidate = playwrightCachedCandidate();
  if (pwCandidate) candidates.push(pwCandidate);

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.executablePath)) continue;
    seen.add(candidate.executablePath);
    const probed = await probeLocalBrowser(candidate.executablePath, candidate.source);
    if (probed !== null) {
      return probed;
    }
  }
  return null;
}
