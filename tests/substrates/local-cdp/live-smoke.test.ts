// Live loopback browser smoke tests for execution.target: local-cdp. Verifies real Chromium
// launch speed, non-webdriver analytics flags, default UTC timezone, paced DOM keydown/keyup
// events, Fitts pointer glides, paced two-point drags, held touch and mouse streams, long-page
// native stopWhen.textIncludes, scaled mobile screenshots, pre-navigation popup/redirect/worker
// WebSocket/service-worker fencing, real process interrupt teardown, and full runStudy -> verify.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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

const localBrowser = await findLocalBrowser();
const browserRequired = process.env.CI === "true";
const describeBrowser = localBrowser || browserRequired ? describe : describe.skip;

const FIXTURE_HTML = [
  "<!doctype html>",
  '<html><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  "<title>Local CDP Fixture</title>",
  "<style>",
  "body { margin: 0; font-family: sans-serif; padding: 24px; }",
  "#note-input { position: absolute; left: 40px; top: 60px; width: 240px; height: 36px; }",
  "#multi-area { position: absolute; left: 40px; top: 180px; width: 240px; height: 60px; }",
  "#save-btn { position: absolute; left: 220px; top: 260px; width: 120px; height: 40px; }",
  "#status { position: absolute; left: 40px; top: 120px; font-size: 18px; }",
  "</style></head><body>",
  '<input id="note-input" type="text" placeholder="Type note">',
  '<textarea id="multi-area"></textarea>',
  '<button id="save-btn" type="button">Save</button>',
  '<a id="pub-popup" target="_blank" href="https://public.example/" style="position:absolute;left:40px;top:320px">External</a>',
  '<div id="status">Idle</div>',
  '<div style="height:2400px"></div>',
  "<script>",
  "window.__events = { keydowns: [], keyups: [], keyTimestamps: [], mousemoves: [], touchEvents: [] };",
  "const input = document.getElementById('note-input');",
  "const btn = document.getElementById('save-btn');",
  "const status = document.getElementById('status');",
  "input.addEventListener('keydown', (e) => { window.__events.keydowns.push(e.key); window.__events.keyTimestamps.push(performance.now()); });",
  "input.addEventListener('keyup', (e) => { window.__events.keyups.push(e.key); });",
  "document.addEventListener('mousemove', (e) => { window.__events.mousemoves.push({ x: e.clientX, y: e.clientY, buttons: e.buttons }); });",
  "for (const name of ['touchstart', 'touchmove', 'touchend']) { document.addEventListener(name, () => { window.__events.touchEvents.push(name); }); }",
  "btn.addEventListener('click', () => { status.textContent = 'Saved: ' + input.value; });",
  "</script></body></html>",
].join("\n");

const WIDE_MOBILE_HTML = [
  "<!doctype html>",
  '<html><head><meta charset="utf-8"><title>Wide Mobile</title></head>',
  '<body style="margin:0;width:980px">',
  '<div style="height:600px;background:#ffffff"></div>',
  '<div style="display:flex;width:980px;height:2400px;position:relative">',
  '<div style="width:490px;background:#ff0000"></div>',
  '<div style="width:490px;background:#0000ff"></div>',
  '<button id="wide-btn" style="position:absolute;left:700px;top:400px;width:160px;height:120px" onclick="window.__wideHit = true">Wide</button>',
  "</div></body></html>",
].join("\n");

const LONG_PAGE_HTML = [
  "<!doctype html>",
  '<html><head><meta charset="utf-8"><title>Long Page</title></head><body>',
  `<p>${"padding-block ".repeat(150_000)}</p>`,
  "<p>TAIL_MARKER_REACHED</p>",
  "</body></html>",
].join("\n");

let server: Server;
let baseUrl: string;
let blockedServer: Server;
let blockedPort: number;
let blockedHttpHits = 0;
let blockedUpgradeHits = 0;
let swScriptHits = 0;
const upgradedSockets = new Set<import("node:stream").Duplex>();

