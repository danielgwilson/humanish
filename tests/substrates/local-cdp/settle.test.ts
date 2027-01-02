// Live loopback browser tests for the wait between a local-cdp action and the next screenshot: a
// sheet that slides in is photographed where it stops, and endless motion does not hold up a run.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PNG } from "pngjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEVICE_PRESETS } from "../../../src/study/device-presets.js";
import { participantMobileEmulation } from "../../../src/study/mobile-emulation.js";
import { findLocalBrowser } from "../../../src/substrates/local-cdp/browser.js";
import {
  createLocalCdpExecutor,
  type LocalCdpExecutorHandle,
} from "../../../src/substrates/local-cdp/executor.js";
import { SETTLE_LIMIT_MS } from "../../../src/substrates/local-cdp/settle.js";

const SLIDE_MS = 300;
const ROW_COLORS = ["#e02020", "#20a020", "#2020e0", "#e0a020"] as const;

/**
 * A page whose button opens a bottom sheet of four 72 px rows. `?motion=css` slides it with a CSS
 * transition and `?motion=script` moves it from requestAnimationFrame, as spring libraries do.
 * `?render=120` blocks the page for 120 ms first and opens the sheet two frames later, as UI
 * frameworks do. `?endless=` adds motion that never stops: a `css` spinner, one in a `shadow` root, a
 * `backdrop` that pulses behind the whole page, or a `script` ticker.
 */
const SHEET_HTML = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Garden planner</title>
<style>
  body { margin: 0; font-family: sans-serif; }
  #open { position: absolute; left: 40px; top: 60px; width: 200px; height: 48px; }
  #sheet { position: fixed; left: 0; right: 0; bottom: 0; height: 400px; background: #fff;
    transform: translateY(100%); }
  .css #sheet { transition: transform ${SLIDE_MS}ms ease-out; }
  .css.opened #sheet { transform: none; }
  .row { height: 72px; }
  #spinner { position: absolute; left: 100px; top: 200px; width: 200px; height: 200px;
    background: #ccc; animation: spin 1s linear infinite; }
  #backdrop { position: fixed; inset: 0; background: #eee; animation: pulse 1s infinite; }
  @keyframes pulse { 50% { transform: scale(1.1); } }
  #ticker { position: absolute; left: 0; top: 200px; width: 2000px; height: 200px;
    background: #ccc; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style></head><body>
