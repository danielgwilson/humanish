// In-process loopback HTTP/CONNECT proxy for local CDP Chromium contexts. Enforces the
// destination boundary below the page layer across popups, redirects, dedicated/shared workers,
// WebSockets, and shutdown, and connects directly to each DNS-validated IP address.

import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  defaultHostResolver,
  resolveAllowedLocalCdpDestination,
  type HostAddressResolver,
  type LocalCdpTrustBoundary,
  type ResolvedLocalCdpDestination,
} from "./trust.js";

export interface LocalCdpTrustProxy {
  readonly serverUrl: string;
  readonly port: number;
  close(): Promise<void>;
}

const HOP_BY_HOP_HEADERS = new Set([
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function parseConnectAuthority(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx < 0) return null;
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest.startsWith(":")) return null;
    const port = Number(rest.slice(1));
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : null;
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  const host = trimmed.slice(0, colonIdx);
  const port = Number(trimmed.slice(colonIdx + 1));
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : null;
}

function formatHostHeader(host: string, port: number, defaultPort: number): string {
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return port === defaultPort ? formattedHost : `${formattedHost}:${port}`;
}

function isDocumentNavigationRequest(req: IncomingMessage): boolean {
  const mode = String(req.headers["sec-fetch-mode"] ?? "").toLowerCase();
  const dest = String(req.headers["sec-fetch-dest"] ?? "").toLowerCase();
  if (mode === "navigate" || dest === "document") return true;
  if (mode === "" && dest === "") {
    const accept = String(req.headers.accept ?? "").toLowerCase();
    if (accept.includes("text/html")) return true;
  }
  return false;
}

function forwardHeaders(
  raw: IncomingHttpHeaders,
  hostHeader: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  out.host = hostHeader;
  return out;
}

function writeProxyForbidden(res: ServerResponse, reason: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(403, { "content-type": "text/plain; charset=utf-8", connection: "close" });
  res.end(`Blocked by local-cdp trust boundary: ${reason}`);
}

function rejectSocket(socket: Duplex, status = "403 Forbidden"): void {
  if (!socket.destroyed) {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
}

async function resolveConnectDestination(
  authority: string,
  boundary: LocalCdpTrustBoundary,
  resolveHost: HostAddressResolver,
): Promise<ResolvedLocalCdpDestination> {
  const parsed = parseConnectAuthority(authority);
  if (!parsed) return { allowed: false, reason: "invalid tunnel authority" };
  const hostWithPort = formatHostHeader(parsed.host, parsed.port, -1);
  const httpOrigin = `http://${formatHostHeader(parsed.host, parsed.port, 80)}`;
  // Allow ws:// tunnels to explicitly permitted HTTP origins (for example a loopback app or inbox),
  // while still validating DNS and IP addresses on every connection.
  const targetUrl = boundary.allowedOrigins.has(httpOrigin)
    ? `ws://${hostWithPort}/`
    : `https://${formatHostHeader(parsed.host, parsed.port, 443)}/`;
  return await resolveAllowedLocalCdpDestination(targetUrl, false, boundary, resolveHost);
}

/**
 * Start a localhost-only HTTP/CONNECT proxy that validates every destination against `boundary`
 * and connects directly to the DNS-resolved IP address. Pass `{ server: proxy.serverUrl, bypass: "<-loopback>" }`
 * to Chromium so loopback, public, popup, redirect, WebSocket and worker connections are all fenced.
 */
export async function startLocalCdpTrustProxy(
  boundary: LocalCdpTrustBoundary,
  resolveHost: HostAddressResolver = defaultHostResolver,
): Promise<LocalCdpTrustProxy> {
  const sockets = new Set<Socket>();

  const server: Server = createServer((req, res) => {
    void (async () => {
      const rawUrl = req.url ?? "";
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        writeProxyForbidden(res, "invalid proxy URL");
        return;
      }
      const isNav = isDocumentNavigationRequest(req);
      const dest = await resolveAllowedLocalCdpDestination(
        parsed.toString(),
        isNav,
        boundary,
        resolveHost,
      ).catch(() => ({ allowed: false as const, reason: "policy check failed" }));
      if (!dest.allowed) {
        writeProxyForbidden(res, dest.reason);
        return;
      }
      const upstream = httpRequest(
        {
          host: dest.ip,
          port: dest.port,
          method: req.method,
          path: `${parsed.pathname}${parsed.search}`,
          headers: forwardHeaders(req.headers, parsed.host),
        },
        (upstreamRes) => {
          if (!res.headersSent) {
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          }
          upstreamRes.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain; charset=utf-8", connection: "close" });
          res.end("Local CDP proxy upstream error.");
        } else {
          res.destroy();
        }
      });
      req.on("aborted", () => upstream.destroy());
      req.pipe(upstream);
    })();
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  server.on("connect", (req, clientSocket, head) => {
    void (async () => {
      const dest = await resolveConnectDestination(req.url ?? "", boundary, resolveHost).catch(
        () => ({ allowed: false as const, reason: "policy check failed" }),
      );
      if (!dest.allowed) {
        rejectSocket(clientSocket);
        return;
      }
      const upstream = netConnect({ host: dest.ip, port: dest.port });
      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));
      upstream.on("connect", () => {
        if (clientSocket.destroyed) {
          upstream.destroy();
          return;
        }
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => rejectSocket(clientSocket, "502 Bad Gateway"));
      clientSocket.on("error", () => upstream.destroy());
      clientSocket.on("close", () => upstream.destroy());
    })();
  });

  server.on("upgrade", (req, clientSocket, head) => {
    void (async () => {
      const rawUrl = req.url ?? "";
      const hostHeader = String(req.headers.host ?? "");
      const candidate =
        rawUrl.startsWith("http://") || rawUrl.startsWith("https://")
          ? rawUrl.replace(/^http/i, "ws")
          : `ws://${hostHeader}${rawUrl}`;
      const dest = await resolveAllowedLocalCdpDestination(
        candidate,
        false,
        boundary,
        resolveHost,
      ).catch(() => ({ allowed: false as const, reason: "policy check failed" }));
      if (!dest.allowed) {
        rejectSocket(clientSocket);
        return;
      }
      const parsed = new URL(candidate);
      const upstream = netConnect({ host: dest.ip, port: dest.port });
      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));
      upstream.on("connect", () => {
        const lines = [`${req.method ?? "GET"} ${parsed.pathname}${parsed.search} HTTP/1.1`];
        for (const [key, value] of Object.entries(req.headers)) {
          if (value === undefined || key.toLowerCase().startsWith("proxy-")) continue;
          if (Array.isArray(value)) {
            for (const entry of value) lines.push(`${key}: ${entry}`);
          } else {
            lines.push(`${key}: ${value}`);
          }
        }
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => rejectSocket(clientSocket, "502 Bad Gateway"));
      clientSocket.on("error", () => upstream.destroy());
      clientSocket.on("close", () => upstream.destroy());
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const port = (server.address() as AddressInfo).port;
  let closing: Promise<void> | undefined;
  return {
    serverUrl: `http://127.0.0.1:${port}`,
    port,
    close() {
      return (closing ??= new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.closeAllConnections();
        server.close(() => resolve());
      }));
    },
  };
}