beforeAll(async () => {
  blockedServer = createServer((_req, res) => {
    blockedHttpHits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("secret");
  });
  blockedServer.on("upgrade", (_req, socket) => {
    blockedUpgradeHits += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => {
    blockedServer.listen(0, "127.0.0.1", () => resolve());
  });
  blockedPort = (blockedServer.address() as AddressInfo).port;

  server = createServer((req, res) => {
    if (req.url === "/redirect-blocked") {
      res.writeHead(302, { location: `http://127.0.0.1:${blockedPort}/secret` });
      res.end();
      return;
    }
    if (req.url === "/sw.js") {
      swScriptHits += 1;
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end("self.addEventListener('install', () => {});");
      return;
    }
    if (req.url === "/wide-mobile") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(WIDE_MOBILE_HTML);
      return;
    }
    if (req.url === "/long-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(LONG_PAGE_HTML);
      return;
    }
    if (req.url?.startsWith("/popup-")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>${req.url.slice(1)}</title><body>${req.url.slice(1)}</body>`);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(FIXTURE_HTML);
  });
  // Minimal RFC 6455 handshake + greeting frame so smoke tests verify allowed native WebSockets.
  server.on("upgrade", (req, socket) => {
    upgradedSockets.add(socket);
    socket.on("close", () => upgradedSockets.delete(socket));
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const msg = Buffer.from("hello-ws", "utf8");
    socket.write(Buffer.concat([Buffer.from([0x81, msg.length]), msg]));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}/`;
});

afterAll(async () => {
  for (const sock of upgradedSockets) sock.destroy();
  upgradedSockets.clear();
  server.closeAllConnections();
  blockedServer.closeAllConnections();
  await Promise.all([
    new Promise<void>((resolve) => server.close(() => resolve())),
    new Promise<void>((resolve) => blockedServer.close(() => resolve())),
  ]);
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
      blockedHttpHits = 0;
      blockedUpgradeHits = 0;
      swScriptHits = 0;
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
        expect(blockedUpgradeHits).toBe(0);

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
        expect(swScriptHits).toBe(0);

        // Direct and redirected popups to disallowed origins must incur zero HTTP hits.
        await handle.page.evaluate((port) => {
          const open = (globalThis as unknown as { open(u: string): void }).open;
          open(`http://127.0.0.1:${port}/popup-secret`);
          open("/redirect-blocked");
        }, blockedPort);
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(blockedHttpHits).toBe(0);

        // Main-frame 302 redirect to disallowed loopback port is rejected at the proxy with zero hits.
        const redirectRes = await handle.page.goto(`${baseUrl}redirect-blocked`).catch(() => null);
        expect(redirectRes === null || redirectRes.status() === 403).toBe(true);
        expect(blockedHttpHits).toBe(0);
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
        // In loopback-only mode, a target=_blank popup to a public HTTPS host must be aborted.
        const [blockedPopup] = await Promise.all([
          handle.page.context().waitForEvent("page"),
          handle.page.click("#pub-popup"),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(blockedPopup.url()).not.toContain("https://public.example");
        await blockedPopup.close().catch(() => {});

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

      // Mobile scroll dispatches real touch swipes and advances scrollY.
      await handle.executor.execute({ kind: "scroll", x: 200, y: 600, dx: 0, dy: 300 });
      const mobileScrollY = await handle.page.evaluate(
        () => (globalThis as unknown as { window: { scrollY: number } }).window.scrollY,
      );
      expect(mobileScrollY).toBeGreaterThan(0);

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
  it("routes CLI run-signals interrupt through shutdown cleanup and removes ephemeral profile", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "humanish-local-cdp-sig-"));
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
    let stderrText = "";
    const phase = beginRunSignalPhase(
      {
        writeErr: (chunk: string) => {
          stderrText += chunk;
        },
      },
      { signalTarget, exit: (code) => resolveExit(code), deadlineMs: 5_000 },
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
      for (const listener of listeners.get("SIGINT") ?? []) listener();
      const exitCode = await exitPromise;
      await runPromise;
      expect(exitCode).toBe(130);
      expect(stderrText).not.toContain("cleanup on interrupt is unconfirmed");
    } finally {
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
