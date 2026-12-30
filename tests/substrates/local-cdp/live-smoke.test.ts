// Live loopback browser smoke tests for execution.target: local-cdp. Verifies real Chromium
// launch speed, non-webdriver analytics flags, default UTC timezone, paced DOM keydown/keyup
// events, Fitts pointer glides, paced two-point drags, held touch and mouse streams, long-page
// native stopWhen.textIncludes, scaled mobile screenshots, pre-navigation popup/redirect/worker
// WebSocket/service-worker fencing, real process interrupt teardown, and full runStudy -> verify.

import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CuaProvider } from "../../../src/actors/computer-use/loop.js";
import { evaluateStopWhen } from "../../../src/actors/stop-conditions.js";
import { beginRunSignalPhase } from "../../../src/cli/commands/run-signals.js";
import { runStudy } from "../../../src/run-study.js";
import { parseStudy } from "../../../src/study/config.js";
import { DEVICE_PRESETS } from "../../../src/study/device-presets.js";
import { participantMobileEmulation } from "../../../src/study/mobile-emulation.js";
import { STUDY_SCHEMA } from "../../../src/study/types.js";
import { findLocalBrowser } from "../../../src/substrates/local-cdp/browser.js";
import { createLocalCdpExecutor } from "../../../src/substrates/local-cdp/executor.js";
import { verifyRun } from "../../../src/verify/verify.js";
import { startSmokeFixtureServers, type SmokeFixtureServers } from "./smoke-fixture.js";

const localBrowser = await findLocalBrowser();
const browserRequired = process.env.CI === "true";
const describeBrowser = localBrowser || browserRequired ? describe : describe.skip;

let fixture: SmokeFixtureServers;
let baseUrl: string;
let blockedPort: number;

beforeAll(async () => {
  fixture = await startSmokeFixtureServers();
  baseUrl = fixture.baseUrl;
  blockedPort = fixture.blockedPort;
});

afterAll(async () => {
  await fixture.close();
});

