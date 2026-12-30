// Live loopback browser smoke tests for execution.target: local-cdp. Verifies real Chromium
// launch speed, non-webdriver analytics flags, paced DOM keydown/keyup events, Fitts pointer
// glides, native DOM stopWhen.textIncludes probes, mobile emulation read-back, browser-trust
// URL fencing, AbortSignal teardown, ephemeral userDataDir removal, and full runStudy -> verify.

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
  "#save-btn { position: absolute; left: 220px; top: 260px; width: 120px; height: 40px; }",
  "#status { position: absolute; left: 40px; top: 140px; font-size: 18px; }",
  "</style></head><body>",
  '<input id="note-input" type="text" placeholder="Type note">',
  '<button id="save-btn" type="button">Save</button>',
  '<div id="status">Idle</div>',
  "<script>",
  "window.__events = { keydowns: [], keyups: [], keyTimestamps: [], mousemoves: [] };",
  "const input = document.getElementById('note-input');",
  "const btn = document.getElementById('save-btn');",
  "const status = document.getElementById('status');",
  "input.addEventListener('keydown', (e) => { window.__events.keydowns.push(e.key); window.__events.keyTimestamps.push(performance.now()); });",
  "input.addEventListener('keyup', (e) => { window.__events.keyups.push(e.key); });",
  "document.addEventListener('mousemove', (e) => { window.__events.mousemoves.push({ x: e.clientX, y: e.clientY }); });",
  "btn.addEventListener('click', () => { status.textContent = 'Saved: ' + input.value; });",
  "</script></body></html>",
].join("\n");

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(FIXTURE_HTML);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

describeBrowser("local CDP live browser smoke tests", () => {
  it("boots fast with non-webdriver flags, paced typing, Fitts glide, native stopWhen and clean teardown", async () => {
    expect(localBrowser).not.toBeNull();
    const handle = await createLocalCdpExecutor(baseUrl, {
      width: 1440,
      height: 900,
      timeZone: "Europe/London",
      initialWaitMs: 50,
    });
    const profileDir = handle.userDataDir;
    try {
      expect(existsSync(profileDir)).toBe(true);
      expect(handle.getTelemetry().bootMs).toBeLessThan(5_000);

      // Gate-1 analytics and realism checks inside live DOM.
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
      expect(env.timeZone).toBe("Europe/London");

      // Focus input via click, type with default pacing, then glide to Save button and click.
      await handle.executor.execute({ kind: "click", x: 120, y: 78 });
      await handle.executor.execute({ kind: "type", text: "Hello CDP!" });
      await handle.executor.execute({ kind: "click", x: 260, y: 280 });

      const domEvents = await handle.page.evaluate(() => {
        const g = globalThis as unknown as {
          __events: {
            keydowns: string[];
            keyups: string[];
            keyTimestamps: number[];
            mousemoves: Array<{ x: number; y: number }>;
          };
        };
        return g.__events;
      });
      expect(domEvents.keydowns).toHaveLength(10);
      expect(domEvents.keyups).toHaveLength(10);
      const typingSpanMs =
        (domEvents.keyTimestamps.at(-1) ?? 0) - (domEvents.keyTimestamps[0] ?? 0);
      expect(typingSpanMs).toBeGreaterThanOrEqual(150);
      expect(domEvents.mousemoves.length).toBeGreaterThanOrEqual(4);

      const telemetry = handle.getTelemetry();
      expect(telemetry.paced).toBe(true);
      expect(telemetry.pointer).toBe("glide");
      expect(telemetry.charKeystrokes).toBe(10);
      expect(telemetry.glideMoves).toBeGreaterThanOrEqual(4);

      // Native DOM probe feeds stopWhen.textIncludes deterministically.
      const obs = await handle.executor.observe();
      expect(obs.screenshot).toBeDefined();
      const png = PNG.sync.read(obs.screenshot!);
      expect(png.width).toBeGreaterThan(0);
      expect(png.height).toBeGreaterThan(0);
      expect(obs.title).toBe("Local CDP Fixture");
      expect(obs.text).toContain("Saved: Hello CDP!");
      const matched = evaluateStopWhen(
        { any: [{ id: "saved", textIncludes: "Saved: Hello CDP!" }] },
        obs,
      );
      expect(matched?.id).toBe("saved");
      expect(matched?.kinds).toEqual(["textIncludes"]);

      // Browser-trust boundary blocks non-loopback and file navigations.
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

  it("honors explicit instant mode and pointer jump opt-in", async () => {
    const handle = await createLocalCdpExecutor(baseUrl, {
      width: 1280,
      height: 800,
      paced: false,
      pointer: "jump",
      initialWaitMs: 30,
    });
    const profileDir = handle.userDataDir;
    try {
      expect(handle.executor.glide).toBeUndefined();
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

describeBrowser("local CDP mobile emulation, abort cleanup and full study run", () => {
  it("applies mobile viewport emulation with real CDP read-back", async () => {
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
      expect(geom.fidelity?.innerWidth).toBe(414);
      expect(geom.fidelity?.innerHeight).toBe(896);
      expect(geom.fidelity?.devicePixelRatio).toBe(3);
      expect(geom.fidelity?.maxTouchPoints).toBeGreaterThanOrEqual(1);
      expect(geom.fidelity?.coarsePointer).toBe(true);
      expect(geom.fidelity?.userAgent).toContain("iPhone");
      const webdriver = await handle.page.evaluate(
        () => (globalThis as unknown as { navigator: { webdriver: boolean } }).navigator.webdriver,
      );
      expect(webdriver).toBe(false);
    } finally {
      const closed = await handle.close();
      expect(closed.status).toBe("released");
      expect(existsSync(profileDir)).toBe(false);
    }
  });

  it("cancels waits and cleans up profile directory on AbortSignal", async () => {
    const controller = new AbortController();
    const handle = await createLocalCdpExecutor(baseUrl, {
      width: 1280,
      height: 720,
      signal: controller.signal,
      initialWaitMs: 30,
    });
    const profileDir = handle.userDataDir;
    const started = performance.now();
    const waitPromise = handle.executor.execute({ kind: "wait", ms: 10_000 });
    setTimeout(() => controller.abort(new Error("stop now")), 60);
    await expect(waitPromise).rejects.toThrow("stop now");
    expect(performance.now() - started).toBeLessThan(2_000);
    const closed = await handle.close();
    expect(closed).toEqual({ status: "released", userDataDirRemoved: true });
    expect(existsSync(profileDir)).toBe(false);
  });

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
