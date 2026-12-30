// In-process loopback HTTP/CONNECT proxy for local CDP Chromium contexts. Enforces the
// destination boundary below the page layer across popups, redirects, dedicated/shared workers,
// WebSockets, and shutdown; connects directly to DNS-validated IPs with multi-address fallback
// and tracks every upstream request and socket for clean teardown.

import {
  createServer,
  request as httpRequest,
  type ClientRequest,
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
  /** Allow Node to exit while keeping the proxy alive until an unresponsive browser exits. */
  unref(): void;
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
  const targetUrl = boundary.allowedOrigins.has(httpOrigin)
    ? `ws://${hostWithPort}/`
    : `https://${formatHostHeader(parsed.host, parsed.port, 443)}/`;
  return await resolveAllowedLocalCdpDestination(targetUrl, false, boundary, resolveHost);
}

/** Connect to the first reachable IP in a validated destination list, tracking every socket. */
async function connectAcrossValidatedIps(
  ips: readonly string[],
  port: number,
  sockets: Set<Socket>,
): Promise<Socket> {
  let lastError: unknown;
  for (const ip of ips) {
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = netConnect({ host: ip, port });
        sockets.add(socket);
        const onCleanup = () => sockets.delete(socket);
        socket.on("close", onCleanup);
        socket.once("connect", () => {
          socket.removeListener("error", onError);
          resolve(socket);
        });
        const onError = (err: Error) => {
          socket.destroy();
          reject(err);
        };
        socket.once("error", onError);
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("Unable to connect to validated destination.");
}

function forwardHttpAcrossValidatedIps(args: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly parsed: URL;
  readonly ips: readonly string[];
  readonly port: number;
  readonly activeRequests: Set<ClientRequest>;
  readonly sockets: Set<Socket>;
}): void {
  const { req, res, parsed, ips, port, activeRequests, sockets } = args;
  const method = (req.method ?? "GET").toUpperCase();
  const bodyChunks: Buffer[] = [];
  let bodyDone = false;
  let bodyTooLarge = false;
  const MAX_BUFFER_FOR_RETRY = 256 * 1024;
  let bufferedBytes = 0;

  // Buffer small bodies only when multiple validated IPs exist so a connect failure on IPv6 ::1
  // can cleanly fall back to 127.0.0.1.
  const canRetryIps = ips.length > 1;
  const startAttempt = (index: number, prebuffered: readonly Buffer[] | null): void => {
    if (res.destroyed || res.writableEnded) return;
    const ip = ips[index]!;
    const upstream = httpRequest(
      {
        host: ip,
        port,
        method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: forwardHeaders(req.headers, parsed.host),
      },
      (upstreamRes) => {
        if (!res.headersSent) {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        }
        upstreamRes.on("error", () => res.destroy());
        upstreamRes.on("aborted", () => res.destroy());
        upstreamRes.pipe(res);
      },
    );
    activeRequests.add(upstream);
    upstream.on("socket", (sock) => {
      sockets.add(sock);
      sock.on("close", () => sockets.delete(sock));
    });
    const onDownstreamClose = () => {
      if (!res.writableEnded) upstream.destroy();
    };
    res.on("close", onDownstreamClose);
    upstream.on("close", () => {
      activeRequests.delete(upstream);
      res.removeListener("close", onDownstreamClose);
    });
    upstream.on("error", () => {
      activeRequests.delete(upstream);
      res.removeListener("close", onDownstreamClose);
      if (!res.headersSent && prebuffered !== null && index + 1 < ips.length) {
        startAttempt(index + 1, prebuffered);
        return;
      }
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8", connection: "close" });
        res.end("Local CDP proxy upstream error.");
      } else {
        res.destroy();
      }
    });

    if (prebuffered !== null) {
      for (const chunk of prebuffered) upstream.write(chunk);
      upstream.end();
    } else {
      req.pipe(upstream);
    }
  };

  if (!canRetryIps) {
    startAttempt(0, null);
    return;
  }

  req.on("data", (chunk: Buffer) => {
    bufferedBytes += chunk.length;
    if (bufferedBytes > MAX_BUFFER_FOR_RETRY) {
      bodyTooLarge = true;
      return;
    }
    bodyChunks.push(chunk);
  });
  req.on("end", () => {
    bodyDone = true;
    startAttempt(0, bodyTooLarge ? null : bodyChunks);
  });
  req.on("error", () => {
    if (!bodyDone) res.destroy();
  });
}

/**
 * Start a localhost-only HTTP/CONNECT proxy that validates every destination against `boundary`,
 * connects directly to the DNS-resolved IP list with fallback across validated addresses, and
 * tracks every upstream request and socket so shutdown cannot leak open streams.
 */
export async function startLocalCdpTrustProxy(
  boundary: LocalCdpTrustBoundary,
  resolveHost: HostAddressResolver = defaultHostResolver,
): Promise<LocalCdpTrustProxy> {
  const sockets = new Set<Socket>();
  const activeRequests = new Set<ClientRequest>();

  const server: Server = createServer((req, res) => {
    void (async () => {
      let parsed: URL;
      try {
        parsed = new URL(req.url ?? "");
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
      forwardHttpAcrossValidatedIps({
        req,
        res,
        parsed,
        ips: dest.ips,
        port: dest.port,
        activeRequests,
        sockets,
      });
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
      let upstream: Socket;
      try {
        upstream = await connectAcrossValidatedIps(dest.ips, dest.port, sockets);
      } catch {
        rejectSocket(clientSocket, "502 Bad Gateway");
        return;
      }
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
      upstream.on("error", () => clientSocket.destroy());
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
      let upstream: Socket;
      try {
        upstream = await connectAcrossValidatedIps(dest.ips, dest.port, sockets);
      } catch {
        rejectSocket(clientSocket, "502 Bad Gateway");
        return;
      }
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
      upstream.on("error", () => clientSocket.destroy());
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
    unref() {
      server.unref();
    },
    close() {
      return (closing ??= new Promise<void>((resolve) => {
        for (const upstream of activeRequests) upstream.destroy();
        activeRequests.clear();
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.closeAllConnections();
        server.close(() => resolve());
      }));
    },
  };
}