describeBrowser("local CDP live browser smoke tests", () => {
  it("boots fast in UTC with non-webdriver flags, paced typing, two-point drag and native stopWhen", async () => {
    expect(localBrowser).not.toBeNull();
    const handle = await createLocalCdpExecutor(baseUrl, {
      width: 1440,
      height: 900,
      textStopNeedles: ["TAIL_MARKER_REACHED"],
      initialWaitMs: 50,
    });
    const profileDir = handle.userDataDir;
    try {
      expect(existsSync(profileDir)).toBe(true);
      expect(handle.getTelemetry().bootMs).toBeLessThan(5_000);

      const env = await handle.page.evaluate(() => {
        const g = globalThis as unknown as {
          navigator: { webdriver: boolean; userAgent: string };
          window: {
            innerWidth: number;
            innerHeight: number;
            screen: { width: number; height: number };
          };
        };
        return {
          webdriver: g.navigator.webdriver,
          userAgent: g.navigator.userAgent,
          innerWidth: g.window.innerWidth,
          innerHeight: g.window.innerHeight,
          screenWidth: g.window.screen.width,
          screenHeight: g.window.screen.height,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        };
      });
      expect(env.webdriver).toBe(false);
      expect(env.userAgent).toContain("Chrome/");
      expect(env.userAgent).not.toContain("HeadlessChrome");
      expect(env.innerWidth).toBe(1440);
      expect(env.innerHeight).toBe(900);
      expect(env.screenWidth).toBe(1440);
      expect(env.screenHeight).toBe(900);
      expect(env.timeZone).toBe("UTC");

      await handle.executor.execute({ kind: "click", x: 120, y: 78 });
      await handle.executor.execute({ kind: "type", text: "Hello CDP!" });
      await handle.executor.execute({ kind: "click", x: 260, y: 280 });

      await handle.executor.execute({ kind: "click", x: 120, y: 200 });
      await handle.executor.execute({ kind: "type", text: "one\r\ntwo" });
      const areaValue = await handle.page.evaluate(
        () =>
          (
            globalThis as unknown as {
              document: { getElementById(id: string): { value: string } | null };
            }
          ).document.getElementById("multi-area")?.value,
      );
      expect(areaValue).toBe("one\ntwo");

      // Paced two-point drag emits multiple intermediate moves with primary button held.
      const dragStart = performance.now();
      await handle.executor.execute({
        kind: "drag",
        path: [
          { x: 50, y: 360 },
          { x: 290, y: 360 },
        ],
      });
      expect(performance.now() - dragStart).toBeGreaterThanOrEqual(40);

      const domEvents = await handle.page.evaluate(() => {
        const g = globalThis as unknown as {
          __events: {
            keydowns: string[];
            keyups: string[];
            keyTimestamps: number[];
            mousemoves: Array<{ x: number; y: number; buttons: number }>;
          };
        };
        return g.__events;
      });
      expect(domEvents.keydowns).toContain("Shift");
      expect(domEvents.keydowns.filter((key) => key !== "Shift")).toHaveLength(10);
      expect(domEvents.keyups).toHaveLength(domEvents.keydowns.length);
      expect(
        (domEvents.keyTimestamps.at(-1) ?? 0) - (domEvents.keyTimestamps[0] ?? 0),
      ).toBeGreaterThanOrEqual(150);
      expect(domEvents.mousemoves.filter((mv) => mv.buttons === 1).length).toBeGreaterThanOrEqual(
        3,
      );

      const obs = await handle.executor.observe();
      const png = PNG.sync.read(obs.screenshot!);
      expect(png.width).toBe(1440);
      expect(png.height).toBe(900);
      expect(obs.text).toContain("Saved: Hello CDP!");
      const matched = evaluateStopWhen(
        { any: [{ id: "saved", textIncludes: "Saved: Hello CDP!" }] },
        obs,
      );
      expect(matched?.id).toBe("saved");

      // Verify pages well past 2,000,000 chars still satisfy stopWhen.textIncludes at the bottom.
      await handle.page.goto(`${baseUrl}long-page`, { waitUntil: "domcontentloaded" });
      const longObs = await handle.executor.observe();
      expect(longObs.text?.length).toBeGreaterThan(2_000_000);
      expect(
        evaluateStopWhen({ any: [{ id: "tail", textIncludes: "TAIL_MARKER_REACHED" }] }, longObs)
          ?.id,
      ).toBe("tail");

      await expect(handle.page.goto("https://example.invalid/")).rejects.toThrow(
        /ERR_BLOCKED_BY_CLIENT|blocked/i,
      );
      await expect(handle.page.goto("file:///etc/hosts")).rejects.toThrow(
        /ERR_BLOCKED_BY_CLIENT|blocked|Not allowed/i,
      );
    } finally {
      const closed = await handle.close();
      expect(closed).toEqual({ status: "released", userDataDirRemoved: true });
      expect(existsSync(profileDir)).toBe(false);
    }
  });

  it("honors explicit instant mode, pointer jump opt-in and custom timeZone", async () => {
    const handle = await createLocalCdpExecutor(baseUrl, {
      width: 1280,
      height: 800,
      paced: false,
      pointer: "jump",
      timeZone: "Europe/London",
      initialWaitMs: 30,
    });
    const profileDir = handle.userDataDir;
    try {
      expect(handle.executor.glide).toBeUndefined();
      const tz = await handle.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
      expect(tz).toBe("Europe/London");
      await handle.executor.execute({ kind: "click", x: 120, y: 78 });
      await handle.executor.execute({ kind: "type", text: "Fast" });
      await handle.executor.execute({ kind: "click", x: 260, y: 280 });
      const obs = await handle.executor.observe();
      expect(obs.text).toContain("Saved: Fast");
      expect(handle.getTelemetry().charKeystrokes).toBe(0);
      expect(handle.getTelemetry().glideMoves).toBe(0);
    } finally {
      const closed = await handle.close();
      expect(closed.status).toBe("released");
      expect(existsSync(profileDir)).toBe(false);
    }
  });
});

