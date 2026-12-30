// Ephemeral Chromium launch, browser-trust URL boundary, mobile emulation, active-tab tracking
// and leak-proof process plus userDataDir teardown for the local CDP substrate.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import {
  CHROMIUM_EVIDENCE_HYGIENE_FLAGS,
  chromiumEvidenceProfilePreferencesJson,
} from "../../evidence/browser-hygiene.js";
import {
  mobileEmulationCommands,
  mobileEmulationLaunchFlags,
  type MobileEmulationRequest,
} from "../../study/mobile-emulation.js";
import { isHttpUrl, isLoopbackUrl } from "../../study/parse/subject.js";
import {
  defaultChromeUserAgent,
  findLocalBrowser,
  probeLocalBrowser,
  type LocalBrowserBinary,
} from "./browser.js";
import { abortableSleep } from "./pacing.js";

export interface LocalCdpTrustBoundary {
  readonly allowPublicTargets: boolean;
  readonly appOrigin: string;
  readonly appIsLoopback: boolean;
  readonly allowedOrigins: ReadonlySet<string>;
}

export interface LocalCdpLaunchOptions {
  readonly width: number;
  readonly height: number;
  readonly headless: boolean;
  readonly executablePath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly allowPublicTargets: boolean;
  readonly allowedOrigins?: readonly string[] | undefined;
  readonly mobileEmulation?: MobileEmulationRequest | undefined;
  readonly timeZone?: string | undefined;
  readonly initialWaitMs: number;
  readonly navigationTimeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

export interface LocalCdpCloseResult {
  readonly status: "released" | "failed";
  readonly userDataDirRemoved: boolean;
}

export interface LaunchedLocalCdpBrowser {
  readonly context: BrowserContext;
  readonly binary: LocalBrowserBinary;
  readonly userDataDir: string;
  readonly bootMs: number;
  readonly mobileAppliedMethods: readonly string[];
  activeTarget(): { page: Page; cdp: CDPSession };
  close(): Promise<LocalCdpCloseResult>;
}

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

/** True when `hostname` is a link-local address (including cloud metadata 169.254.169.254). */
function isLinkLocalHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (host.startsWith("fe80:") || host.startsWith("::ffff:169.254.")) return true;
  if (host === "metadata.google.internal") return true;
  const parts = host.split(".").map(Number);
  return (
    parts.length === 4 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) &&
    parts[0] === 169 &&
    parts[1] === 254
  );
}

/** True when `hostname` is a loopback, link-local, or private network address on the host. */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "::1" ||
    host === "::" ||
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    isLinkLocalHost(host)
  ) {
    return true;
  }
  const v4 = host.startsWith("::ffff:") ? host.slice("::ffff:".length) : host;
  const parts = v4.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return false;
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

/** Validate the entry URL before creating a profile directory or launching Chromium. */
export function validateLocalCdpEntryUrl(
  appUrl: string,
  allowPublicTargets: boolean,
  extraAllowedOrigins: readonly string[] = [],
): LocalCdpTrustBoundary {
  if (!isHttpUrl(appUrl)) {
    throw new Error("Local CDP target URL must be a valid http(s) URL without credentials.");
  }
  const parsed = new URL(appUrl);
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Local CDP target URL must not contain embedded credentials.");
  }
  const appIsLoopback = isLoopbackUrl(appUrl);
  if (!allowPublicTargets && !appIsLoopback) {
    throw new Error(
      "Local CDP targets must be loopback (localhost, 127.0.0.1 or ::1) unless policies.allowPublicTargets is enabled.",
    );
  }
  if (!appIsLoopback && isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(
      "Local CDP public targets may not point at private network or link-local addresses.",
    );
  }
  const allowedOrigins = new Set<string>([parsed.origin]);
  for (const candidate of extraAllowedOrigins) {
    if (!isHttpUrl(candidate)) continue;
    const originUrl = new URL(candidate);
    if (originUrl.username === "" && originUrl.password === "") {
      allowedOrigins.add(originUrl.origin);
    }
  }
  return {
    allowPublicTargets,
    appOrigin: parsed.origin,
    appIsLoopback,
    allowedOrigins,
  };
}

/**
 * Browser-trust request policy for local CDP runs:
 * - Blocks non-HTTP(S) schemes such as file://, chrome://, devtools:// and ftp://.
 * - Blocks embedded credentials and cloud metadata / link-local hosts.
 * - In loopback-only mode, restricts document navigations to loopback and declared allowed origins.
 * - Against a public target, blocks requests from reaching the developer's host loopback or
 *   private network unless explicitly listed in allowedOrigins (such as a local captured inbox).
 */
