// Unit and live browser tests for mobile touch scroll planning, loopback-only proxy subresource
// tunneling vs private-IP blocking, and browser-level CDP Fetch redirect fencing.

import { createServer as createHttpServer, request as httpRequest } from "node:http";
import {
  connect as netConnect,
  createServer as createNetServer,
  type AddressInfo,
  type Socket,
} from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { describe, expect, it } from "vitest";
import { findLocalBrowser } from "../../../src/substrates/local-cdp/browser.js";
import { installBrowserFetchFencing } from "../../../src/substrates/local-cdp/launch.js";
import { planTouchScrollSwipes } from "../../../src/substrates/local-cdp/pacing.js";
import { startLocalCdpTrustProxy } from "../../../src/substrates/local-cdp/proxy.js";
import { validateLocalCdpEntryUrl } from "../../../src/substrates/local-cdp/trust.js";

const localBrowser = await findLocalBrowser();
const describeBrowser = localBrowser ? describe : describe.skip;

function sendConnectTunnel(
  proxyPort: number,
  authority: string,
  payload?: string,
): Promise<{ statusLine: string; echoed: string }> {
  return new Promise((resolve) => {
    const client = netConnect({ host: "127.0.0.1", port: proxyPort });
    let buf = "";
    let headerDone = false;
    let statusLine = "";
    client.once("connect", () => {
      client.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    client.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (!headerDone) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        headerDone = true;
        statusLine = buf.slice(0, buf.indexOf("\r\n"));
        buf = buf.slice(idx + 4);
        if (!statusLine.includes("200") || payload === undefined) {
          client.destroy();
          resolve({ statusLine, echoed: buf });
          return;
        }
        client.write(payload);
      }
      if (payload !== undefined && buf.length >= payload.length) {
        client.destroy();
        resolve({ statusLine, echoed: buf });
      }
    });
    client.on("error", () => resolve({ statusLine: "error", echoed: "" }));
  });
}

describe("planTouchScrollSwipes anchor preservation and cumulative distance", () => {
  it("preserves exact anchors when the scroll fits and delivers full cumulative distance", () => {
    // Sub-18px delta never collapses into an unintended tap.
    expect(
      planTouchScrollSwipes({ x: 180, y: 320, dx: 0, dy: 12, width: 360, height: 640 }),
    ).toEqual([]);

    // Valid anchor near the bottom edge (y=570, dy=-20 on 360x640, maxY=592) stays at y=570.
    const smallUp = planTouchScrollSwipes({
      x: 180,
      y: 570,
      dx: 0,
      dy: -20,
      width: 360,
      height: 640,
    });
    expect(smallUp).toEqual([{ startX: 180, startY: 570, endX: 180, endY: 590 }]);

    // Nested scroller anchor (y=450, dy=300 on 414x896) stays at (160, 450).
    const nested = planTouchScrollSwipes({
      x: 160,
      y: 450,
      dx: 0,
      dy: 300,
      width: 414,
      height: 896,
    });
    expect(nested).toEqual([{ startX: 160, startY: 450, endX: 160, endY: 150 }]);

    // Near-edge scrolls (y=72, dy=500 and y=100, dy=800 on 414x896) shift inward only enough for
    // clean swipes and deliver the full requested distance inside [48, 848].
    for (const [y, dy] of [
      [72, 500],
      [100, 800],
    ] as const) {
      const swipes = planTouchScrollSwipes({ x: 200, y, dx: 0, dy, width: 414, height: 896 });
      const totalDy = swipes.reduce((sum, s) => sum + (s.startY - s.endY), 0);
      expect(totalDy).toBe(dy);
      expect(swipes.every((s) => s.startY >= 48 && s.startY <= 848)).toBe(true);
      expect(swipes.every((s) => s.endY >= 48 && s.endY <= 848)).toBe(true);
      expect(swipes.every((s) => s.startY - s.endY >= 64)).toBe(true);
    }

    // Large center scroll (360x640, y=320, dy=4200) keeps y=320 and delivers all 4200px in bounds.
    const largeCenter = planTouchScrollSwipes({
      x: 180,
      y: 320,
      dx: 0,
      dy: 4200,
      width: 360,
      height: 640,
    });
    expect(largeCenter.every((s) => s.startY === 320)).toBe(true);
    expect(largeCenter.every((s) => s.endY >= 48 && s.endY <= 592)).toBe(true);
    expect(largeCenter.reduce((sum, s) => sum + (s.startY - s.endY), 0)).toBe(4200);

    // Extreme edge plus huge delta (360x640, y=50, dy=4200) delivers all 4200px strictly in bounds.
    const largeEdge = planTouchScrollSwipes({
      x: 180,
      y: 50,
      dx: 0,
      dy: 4200,
      width: 360,
      height: 640,
    });
    expect(largeEdge.every((s) => s.startY >= 48 && s.startY <= 592)).toBe(true);
    expect(largeEdge.every((s) => s.endY >= 48 && s.endY <= 592)).toBe(true);
    expect(largeEdge.reduce((sum, s) => sum + (s.startY - s.endY), 0)).toBe(4200);
  });
});