describeBrowser(
  "local CDP proxy fencing for redirects, popups, worker WebSockets and service workers",
  () => {
    it("blocks disallowed popups, redirects, page and worker WebSockets, and service workers", async () => {
      fixture.resetCounts();
      const handle = await createLocalCdpExecutor(baseUrl, {
        width: 1024,
        height: 768,
        allowPublicTargets: true,
        initialWaitMs: 30,
      });
      const profileDir = handle.userDataDir;
      try {
        // Allowed same-origin native WebSocket connects cleanly through the loopback trust proxy.
        const allowedWs = await handle.page.evaluate(
          async (wsBase) => {
            const WsCtor = (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket;
            return await new Promise<string>((resolve) => {
              const ws = new WsCtor(`${wsBase}ws-echo`);
              ws.onmessage = (event) => {
                ws.close();
                resolve(String(event.data));
              };
              ws.onerror = () => resolve("error");
              setTimeout(() => resolve("timeout"), 2_000);
            });
          },
          baseUrl.replace("http://", "ws://"),
        );
        expect(allowedWs).toBe("hello-ws");

        // Worker-originated WebSocket to disallowed loopback port must fail with zero upgrades.
        const workerWs = await handle.page.evaluate(async (port) => {
          const g = globalThis as unknown as {
            Blob: typeof Blob;
            URL: typeof URL;
            Worker: new (url: string) => {
              onmessage: ((event: { data: unknown }) => void) | null;
              terminate(): void;
            };
          };
          const code = [
            `const ws = new WebSocket("ws://127.0.0.1:${port}/worker-ws");`,
            'ws.onopen = () => postMessage("open");',
            'ws.onerror = () => postMessage("error");',
            'ws.onclose = () => postMessage("close");',
          ].join("\n");
          const blobUrl = g.URL.createObjectURL(new g.Blob([code], { type: "text/javascript" }));
          return await new Promise<string>((resolve) => {
            const worker = new g.Worker(blobUrl);
            worker.onmessage = (event) => {
              worker.terminate();
              g.URL.revokeObjectURL(blobUrl);
              resolve(String(event.data));
            };
            setTimeout(() => {
              worker.terminate();
              g.URL.revokeObjectURL(blobUrl);
              resolve("timeout");
            }, 2_000);
          });
        }, blockedPort);
        expect(workerWs).not.toBe("open");
        expect(fixture.counts.blockedUpgradeHits).toBe(0);

        // Service worker registration is blocked with zero fetches.
        const swCheck = await handle.page.evaluate(async () => {
          const nav = (
            globalThis as unknown as {
              navigator: {
                serviceWorker?: {
                  register(url: string): Promise<unknown>;
                  getRegistrations(): Promise<readonly unknown[]>;
                };
              };
            }
          ).navigator;
          if (!nav.serviceWorker) return { registered: false, count: 0 };
          const reg = await nav.serviceWorker.register("/sw.js").catch(() => undefined);
          const regs = await nav.serviceWorker.getRegistrations();
          return { registered: reg !== undefined, count: regs.length };
        });
        expect(swCheck).toEqual({ registered: false, count: 0 });
        expect(fixture.counts.swScriptHits).toBe(0);

        // Direct and redirected popups to disallowed origins must incur zero HTTP hits.
        await handle.page.evaluate((port) => {
          const open = (globalThis as unknown as { open(u: string): void }).open;
          open(`http://127.0.0.1:${port}/popup-secret`);
          open("/redirect-blocked");
        }, blockedPort);
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(fixture.counts.blockedHttpHits).toBe(0);

        // Main-frame 302 redirect to disallowed loopback port is rejected at the proxy with zero hits.
        const redirectRes = await handle.page.goto(`${baseUrl}redirect-blocked`).catch(() => null);
        expect(redirectRes === null || redirectRes.status() === 403).toBe(true);
        expect(fixture.counts.blockedHttpHits).toBe(0);
      } finally {
        const closed = await handle.close();
        expect(closed).toEqual({ status: "released", userDataDirRemoved: true });
        expect(existsSync(profileDir)).toBe(false);
      }
    });

    it("preserves the active popup when a background popup closes", async () => {
      const handle = await createLocalCdpExecutor(baseUrl, {
        width: 1024,
        height: 768,
        initialWaitMs: 30,
      });
      const profileDir = handle.userDataDir;
      try {
        // In loopback-only mode, target=_blank popups to public HTTPS hosts (direct or via 302
        // redirect) must never reach https://public.example.
        const [blockedPopup] = await Promise.all([
          handle.page.context().waitForEvent("page"),
          handle.page.click("#pub-popup"),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(blockedPopup.url()).not.toContain("https://public.example");
        await blockedPopup.close().catch(() => {});

        const [blockedRedirectPopup] = await Promise.all([
          handle.page.context().waitForEvent("page"),
          handle.page.click("#pub-redirect-popup"),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(blockedRedirectPopup.url()).not.toContain("https://public.example");
        await blockedRedirectPopup.close().catch(() => {});

        // In loopback-only mode, an HTTP 302 redirect to a public HTTPS host must be refused
        // directly at the proxy with HTTP 403 on the redirect URL before any tunnel attempt.
        const pubRedirect = await handle.page.goto(`${baseUrl}redirect-public-https`);
        expect(pubRedirect?.status()).toBe(403);
        expect(pubRedirect?.url()).toBe(`${baseUrl}redirect-public-https`);
        await handle.page.goto(baseUrl, { waitUntil: "domcontentloaded" });

        const [popupA] = await Promise.all([
          handle.page.context().waitForEvent("page"),
          handle.page.evaluate(() => {
            (globalThis as unknown as { open(u: string): void }).open("/popup-a");
          }),
        ]);
        await popupA.waitForLoadState("domcontentloaded");
        const [popupB] = await Promise.all([
          handle.page.context().waitForEvent("page"),
          handle.page.evaluate(() => {
            (globalThis as unknown as { open(u: string): void }).open("/popup-b");
          }),
        ]);
        await popupB.waitForLoadState("domcontentloaded");
        await new Promise((resolve) => setTimeout(resolve, 100));
        await popupA.close();
        await new Promise((resolve) => setTimeout(resolve, 50));
        const obs = await handle.executor.observe();
        expect(obs.title).toBe("popup-b");
      } finally {
        const closed = await handle.close();
        expect(closed).toEqual({ status: "released", userDataDirRemoved: true });
        expect(existsSync(profileDir)).toBe(false);
      }
    });
  },
);

describeBrowser("local CDP mobile emulation, touch stream and scaled viewport capture", () => {
  it("applies mobile emulation with native touch gestures and scaled scrolled viewport capture", async () => {
    const emulation = participantMobileEmulation({ mobileEmulation: true }, DEVICE_PRESETS.mobile);
    expect(emulation).toBeDefined();
    const handle = await createLocalCdpExecutor(baseUrl, {
      mobileEmulation: emulation!,
      pointer: "jump",
      initialWaitMs: 50,
    });
    const profileDir = handle.userDataDir;
    try {
      const geom = await handle.readGeometry();
      expect(geom.viewport).toEqual({ width: 414, height: 896, deviceScaleFactor: 3 });
      expect(geom.fidelity?.maxTouchPoints).toBeGreaterThanOrEqual(1);
      expect(geom.fidelity?.coarsePointer).toBe(true);

      // Held primary contact continues via native touchMove events.
      await handle.executor.execute({ kind: "mouse_down", x: 60, y: 360, button: "left" });
      await handle.executor.execute({ kind: "move", x: 240, y: 360 });
      await handle.executor.execute({ kind: "mouse_up", x: 240, y: 360, button: "left" });
      const touchLog = await handle.page.evaluate(
        () =>
          (globalThis as unknown as { __events: { touchEvents: string[] } }).__events.touchEvents,
      );
      expect(touchLog[0]).toBe("touchstart");
      expect(touchLog).toContain("touchmove");
      expect(touchLog.at(-1)).toBe("touchend");

      // Tap input, type and tap Save on the mobile viewport.
      await handle.executor.execute({ kind: "click", x: 120, y: 78 });
      await handle.executor.execute({ kind: "type", text: "Mobile" });
      await handle.executor.execute({ kind: "click", x: 260, y: 280 });
      const after = await handle.executor.observe();
      expect(after.text).toContain("Saved: Mobile");

      // Mobile scroll anchored on a nested scroller near y=450 scrolls the nested panel itself.
      await handle.executor.execute({ kind: "scroll", x: 160, y: 450, dx: 0, dy: 500 });
      const nestedTop = await handle.page.evaluate(
        () =>
          (
            globalThis as unknown as {
              document: { getElementById(id: string): { scrollTop: number } | null };
            }
          ).document.getElementById("nested-scroll")?.scrollTop ?? 0,
      );
      expect(nestedTop).toBeGreaterThan(0);

      // Mobile scroll from near the top edge (y=72, dy=500) shifts safely inward and delivers
      // substantial real scroll distance without silently truncating.
      await handle.executor.execute({ kind: "scroll", x: 200, y: 72, dx: 0, dy: 500 });
      const mobileScrollY = await handle.page.evaluate(
        () => (globalThis as unknown as { window: { scrollY: number } }).window.scrollY,
      );
      expect(mobileScrollY).toBeGreaterThanOrEqual(400);

      // Wide page without viewport meta tag scrolled vertically must capture both left and right halves.
      await handle.page.goto(`${baseUrl}wide-mobile`, { waitUntil: "domcontentloaded" });
      await handle.page.evaluate(() => {
        (
          globalThis as unknown as { window: { scrollTo(x: number, y: number): void } }
        ).window.scrollTo(0, 900);
      });
      const wideObs = await handle.executor.observe();
      const png = PNG.sync.read(wideObs.screenshot!);
      expect(png.width).toBe(414);
      expect(png.height).toBe(896);
      const rgbAt = (x: number, y: number) => {
        const i = (y * png.width + x) * 4;
        return [png.data[i], png.data[i + 1], png.data[i + 2]];
      };
      expect(rgbAt(50, 100)).toEqual([255, 0, 0]);
      expect(rgbAt(png.width - 50, 100)).toEqual([0, 0, 255]);

      // Tapping screenshot coordinates (330, 68) on the zoomed 980px page must map to CSS (781, 161)
      // relative to scrollY=900 (document y=1061) and hit #wide-btn at CSS left=700..860, top=1000..1120.
      await handle.executor.execute({ kind: "click", x: 330, y: 68 });
      const wideHit = await handle.page.evaluate(
        () => (globalThis as unknown as { __wideHit?: boolean }).__wideHit === true,
      );
      expect(wideHit).toBe(true);
    } finally {
      const closed = await handle.close();
      expect(closed.status).toBe("released");
      expect(existsSync(profileDir)).toBe(false);
    }
  });

  it("maps zoomed mobile coordinates accurately even when deviceScaleFactor is 1", async () => {
    const emulation = participantMobileEmulation(
      { mobileEmulation: true, deviceScaleFactor: 1 },
      DEVICE_PRESETS.mobile,
    );
    expect(emulation?.deviceScaleFactor).toBe(1);
    const handle = await createLocalCdpExecutor(`${baseUrl}wide-mobile`, {
      mobileEmulation: emulation!,
      pointer: "jump",
      initialWaitMs: 40,
    });
    const profileDir = handle.userDataDir;
    try {
      await handle.page.evaluate(() => {
        (
          globalThis as unknown as { window: { scrollTo(x: number, y: number): void } }
        ).window.scrollTo(0, 900);
      });
      const obs = await handle.executor.observe();
      const png = PNG.sync.read(obs.screenshot!);
      expect(png.width).toBe(414);
      expect(png.height).toBe(896);
      await handle.executor.execute({ kind: "click", x: 330, y: 68 });
      const wideHit = await handle.page.evaluate(
        () => (globalThis as unknown as { __wideHit?: boolean }).__wideHit === true,
      );
      expect(wideHit).toBe(true);
    } finally {
      const closed = await handle.close();
      expect(closed.status).toBe("released");
      expect(existsSync(profileDir)).toBe(false);
    }
  });
});

describeBrowser("local CDP CLI signal teardown and full study run", () => {
  it("routes CLI run-signals interrupt through shutdown cleanup and removes ephemeral profile before exit", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "humanish-local-cdp-sig-"));
    const listProfiles = async () =>
      (await readdir(tmpdir())).filter((name) => name.startsWith("humanish-local-cdp-"));
    const beforeProfiles = new Set(await listProfiles());
    let createdProfiles: string[] = [];
    let remainingAtExit: string[] = [];

    const listeners = new Map<string, Set<() => void>>();
    const signalTarget = {
      on(event: string, listener: () => void) {
        const set = listeners.get(event) ?? new Set<() => void>();
        set.add(listener);
        listeners.set(event, set);
      },
      removeListener(event: string, listener: () => void) {
        listeners.get(event)?.delete(listener);
      },
    };
    let resolveExit!: (code: number) => void;
    const exitPromise = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    const stderrChunks: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;

    const phase = beginRunSignalPhase(
      { writeErr: (chunk: string) => stderrChunks.push(chunk) },
      {
        signalTarget,
        exit: (code) => {
          remainingAtExit = createdProfiles.filter((name) => existsSync(path.join(tmpdir(), name)));
          resolveExit(code);
        },
        deadlineMs: 5_000,
      },
    );
    try {
      const parsed = parseStudy({
        schema: STUDY_SCHEMA,
        id: "local-cdp-sigint",
        route: "computer-use",
        mode: "live",
        subject: { source: "app-url", appUrl: baseUrl },
        actor: { type: "computer-use", mission: "Wait for interrupt." },
        execution: { target: "local-cdp", timeoutMs: 30_000 },
        review: { analysis: false },
      });
      if (!parsed.ok) throw new Error(parsed.error.message);

      let notifyTurnStarted!: () => void;
      const turnStarted = new Promise<void>((resolve) => {
        notifyTurnStarted = resolve;
      });
      const hangingProvider: CuaProvider = {
        id: "synthetic-interrupt-provider",
        capabilities: {
          headless: true,
          structuredTrace: true,
          lanes: ["computer-use"],
          producesScreenshots: true,
          byoModel: false,
          preGrantableApprovals: false,
          inProcessTools: false,
          license: "open",
        },
        async nextTurn() {
          notifyTurnStarted();
          return {
            actions: [{ kind: "wait", ms: 20_000 }],
            pendingSafetyChecks: [],
            done: false,
          };
        },
      };

      const runPromise = runStudy(parsed.config, {
        cwd,
        dryRun: false,
        open: false,
        createProvider: async () => hangingProvider,
      }).catch(() => undefined);

      await turnStarted;
      createdProfiles = (await listProfiles()).filter((name) => !beforeProfiles.has(name));
      expect(createdProfiles.length).toBeGreaterThanOrEqual(1);

      for (const listener of listeners.get("SIGINT") ?? []) listener();
      const exitCode = await exitPromise;
      await runPromise;
      expect(exitCode).toBe(130);
      expect(remainingAtExit).toEqual([]);
      expect(stderrChunks.join("")).not.toContain("cleanup on interrupt is unconfirmed");
    } finally {
      process.stderr.write = origStderrWrite;
      phase.end();
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describeBrowser("local CDP full study run and verification", () => {
  it("completes a full runStudy and verifyRun pass on execution.target: local-cdp", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "humanish-local-cdp-e2e-"));
    try {
      const parsed = parseStudy({
        schema: STUDY_SCHEMA,
        id: "local-cdp-smoke",
        route: "computer-use",
        mode: "live",
        subject: { source: "app-url", appUrl: baseUrl },
        actor: {
          type: "computer-use",
          mission: "Type a note and save it.",
          stopWhen: { any: [{ id: "saved", textIncludes: "Saved: Study OK" }] },
        },
        execution: { target: "local-cdp", timeoutMs: 30_000 },
        review: { analysis: false },
      });
      if (!parsed.ok) throw new Error(parsed.error.message);

      let turn = 0;
      const syntheticProvider: CuaProvider = {
        id: "synthetic-local-cdp-provider",
        capabilities: {
          headless: true,
          structuredTrace: true,
          lanes: ["computer-use"],
          producesScreenshots: true,
          byoModel: false,
          preGrantableApprovals: false,
          inProcessTools: false,
          license: "open",
        },
        async nextTurn() {
          turn += 1;
          if (turn === 1) {
            return {
              actions: [
                { kind: "click", x: 120, y: 78 },
                { kind: "type", text: "Study OK" },
                { kind: "click", x: 260, y: 280 },
              ],
              pendingSafetyChecks: [],
              done: false,
            };
          }
          return {
            actions: [],
            pendingSafetyChecks: [],
            done: true,
            message: "Saved the note.",
          };
        },
      };

      const outcome = await runStudy(parsed.config, {
        cwd,
        dryRun: false,
        open: false,
        createProvider: async () => syntheticProvider,
      });
      expect(outcome.route).toBe("computer-use");
      if (outcome.route !== "computer-use") return;
      expect(turn).toBe(1);
      expect(outcome.result.ok).toBe(true);
      expect(outcome.result.session?.completionReason).toBe("goal_satisfied");
      expect(outcome.result.session?.reason).toContain("stopWhen matched saved (textIncludes)");
      expect(outcome.result.lanes?.[0]?.status).toBe("passed");

      const verified = await verifyRun(cwd, outcome.result.runId);
      expect(verified.ok).toBe(true);
      expect(verified.shareSafety.status).not.toBe("blocked");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
