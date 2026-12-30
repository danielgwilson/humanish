// Shared loopback HTTP + WebSocket test fixture servers for local CDP live browser smoke tests.

import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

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
  "#nested-scroll { position: absolute; left: 40px; top: 380px; width: 300px; height: 140px; overflow-y: auto; border: 1px solid #ccc; }",
  "#status { position: absolute; left: 40px; top: 120px; font-size: 18px; }",
  "</style></head><body>",
  '<input id="note-input" type="text" placeholder="Type note">',
  '<textarea id="multi-area"></textarea>',
  '<button id="save-btn" type="button">Save</button>',
  '<a id="pub-popup" target="_blank" href="https://public.example/" style="position:absolute;left:40px;top:320px">External</a>',
  '<a id="pub-redirect-popup" target="_blank" href="/redirect-public-https" style="position:absolute;left:160px;top:320px">External Redirect</a>',
  '<div id="nested-scroll"><div style="height:1200px">Scrollable panel</div></div>',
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

export interface SmokeFixtureServers {
  readonly baseUrl: string;
  readonly blockedPort: number;
  readonly counts: {
    blockedHttpHits: number;
    blockedUpgradeHits: number;
    swScriptHits: number;
  };
  resetCounts(): void;
  close(): Promise<void>;
}

/** Start the primary loopback test fixture and a distinct blocked-port loopback server. */
export async function startSmokeFixtureServers(): Promise<SmokeFixtureServers> {
  const counts = { blockedHttpHits: 0, blockedUpgradeHits: 0, swScriptHits: 0 };
  const upgradedSockets = new Set<Duplex>();

  const blockedServer: Server = createServer((_req, res) => {
    counts.blockedHttpHits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("secret");
  });
  blockedServer.on("upgrade", (_req, socket) => {
    counts.blockedUpgradeHits += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => blockedServer.listen(0, "127.0.0.1", () => resolve()));
  const blockedPort = (blockedServer.address() as AddressInfo).port;

  const server: Server = createServer((req, res) => {
    if (req.url === "/redirect-blocked") {
      res.writeHead(302, { location: `http://127.0.0.1:${blockedPort}/secret` });
      res.end();
      return;
    }
    if (req.url === "/redirect-public-https") {
      res.writeHead(302, { location: "https://public.example/checkout" });
      res.end();
      return;
    }
    if (req.url === "/sw.js") {
      counts.swScriptHits += 1;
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

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  return {
    baseUrl,
    blockedPort,
    counts,
    resetCounts() {
      counts.blockedHttpHits = 0;
      counts.blockedUpgradeHits = 0;
      counts.swScriptHits = 0;
    },
    async close() {
      for (const sock of upgradedSockets) sock.destroy();
      upgradedSockets.clear();
      server.closeAllConnections();
      blockedServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => blockedServer.close(() => resolve())),
      ]);
    },
  };
}