<button id="open" type="button">Choose a bed</button>
<div id="sheet">${ROW_COLORS.map((color, index) => `<div class="row" data-row="${index}" style="background:${color}"></div>`).join("")}</div>
<script>
  const params = new URLSearchParams(location.search);
  const sheet = document.getElementById("sheet");
  document.documentElement.className = params.get("motion") || "";
  sheet.addEventListener("click", (event) => { window.__row = event.target.dataset.row; });
  const open = () => {
    document.documentElement.classList.add("opened");
    if (params.get("motion") !== "script") return;
    const start = performance.now();
    const step = (now) => {
      const progress = Math.min(1, Math.max(0, now - start) / ${SLIDE_MS});
      sheet.style.transform = "translateY(" + (1 - progress) * 100 + "%)";
      if (progress < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
  const render = Number(params.get("render"));
  document.getElementById("open").addEventListener("click", () => {
    if (!render) return open();
    setTimeout(() => {
      const end = performance.now() + render;
      while (performance.now() < end);
      requestAnimationFrame(() => requestAnimationFrame(open));
    }, 20);
  });
  const endless = params.get("endless");
  if (endless) {
    const moving = document.createElement("div");
    moving.id = { css: "spinner", script: "ticker" }[endless] || endless;
    document.body.append(moving);
    if (endless === "shadow") {
      moving.attachShadow({ mode: "open" }).innerHTML = document.querySelector("style").outerHTML +
        '<div id="spinner"></div>';
    }
    const drift = (now) => {
      moving.style.transform = "translateX(" + -(now % 1000) + "px)";
      requestAnimationFrame(drift);
    };
    if (endless === "script") requestAnimationFrame(drift);
  }
</script></body></html>`;

const localBrowser = await findLocalBrowser();
const describeBrowser = localBrowser || process.env.CI === "true" ? describe : describe.skip;

const OPEN_BUTTON = { x: 140, y: 84 };

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(SHEET_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function withPhone(
  query: string,
  paced: boolean,
  run: (handle: LocalCdpExecutorHandle) => Promise<void>,
): Promise<void> {
  const handle = await createLocalCdpExecutor(`${baseUrl}${query}`, {
    mobileEmulation: participantMobileEmulation({ mobileEmulation: true }, DEVICE_PRESETS.mobile)!,
    paced,
    pointer: "jump",
    initialWaitMs: 50,
  });
  try {
    await run(handle);
  } finally {
    await handle.close();
  }
}

/** The first y at which the screenshot shows the row, or undefined when it is not in view. */
function rowTop(screenshot: Buffer, row: number): number | undefined {
  const png = PNG.sync.read(screenshot);
  const rgb = Number.parseInt(ROW_COLORS[row]!.slice(1), 16);
  const x = Math.round(png.width / 2);
  for (let y = 0; y < png.height; y += 1) {
    const at = (y * png.width + x) * 4;
    const seen = png.data.readUIntBE(at, 3);
    if (seen === rgb) return y;
  }
  return undefined;
}

describeBrowser("local CDP wait for a settled page", () => {
  it.each([
    { motion: "css", input: "paced" },
    { motion: "script", input: "paced" },
    { motion: "css", input: "instant" },
    { motion: "script", input: "instant" },
  ])(
    "shows a sheet moved by $motion where it stops under $input input, so a tap lands on the row in the screenshot",
    async ({ motion, input }) => {
      await withPhone(`?motion=${motion}`, input === "paced", async ({ executor, page }) => {
        await executor.execute({ kind: "click", ...OPEN_BUTTON });
        const seen = rowTop((await executor.observe()).screenshot!, 1);

        await new Promise((resolve) => setTimeout(resolve, SLIDE_MS * 2));
        const settled = rowTop((await executor.observe()).screenshot!, 1);
        expect(settled).toBe(896 - 400 + 72);
        expect(seen).toBe(settled);

        await executor.execute({ kind: "click", x: 200, y: seen! + 4 });
        const tapped = await page.evaluate(() => (globalThis as { __row?: string }).__row);
        expect(tapped).toBe("1");
      });
    },
  );

  it.each(["css", "script"])(
    "does not count a page busy rendering as still, before a sheet moved by %s",
    async (motion) => {
      await withPhone(`?motion=${motion}&render=120`, true, async ({ executor }) => {
        await executor.execute({ kind: "click", ...OPEN_BUTTON });
        expect(rowTop((await executor.observe()).screenshot!, 1)).toBe(896 - 400 + 72);
      });
    },
  );

  it.each(["css", "shadow", "backdrop"])(
    "does not wait for endless CSS motion: %s",
    async (endless) => {
      await withPhone(`?endless=${endless}`, true, async ({ executor }) => {
        const start = performance.now();
        await executor.execute({ kind: "click", x: 300, y: 700 });
        expect(performance.now() - start).toBeLessThan(SETTLE_LIMIT_MS);
      });
    },
  );

  it("shows a sheet where it stops while a spinner keeps turning", async () => {
    await withPhone("?motion=css&endless=css", true, async ({ executor }) => {
      await executor.execute({ kind: "click", ...OPEN_BUTTON });
      expect(rowTop((await executor.observe()).screenshot!, 1)).toBe(896 - 400 + 72);
    });
  });

  it("stops waiting at the limit when a script never stops moving the page", async () => {
    await withPhone("?endless=script", true, async ({ executor }) => {
      const start = performance.now();
      await executor.execute({ kind: "click", x: 300, y: 700 });
      const waited = performance.now() - start;
      expect(waited).toBeGreaterThanOrEqual(SETTLE_LIMIT_MS);
      expect(waited).toBeLessThan(SETTLE_LIMIT_MS * 3);
      expect((await executor.observe()).screenshot).toBeDefined();
    });
  });
});
