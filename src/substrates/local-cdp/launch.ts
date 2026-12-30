// Ephemeral Chromium launch, sandboxed context lifecycle, loopback trust proxy plus
// browser-level CDP Fetch Document fencing, mobile emulation, active-tab tracking, and teardown.

import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright-core";
import {
  CHROMIUM_EVIDENCE_HYGIENE_FLAGS,
  chromiumEvidenceProfilePreferencesJson,
} from "../../evidence/browser-hygiene.js";
import {
  mobileEmulationCommands,
  mobileEmulationLaunchFlags,
  type MobileEmulationRequest,
} from "../../study/mobile-emulation.js";
import type { StudyDesktopBrowser } from "../../study/types.js";
import {
  defaultChromeUserAgent,
  findLocalBrowser,
  probeLocalBrowser,
  sanitizedBrowserEnv,
  type LocalBrowserBinary,
} from "./browser.js";
import { abortableSleep } from "./pacing.js";
import { startLocalCdpTrustProxy, type LocalCdpTrustProxy } from "./proxy.js";
import {
  defaultHostResolver,
  isLocalCdpRequestAllowedAsync,
  validateLocalCdpEntryUrlAsync,
  type HostAddressResolver,
  type LocalCdpTrustBoundary,
} from "./trust.js";

export interface LocalCdpLaunchOptions {
  readonly width: number;
  readonly height: number;
  readonly headless: boolean;
  readonly browser?: StudyDesktopBrowser | undefined;
  readonly executablePath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly allowPublicTargets: boolean;
  readonly allowedOrigins?: readonly string[] | undefined;
  readonly mobileEmulation?: MobileEmulationRequest | undefined;
  readonly timeZone?: string | undefined;
  readonly initialWaitMs: number;
  readonly navigationTimeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  /** Optional host resolver seam for deterministic DNS boundary tests. */
  readonly resolveHost?: HostAddressResolver | undefined;
}

export interface LocalCdpCloseResult {
  readonly status: "released" | "failed";
  readonly userDataDirRemoved: boolean;
}

/** Startup error carrying the teardown result so callers never drop unconfirmed cleanup. */
export class LocalCdpStartupError extends Error {
  readonly cleanup: LocalCdpCloseResult;