describe("local CDP loopback-only proxy subresource tunnels vs private-IP denial", () => {
  it("allows public HTTPS/HTTP subresources while blocking navigations, rebinding and private IPs", async () => {
    const echoSockets = new Set<Socket>();
    const echoServer = createNetServer((socket) => {
      echoSockets.add(socket);
      socket.on("close", () => echoSockets.delete(socket));
      socket.on("data", (chunk) => socket.write(chunk));
    });
    await new Promise<void>((resolve) => echoServer.listen(0, "127.0.0.1", () => resolve()));
    const echoPort = (echoServer.address() as AddressInfo).port;

    const subHttpServer = createHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end("window.__cdnLoaded = true;");
    });
    await new Promise<void>((resolve) => subHttpServer.listen(0, "127.0.0.1", () => resolve()));
    const subHttpPort = (subHttpServer.address() as AddressInfo).port;

    const dialed: Array<{ ip: string; port: number }> = [];
    const boundary = validateLocalCdpEntryUrl("http://127.0.0.1:4173/", false);
    const proxy = await startLocalCdpTrustProxy(
      boundary,
      async (host) => {
        if (host === "cdn.example") return ["93.184.216.34"];
        if (host === "rebind.example") return ["127.0.0.1"];
        return ["93.184.216.34"];
      },
      {
        connectSocket: (ip, port) => {
          dialed.push({ ip, port });
          return netConnect({ host: "127.0.0.1", port: port === 443 ? echoPort : subHttpPort });
        },
      },
    );

    try {
      // Public HTTPS/WSS subresource tunnel succeeds in loopback-only mode after DNS validation.
      const cdnTunnel = await sendConnectTunnel(proxy.port, "cdn.example:443", "ping-tls");
      expect(cdnTunnel.statusLine).toContain("200");
      expect(cdnTunnel.echoed).toBe("ping-tls");
      expect(dialed.at(-1)).toEqual({ ip: "93.184.216.34", port: 443 });

      // Public plain-HTTP subresource succeeds while document navigation returns 403.
      const subStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: proxy.port,
            method: "GET",
            path: "http://cdn.example/sdk.js",
            headers: { host: "cdn.example", accept: "*/*", "sec-fetch-mode": "no-cors" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(subStatus).toBe(200);

      const navStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: proxy.port,
            method: "GET",
            path: "http://cdn.example/page",
            headers: { host: "cdn.example", "sec-fetch-mode": "navigate" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(navStatus).toBe(403);

      // DNS rebinding, cloud metadata/link-local and private-network tunnels are refused with 403.
      const dialedBefore = dialed.length;
      for (const blocked of ["rebind.example:443", "169.254.169.254:443", "10.0.0.1:443"]) {
        const denied = await sendConnectTunnel(proxy.port, blocked);
        expect(denied.statusLine).toContain("403");
      }
      expect(dialed.length).toBe(dialedBefore);
    } finally {
      await proxy.close();
      for (const sock of echoSockets) sock.destroy();
      echoServer.close();
      subHttpServer.closeAllConnections();
      await new Promise<void>((resolve) => subHttpServer.close(() => resolve()));
    }
  });
});

describeBrowser("browser-level CDP Fetch fencing for main-frame and popup redirects", () => {
  it("blocks main-frame and popup 302 redirect hops to public HTTPS before any outbound dial", async () => {
    const srv = createHttpServer((req, res) => {
      if (req.url === "/redir-public") {
        res.writeHead(302, { location: "https://public.example/checkout" });
        res.end();
        return;
      }
      if (req.url === "/sub.js") {
        res.writeHead(200, { "content-type": "application/javascript" });
        res.end("window.__subOk = true;");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!doctype html><script src="/sub.js"></script><a id="pop" target="_blank" href="/redir-public">Go</a>',
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/`;
    const profileDir = await mkdtemp(path.join(tmpdir(), "humanish-fetch-fence-"));

    const context = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      executablePath: localBrowser!.executablePath,
      chromiumSandbox: true,
    });
    try {
      const boundary = validateLocalCdpEntryUrl(baseUrl, false);
      const resolvedHosts: string[] = [];
      await installBrowserFetchFencing(context.browser()!, boundary, async (host) => {
        resolvedHosts.push(host);
        return ["93.184.216.34"];
      });

      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      const subOk = await page.evaluate(
        () => (globalThis as unknown as { __subOk?: boolean }).__subOk === true,
      );
      expect(subOk).toBe(true);

      // Main-frame 302 redirect hop to https://public.example/checkout is blocked by CDP Fetch.
      await expect(page.goto(`${baseUrl}redir-public`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/i);
      await new Promise((resolve) => setTimeout(resolve, 60));

      // Popup 302 redirect hop to https://public.example/checkout is also blocked before connect.
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#pop")]);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(popup.url()).not.toContain("https://public.example");
      expect(resolvedHosts).not.toContain("public.example");
    } finally {
      await context.close();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await rm(profileDir, { recursive: true, force: true });
    }
  });
});