export function isLocalCdpRequestAllowed(
  reqUrl: string,
  isNavigation: boolean,
  boundary: LocalCdpTrustBoundary,
): boolean {
  if (reqUrl === "about:blank") return true;
  if (!isNavigation && (reqUrl.startsWith("data:") || reqUrl.startsWith("blob:"))) {
    return true;
  }
  let parsed: URL;
  try {
    parsed = new URL(reqUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (boundary.allowedOrigins.has(parsed.origin)) return true;
  if (isLinkLocalHost(parsed.hostname)) return false;

  if (!boundary.allowPublicTargets) {
    if (isNavigation) return isLoopbackUrl(reqUrl);
    return isLoopbackUrl(reqUrl) || !isPrivateOrLoopbackHost(parsed.hostname);
  }
  if (!boundary.appIsLoopback && isPrivateOrLoopbackHost(parsed.hostname)) {
    return false;
  }
  return true;
}

async function resolveLaunchBinary(options: LocalCdpLaunchOptions): Promise<LocalBrowserBinary> {
  if (options.executablePath) {
    const probed = await probeLocalBrowser(options.executablePath, "env");
    if (probed) return probed;
    throw new Error(
      `Configured Chrome or Chromium executable could not be run: ${options.executablePath}`,
    );
  }
  const found = await findLocalBrowser(options.env);
  if (found) return found;
  throw new Error(
    "No local Chrome or Chromium binary was found for execution.target: local-cdp. Install Chrome or Chromium, run `npx playwright-core install chromium`, or set HUMANISH_BROWSER_COMMAND.",
  );
}

async function seedCleanProfile(userDataDir: string, appUrl: string): Promise<void> {
  const defaultDir = path.join(userDataDir, "Default");
  await mkdir(defaultDir, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(defaultDir, "Preferences"),
    chromiumEvidenceProfilePreferencesJson(appUrl),
    { encoding: "utf8", mode: 0o600 },
  );
}

async function applyEmulationToSession(
  cdp: CDPSession,
  mobileEmulation: MobileEmulationRequest | undefined,
): Promise<string[]> {
  if (!mobileEmulation) return [];
  const applied: string[] = [];
  for (const command of mobileEmulationCommands(mobileEmulation)) {
    await cdp.send(
      command.method as Parameters<CDPSession["send"]>[0],
      command.params as Parameters<CDPSession["send"]>[1],
    );
    applied.push(command.method);
  }
  return applied;
}

async function removeUserDataDir(userDataDir: string): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rm(userDataDir, { recursive: true, force: true });
    } catch {
      // Retry briefly while Chromium releases profile lock files.
    }
    if (!existsSync(userDataDir)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !existsSync(userDataDir);
}

function buildChromeArgs(options: LocalCdpLaunchOptions): string[] {
  return [
    "--disable-blink-features=AutomationControlled",
    `--window-size=${options.width},${options.height}`,
    ...CHROMIUM_EVIDENCE_HYGIENE_FLAGS,
    ...mobileEmulationLaunchFlags(options.mobileEmulation),
    "--disable-dev-shm-usage",
    ...(process.platform === "linux" ? ["--no-sandbox", "--disable-gpu-sandbox"] : []),
  ];
}

async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted.", "AbortError");
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function trackContextPages(
  context: BrowserContext,
  sessions: Map<Page, CDPSession>,
  mobileEmulation: MobileEmulationRequest | undefined,
  onActive: (page: Page, cdp: CDPSession) => void,
): void {
  context.on("page", (newPage) => {
    void (async () => {
      try {
        const newCdp = await context.newCDPSession(newPage);
        sessions.set(newPage, newCdp);
        await applyEmulationToSession(newCdp, mobileEmulation);
        onActive(newPage, newCdp);
        newPage.on("close", () => {
          sessions.delete(newPage);
          const fallback = context.pages().find((candidate) => !candidate.isClosed());
          const fallbackCdp = fallback ? sessions.get(fallback) : undefined;
          if (fallback && fallbackCdp) onActive(fallback, fallbackCdp);
        });
      } catch {
        // Ignore teardown races on short-lived popups.
      }
    })();
  });
}

/**
 * Launch an isolated local Chrome or Chromium context with an ephemeral userDataDir,
 * non-webdriver flags, matching viewport and screen geometry, optional mobile emulation,
 * and idempotent cleanup wired to AbortSignal.
 */
export async function launchLocalCdpBrowser(
  appUrl: string,
  options: LocalCdpLaunchOptions,
): Promise<LaunchedLocalCdpBrowser> {
  options.signal?.throwIfAborted();
  const boundary = validateLocalCdpEntryUrl(
    appUrl,
    options.allowPublicTargets,
    options.allowedOrigins,
  );
  const binary = await resolveLaunchBinary(options);
  options.signal?.throwIfAborted();

  const bootStart = performance.now();
  const userDataDir = await mkdtemp(path.join(tmpdir(), "humanish-local-cdp-"));
  let context: BrowserContext | undefined;
  const sessions = new Map<Page, CDPSession>();
  let currentPage: Page | undefined;
  let currentCdp: CDPSession | undefined;
  let closing: Promise<LocalCdpCloseResult> | undefined;

  const onSignalAbort = () => {
    void close();
  };

  async function close(): Promise<LocalCdpCloseResult> {
    if (closing) return closing;
    closing = (async () => {
      options.signal?.removeEventListener("abort", onSignalAbort);
      const detachAll = [...sessions.values()].map((session) => session.detach().catch(() => {}));
      await Promise.allSettled(detachAll);
      sessions.clear();
      let browserClosed = true;
      if (context) {
        const browser = context.browser();
        try {
          await Promise.race([
            context.close(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("Local CDP browser close timed out.")), 5_000),
            ),
          ]);
        } catch {
          browserClosed = false;
          await browser?.close().catch(() => {});
        }
        if (browser?.isConnected()) {
          await browser.close().catch(() => {});
          browserClosed = !browser.isConnected();
        }
      }
      const userDataDirRemoved = await removeUserDataDir(userDataDir);
      return {
        status: browserClosed && userDataDirRemoved ? "released" : "failed",
        userDataDirRemoved,
      };
    })();
    return closing;
  }

  try {
    await seedCleanProfile(userDataDir, appUrl);
    options.signal?.throwIfAborted();

    const userAgent =
      options.mobileEmulation?.userAgent ?? defaultChromeUserAgent(binary.majorVersion);
    context = await raceWithAbort(
      chromium.launchPersistentContext(userDataDir, {
        headless: options.headless,
        executablePath: binary.executablePath,
        ignoreDefaultArgs: ["--enable-automation"],
        args: buildChromeArgs(options),
        viewport: { width: options.width, height: options.height },
        screen: { width: options.width, height: options.height },
        deviceScaleFactor: options.mobileEmulation?.deviceScaleFactor ?? 1,
        isMobile: options.mobileEmulation !== undefined,
        hasTouch: options.mobileEmulation?.touch === true,
        userAgent,
        ...(options.timeZone === undefined ? {} : { timezoneId: options.timeZone }),
      }),
      options.signal,
    );
    options.signal?.addEventListener("abort", onSignalAbort, { once: true });

    await context.route("**/*", async (route) => {
      const request = route.request();
      if (isLocalCdpRequestAllowed(request.url(), request.isNavigationRequest(), boundary)) {
        await route.continue();
      } else {
        await route.abort("blockedbyclient");
      }
    });

    const page = context.pages()[0] ?? (await context.newPage());
    const cdp = await context.newCDPSession(page);
    sessions.set(page, cdp);
    currentPage = page;
    currentCdp = cdp;

    const mobileAppliedMethods = await applyEmulationToSession(cdp, options.mobileEmulation);
    trackContextPages(context, sessions, options.mobileEmulation, (nextPage, nextCdp) => {
      currentPage = nextPage;
      currentCdp = nextCdp;
    });

    await raceWithAbort(
      page.goto(appUrl, {
        waitUntil: "domcontentloaded",
        timeout: options.navigationTimeoutMs,
      }),
      options.signal,
    );
    if (options.initialWaitMs > 0) {
      await abortableSleep(options.initialWaitMs, options.signal);
    }

    const bootMs = Math.round(performance.now() - bootStart);
    return {
      context,
      binary,
      userDataDir,
      bootMs,
      mobileAppliedMethods,
      activeTarget() {
        if (!currentPage || !currentCdp || currentPage.isClosed()) {
          const fallback = context?.pages().find((candidate) => !candidate.isClosed());
          const fallbackCdp = fallback ? sessions.get(fallback) : undefined;
          if (!fallback || !fallbackCdp) {
            throw new Error("Local CDP browser has no open page.");
          }
          currentPage = fallback;
          currentCdp = fallbackCdp;
        }
        return { page: currentPage, cdp: currentCdp };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