  constructor(message: string, cleanup: LocalCdpCloseResult, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "LocalCdpStartupError";
    this.cleanup = cleanup;
  }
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

interface ProfileIdentity {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

const TEARDOWN_BUDGET_MS = 5_000;

/** Race a promise against a deadline and always clear the timer on settlement. */
export async function withClearedTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  if (timeoutMs <= 0) {
    void promise.catch(() => {});
    throw new Error(message);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function resolveLaunchBinary(options: LocalCdpLaunchOptions): Promise<LocalBrowserBinary> {
  const env = options.env ?? process.env;
  if (options.executablePath) {
    const probed = await probeLocalBrowser(options.executablePath, "env", env);
    if (probed) return probed;
    throw new Error(
      `Configured Chrome or Chromium executable could not be run: ${options.executablePath}`,
    );
  }
  const found = await findLocalBrowser(env, options.browser);
  if (found) return found;
  const requested =
    options.browser && options.browser !== "default" ? options.browser : "Chrome or Chromium";
  throw new Error(
    `No local ${requested} binary was found for execution.target: local-cdp. Install ${requested}, run \`npx playwright-core install chromium\`, or set HUMANISH_BROWSER_COMMAND.`,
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

/**
 * Bypass any page-level service worker at the Chromium network layer; context-wide route fencing
 * handles initial document/popup requests and non-network schemes while the loopback proxy fences
 * redirects, tunnels, and page/worker WebSockets natively.
 */
async function hardenPageSession(cdp: CDPSession): Promise<void> {
  await cdp.send("Network.setBypassServiceWorker", { bypass: true }).catch(() => {});
}

/** Remove `userDataDir` only after confirming its filesystem identity still matches creation. */
export async function removeOwnedUserDataDir(
  userDataDir: string,
  expected: ProfileIdentity,
  deadlineMs: number,
): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let current;
    try {
      current = await lstat(userDataDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      return false;
    }
    if (
      current.isSymbolicLink() ||
      !current.isDirectory() ||
      current.dev !== expected.dev ||
      current.ino !== expected.ino
    ) {
      return false;
    }
    try {
      await rm(userDataDir, { recursive: true, force: true });
    } catch {
      // Retry briefly while Chromium releases profile lock files.
    }
    if (!existsSync(userDataDir)) return true;
    if (Date.now() >= deadlineMs) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !existsSync(userDataDir);
}

function buildChromeArgs(options: LocalCdpLaunchOptions): string[] {
  return [
    "--disable-blink-features=AutomationControlled",
    // Prevent non-proxied WebRTC transport from bypassing the loopback trust proxy.
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    `--window-size=${options.width},${options.height}`,
    ...CHROMIUM_EVIDENCE_HYGIENE_FLAGS,
    ...mobileEmulationLaunchFlags(options.mobileEmulation),
    "--disable-dev-shm-usage",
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

interface ActiveTargetTracker {
  readonly context: BrowserContext;
  readonly sessions: Map<Page, CDPSession>;
  currentPage: Page | undefined;
  currentCdp: CDPSession | undefined;
}

function bindPageLifecycle(tracker: ActiveTargetTracker, page: Page, cdp: CDPSession): void {
  tracker.sessions.set(page, cdp);
  tracker.currentPage = page;
  tracker.currentCdp = cdp;
  page.on("close", () => {
    tracker.sessions.delete(page);
    // Preserve the active tab when a background popup closes.
    if (tracker.currentPage !== page) return;
    const fallback = tracker.context.pages().find((candidate) => !candidate.isClosed());
    tracker.currentPage = fallback;
    tracker.currentCdp = fallback ? tracker.sessions.get(fallback) : undefined;
  });
}

/**
 * Install browser-level CDP Fetch fencing for all Document navigations across main frames,
 * iframes, popups, and every HTTP or HTTPS redirect hop before Chromium initiates the next tunnel.
 */
export async function installBrowserFetchFencing(
  browser: Browser,
  boundary: LocalCdpTrustBoundary,
  resolveHost: HostAddressResolver,
): Promise<CDPSession> {
  const browserCdp = await browser.newBrowserCDPSession();
  browserCdp.on("Fetch.requestPaused", (event) => {
    void (async () => {
      const allowed = await isLocalCdpRequestAllowedAsync(
        event.request.url,
        true,
        boundary,
        resolveHost,
      ).catch(() => false);
      if (allowed) {
        await browserCdp
          .send("Fetch.continueRequest", { requestId: event.requestId })
          .catch(() => {});
      } else {
        await browserCdp
          .send("Fetch.failRequest", {
            requestId: event.requestId,
            errorReason: "BlockedByClient",
          })
          .catch(() => {});
      }
    })();
  });
  await browserCdp.send("Fetch.enable", {
    patterns: [{ resourceType: "Document", requestStage: "Request" }],
  });
  return browserCdp;
}

async function wireContextBoundaries(args: {
  readonly context: BrowserContext;
  readonly sessions: Map<Page, CDPSession>;
  readonly boundary: LocalCdpTrustBoundary;
  readonly resolveHost: HostAddressResolver;
  readonly mobileEmulation: MobileEmulationRequest | undefined;
}): Promise<{
  readonly page: Page;
  readonly browserCdp: CDPSession;
  readonly mobileAppliedMethods: readonly string[];
  readonly tracker: ActiveTargetTracker;
}> {
  const { context, sessions, boundary, resolveHost, mobileEmulation } = args;
  const browser = context.browser();
  if (!browser) {
    throw new Error("Local CDP browser context did not expose a parent browser for Fetch fencing.");
  }
  const browserCdp = await installBrowserFetchFencing(browser, boundary, resolveHost);
  // Context-wide route interception complements browser-level Fetch by blocking disallowed
  // subresources and non-network schemes, while the loopback trust proxy enforces resolved-IP
  // and native page/worker WebSocket boundaries below TLS.
  await context.route("**/*", async (route) => {
    const req = route.request();
    const allowed = await isLocalCdpRequestAllowedAsync(
      req.url(),
      req.isNavigationRequest(),
      boundary,
      resolveHost,
    ).catch(() => false);
    if (allowed) {
      await route.continue().catch(() => {});
    } else {
      await route.abort("blockedbyclient").catch(() => {});
    }
  });

  const tracker: ActiveTargetTracker = {
    context,
    sessions,
    currentPage: undefined,
    currentCdp: undefined,
  };
  const page = context.pages()[0] ?? (await context.newPage());
  const cdp = await context.newCDPSession(page);
  await hardenPageSession(cdp);
  const mobileAppliedMethods = await applyEmulationToSession(cdp, mobileEmulation);
  bindPageLifecycle(tracker, page, cdp);

  context.on("page", (newPage) => {
    void (async () => {
      try {
        const newCdp = await context.newCDPSession(newPage);
        await hardenPageSession(newCdp);
        await applyEmulationToSession(newCdp, mobileEmulation);
        bindPageLifecycle(tracker, newPage, newCdp);
      } catch {
        // Ignore teardown races on short-lived popups.
      }
    })();
  });

  return { page, browserCdp, mobileAppliedMethods, tracker };
}

interface TeardownState {
  context: BrowserContext | undefined;
  browserCdp: CDPSession | undefined;
  launchPromise: Promise<BrowserContext> | undefined;
  launchRejected: boolean;
  trustProxy: LocalCdpTrustProxy | undefined;
  closeRequested: boolean;
  readonly sessions: Map<Page, CDPSession>;
  readonly userDataDir: string;
  readonly profileIdentity: ProfileIdentity;
  readonly signal: AbortSignal | undefined;
  readonly onSignalAbort: () => void;
}

async function runBoundedTeardown(state: TeardownState): Promise<LocalCdpCloseResult> {
  state.closeRequested = true;
  state.signal?.removeEventListener("abort", state.onSignalAbort);
  const deadline = Date.now() + TEARDOWN_BUDGET_MS;
  const remaining = () => Math.max(0, deadline - Date.now());

  if (!state.context && state.launchPromise && !state.launchRejected) {
    try {
      state.context = await withClearedTimeout(
        state.launchPromise,
        remaining(),
        "Timed out waiting for Chromium launch to settle during teardown.",
      );
    } catch {
      // Launch rejected or outlived teardown; late settlement handles cleanup below.
    }
  }

  let browserClosed =
    state.launchPromise === undefined || (state.context === undefined && state.launchRejected);

  // Close Chromium with Fetch interception and the trust proxy still active so shutdown cannot
  // issue unfenced requests. Only tear down the proxy and profile after Chromium exits.
  if (state.context) {
    const browser = state.context.browser();
    try {
      await withClearedTimeout(
        state.context.close(),
        remaining(),
        "Local CDP browser close timed out.",
      );
      browserClosed = !(browser?.isConnected() ?? false);
    } catch {
      browserClosed = false;
    }
    if (browser?.isConnected()) {
      await withClearedTimeout(
        browser.close(),
        remaining(),
        "Local CDP fallback browser close timed out.",
      ).catch(() => {});
      browserClosed = !browser.isConnected();
    }
  }

  if (!browserClosed) {
    // Unref the proxy so an unresponsive Chromium cannot pin Node's event loop forever, and
    // clean up the proxy and profile automatically once Chromium disconnects.
    if (state.context) {
      scheduleCleanupOnBrowserDisconnect(state.context.browser(), state);
    } else {
      state.trustProxy?.unref();
    }
    return { status: "failed", userDataDirRemoved: false };
  }

  state.sessions.clear();
  state.browserCdp = undefined;
  if (state.trustProxy) {
    await withClearedTimeout(
      state.trustProxy.close(),
      Math.max(500, remaining()),
      "Local CDP trust proxy close timed out.",
    ).catch(() => {});
    state.trustProxy = undefined;
  }

  const userDataDirRemoved = await removeOwnedUserDataDir(
    state.userDataDir,
    state.profileIdentity,
    deadline,
  );
  return {
    status: userDataDirRemoved ? "released" : "failed",
    userDataDirRemoved,
  };
}

function finishConfirmedBrowserCleanup(state: TeardownState): Promise<void> {
  const proxy = state.trustProxy;
  state.trustProxy = undefined;
  return (async () => {
    await proxy?.close().catch(() => {});
    await removeOwnedUserDataDir(
      state.userDataDir,
      state.profileIdentity,
      Date.now() + 2_000,
    ).catch(() => {});
  })();
}

function scheduleCleanupOnBrowserDisconnect(
  browser: ReturnType<BrowserContext["browser"]>,
  state: TeardownState,
): void {
  if (!browser || !browser.isConnected()) {
    void finishConfirmedBrowserCleanup(state);
    return;
  }
  state.trustProxy?.unref();
  browser.once("disconnected", () => {
    void finishConfirmedBrowserCleanup(state);
  });
  // Re-check in case disconnection happened before listener attachment.
  if (!browser.isConnected()) {
    void finishConfirmedBrowserCleanup(state);
  }
}

function attachLateLaunchCleanup(
  launchPromise: Promise<BrowserContext>,
  state: TeardownState,
): void {
  void launchPromise.then(
    (lateContext) => {
      if (!state.closeRequested) return;
      state.context = lateContext;
      void (async () => {
        const browser = lateContext.browser();
        let closed = false;
        try {
          await lateContext.close();
          closed = !(browser?.isConnected() ?? false);
        } catch {
          closed = !(browser?.isConnected() ?? false);
        }
        if (!closed && browser?.isConnected()) {
          await browser.close().catch(() => {});
          closed = !browser.isConnected();
        }
        if (!closed) {
          scheduleCleanupOnBrowserDisconnect(browser, state);
          return;
        }
        await finishConfirmedBrowserCleanup(state);
      })();
    },
    () => {
      state.launchRejected = true;
      if (!state.closeRequested) return;
      void finishConfirmedBrowserCleanup(state);
    },
  );
}

/**
 * Launch an isolated sandboxed local Chrome or Chromium context with an ephemeral userDataDir,
 * sanitized subprocess environment, non-webdriver flags, matching viewport and screen geometry,
 * connection-layer loopback proxy plus per-hop CDP Fetch fencing, optional mobile emulation,
 * and bounded teardown coordinated with Humanish's AbortSignal.
 */
export async function launchLocalCdpBrowser(
  appUrl: string,
  options: LocalCdpLaunchOptions,
): Promise<LaunchedLocalCdpBrowser> {
  options.signal?.throwIfAborted();
  const resolveHost = options.resolveHost ?? defaultHostResolver;
  const boundary = await validateLocalCdpEntryUrlAsync(
    appUrl,
    options.allowPublicTargets,
    options.allowedOrigins,
    resolveHost,
  );
  const binary = await resolveLaunchBinary(options);
  options.signal?.throwIfAborted();

  const bootStart = performance.now();
  const userDataDir = await mkdtemp(path.join(tmpdir(), "humanish-local-cdp-"));
  const stat = await lstat(userDataDir);
  let closing: Promise<LocalCdpCloseResult> | undefined;
  let releasedResult: LocalCdpCloseResult | undefined;

  const onSignalAbort = () => {
    void close();
  };
  const teardownState: TeardownState = {
    context: undefined,
    browserCdp: undefined,
    launchPromise: undefined,
    launchRejected: false,
    trustProxy: undefined,
    closeRequested: false,
    sessions: new Map<Page, CDPSession>(),
    userDataDir,
    profileIdentity: { dev: stat.dev, ino: stat.ino },
    signal: options.signal,
    onSignalAbort,
  };

  function close(): Promise<LocalCdpCloseResult> {
    if (releasedResult) return Promise.resolve(releasedResult);
    if (closing) return closing;
    const attempt = runBoundedTeardown(teardownState).then((result) => {
      if (result.status === "released" && result.userDataDirRemoved) {
        releasedResult = result;
      } else {
        closing = undefined;
      }
      return result;
    });
    closing = attempt;
    return attempt;
  }

  try {
    await seedCleanProfile(userDataDir, appUrl);
    options.signal?.throwIfAborted();
    teardownState.trustProxy = await startLocalCdpTrustProxy(boundary, resolveHost);
    options.signal?.throwIfAborted();

    const userAgent =
      options.mobileEmulation?.userAgent ?? defaultChromeUserAgent(binary.majorVersion);
    const launchPromise = chromium.launchPersistentContext(userDataDir, {
      headless: options.headless,
      executablePath: binary.executablePath,
      chromiumSandbox: true,
      serviceWorkers: "block",
      // Let Humanish's own interrupt handlers run graceful teardown and remove userDataDir.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      env: sanitizedBrowserEnv(options.env ?? process.env),
      proxy: { server: teardownState.trustProxy.serverUrl, bypass: "<-loopback>" },
      ignoreDefaultArgs: ["--enable-automation"],
      args: buildChromeArgs(options),
      viewport: { width: options.width, height: options.height },
      screen: { width: options.width, height: options.height },
      deviceScaleFactor: options.mobileEmulation?.deviceScaleFactor ?? 1,
      isMobile: options.mobileEmulation !== undefined,
      hasTouch: options.mobileEmulation?.touch === true,
      userAgent,
      timezoneId: options.timeZone ?? "UTC",
    });
    teardownState.launchPromise = launchPromise;
    attachLateLaunchCleanup(launchPromise, teardownState);

    const context = await raceWithAbort(launchPromise, options.signal);
    teardownState.context = context;
    options.signal?.addEventListener("abort", onSignalAbort, { once: true });

    const { page, browserCdp, mobileAppliedMethods, tracker } = await wireContextBoundaries({
      context,
      sessions: teardownState.sessions,
      boundary,
      resolveHost,
      mobileEmulation: options.mobileEmulation,
    });
    teardownState.browserCdp = browserCdp;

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
        if (!tracker.currentPage || !tracker.currentCdp || tracker.currentPage.isClosed()) {
          const fallback = context.pages().find((candidate) => !candidate.isClosed());
          const fallbackCdp = fallback ? teardownState.sessions.get(fallback) : undefined;
          if (!fallback || !fallbackCdp) {
            throw new Error("Local CDP browser has no open page.");
          }
          tracker.currentPage = fallback;
          tracker.currentCdp = fallbackCdp;
        }
        return { page: tracker.currentPage, cdp: tracker.currentCdp };
      },
      close,
    };
  } catch (error) {
    const cleanup = await close();
    const detail = error instanceof Error ? error.message : String(error);
    if (cleanup.status !== "released" || !cleanup.userDataDirRemoved) {
      throw new LocalCdpStartupError(detail, cleanup, error);
    }
    throw error;
  }
}
