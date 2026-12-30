// Host Chrome and Chromium discovery for the local CDP browser substrate. Checks an explicit
// environment override first, then common system browser installations across macOS, Linux and
// Windows, and finally Playwright's own cached Chromium binary.

import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import type { StudyDesktopBrowser } from "../../study/types.js";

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

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  if (!existsSync(candidate)) return false;
  if (platform === "win32") return true;
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a command name directly against the supplied environment's `PATH`. */
export function resolveCommandInEnvPath(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (pathValue.trim() === "") return null;
  const delimiter = platform === "win32" ? ";" : ":";
  const extensions =
    platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((ext) => ext.trim())
          .filter((ext) => ext.length > 0)
      : [""];
  const hasExt = platform === "win32" && path.extname(command) !== "";

  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (dir === "") continue;
    if (hasExt || platform !== "win32") {
      const full = path.join(dir, command);
      if (isExecutableFile(full, platform)) return full;
      continue;
    }
    for (const ext of extensions) {
      const full = path.join(dir, `${command}${ext}`);
      if (isExecutableFile(full, platform)) return full;
    }
  }
  return null;
}

function resolveEnvOverride(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Candidate | null {
  const value = env.HUMANISH_BROWSER_COMMAND?.trim();
  if (!value) return null;
  const resolved = path.isAbsolute(value) ? value : resolveCommandInEnvPath(value, env, platform);
  return resolved ? { executablePath: resolved, source: "env" } : null;
}

function systemCandidates(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Candidate[] {
  const found: Candidate[] = [];
  const push = (executablePath: string | null | undefined) => {
    if (executablePath && executablePath.trim() !== "") {
      found.push({ executablePath: executablePath.trim(), source: "system" });
    }
  };

  if (platform === "darwin") {
    for (const appPath of [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]) {
      if (existsSync(appPath)) push(appPath);
    }
  } else if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(
      (dir): dir is string => Boolean(dir),
    );
    for (const root of roots) {
      for (const rel of [
        path.join("Google", "Chrome", "Application", "chrome.exe"),
        path.join("Chromium", "Application", "chrome.exe"),
        path.join("Microsoft", "Edge", "Application", "msedge.exe"),
        path.join("BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      ]) {
        const full = path.join(root, rel);
        if (existsSync(full)) push(full);
      }
    }
  }

  for (const name of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
    push(resolveCommandInEnvPath(name, env, platform));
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

/** Parse the Chrome or Chromium major milestone from version output, if present. */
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
  // Inspect only the executable basename and version banner so unrelated parent directories
  // (such as a folder containing "edge") do not misclassify Chrome or Chromium.
  const combined = `${path.basename(executablePath)} ${versionOutput}`.toLowerCase();
  if (/\b(msedge|microsoft[- ]edge|edge)\b/.test(combined)) return "edge";
  if (/\bbrave\b/.test(combined)) return "brave";
  if (/\bchromium\b/.test(combined)) return "chromium";
  return "chrome";
}

function matchesRequestedBrowser(
  binary: LocalBrowserBinary,
  requested: StudyDesktopBrowser | undefined,
): boolean {
  if (requested === undefined || requested === "default") return true;
  if (requested === "chrome") return binary.familyLabel === "chrome";
  if (requested === "chromium") return binary.familyLabel === "chromium";
  return false;
}

const ALLOWED_BROWSER_ENV_KEYS = new Set([
  "PATH",
  "Path",
  "PATHEXT",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "DBUS_SESSION_BUS_ADDRESS",
  "LANG",
  "LANGUAGE",
  "TZ",
  "FONTCONFIG_PATH",
  "FONTCONFIG_FILE",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "PLAYWRIGHT_BROWSERS_PATH",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "LOCALAPPDATA",
  "APPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "USERPROFILE",
]);

/**
 * Strip model keys, tokens and unrelated host credentials before spawning any browser probe or
 * Chromium subprocess, keeping only minimal OS, display, locale and path variables.
 */
export function sanitizedBrowserEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (ALLOWED_BROWSER_ENV_KEYS.has(key) || key.startsWith("LC_") || key.startsWith("XDG_")) {
      clean[key] = value;
    }
  }
  return clean;
}

async function readWindowsProductVersion(
  executablePath: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  // Windows Chrome can spawn a normal desktop window for `--version`; read file version metadata instead.
  try {
    const script =
      "$p = $env:HUMANISH_PROBE_EXE; (Get-Item -LiteralPath $p).VersionInfo.ProductVersion";
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        env: { ...sanitizedBrowserEnv(env), HUMANISH_PROBE_EXE: executablePath },
        timeout: 4_000,
        maxBuffer: 64 * 1024,
      },
    );
    return stdout.trim();
  } catch {
    return "";
  }
}

/** Probe a browser executable without launching a GUI session and parse version metadata. */
export async function probeLocalBrowser(
  executablePath: string,
  source: LocalBrowserBinary["source"] = "env",
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<LocalBrowserBinary | null> {
  if (!isExecutableFile(executablePath, platform)) return null;
  if (platform === "win32") {
    const version = await readWindowsProductVersion(executablePath, env);
    const majorVersion = parseChromeMajorVersion(version);
    return {
      executablePath,
      source,
      familyLabel: familyLabelOf(executablePath, version),
      ...(majorVersion === undefined ? {} : { majorVersion }),
    };
  }
  try {
    const { stdout } = await execFileAsync(executablePath, ["--version"], {
      env: sanitizedBrowserEnv(env),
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

/**
 * Locate a runnable local Chrome or Chromium binary matching `requestedBrowser` (`default`
 * accepts any Chromium-family binary; `chrome` or `chromium` enforces that family).
 */
export async function findLocalBrowser(
  env: Readonly<Record<string, string | undefined>> = process.env,
  requestedBrowser?: StudyDesktopBrowser,
  platform: NodeJS.Platform = process.platform,
): Promise<LocalBrowserBinary | null> {
  if (requestedBrowser === "firefox") return null;
  // When HUMANISH_BROWSER_COMMAND is explicitly configured, honor only that override rather
  // than silently falling back to a different browser binary on the host.
  const explicitOverride = env.HUMANISH_BROWSER_COMMAND?.trim();
  if (explicitOverride) {
    const envCandidate = resolveEnvOverride(env, platform);
    if (!envCandidate) return null;
    const probed = await probeLocalBrowser(
      envCandidate.executablePath,
      envCandidate.source,
      env,
      platform,
    );
    return probed !== null && matchesRequestedBrowser(probed, requestedBrowser) ? probed : null;
  }

  const candidates: Candidate[] = [...systemCandidates(env, platform)];
  const pwCandidate = playwrightCachedCandidate();
  if (pwCandidate) candidates.push(pwCandidate);

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.executablePath)) continue;
    seen.add(candidate.executablePath);
    const probed = await probeLocalBrowser(
      candidate.executablePath,
      candidate.source,
      env,
      platform,
    );
    if (probed !== null && matchesRequestedBrowser(probed, requestedBrowser)) {
      return probed;
    }
  }
  return null;
}
