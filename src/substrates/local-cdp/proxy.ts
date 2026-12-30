// In-process loopback HTTP/CONNECT proxy for local CDP Chromium contexts. Enforces the
// destination boundary below the page layer across popups, redirects, dedicated/shared workers,
// WebSockets, and shutdown; connects directly to DNS-validated IPs with pre-send multi-address
// fallback and tracks every upstream request and socket for clean teardown.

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
  isLocalCdpRequestAllowed,
  resolveAllowedLocalCdpDestination,
  type HostAddressResolver,
  type LocalCdpTrustBoundary,
  type ResolvedLocalCdpDestination,
} from "./trust.js";

export interface LocalCdpTrustProxyOptions {
  /** Optional socket dialer seam for offline unit tests of validated public-IP tunneling. */
  readonly connectSocket?: ((ip: string, port: number) => Socket) | undefined;
}

export interface LocalCdpTrustProxy {
  readonly serverUrl: string;
  readonly port: number;
  /** Unref the server and tracked sockets so an unresponsive browser cannot pin Node alive. */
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
  // Tunnels carry public HTTPS/WSS subresources (scripts, fonts, APIs) as well as documents.
  // Browser-level CDP Fetch fences every Document hop (including HTTPS redirects), while the
  // proxy enforces resolved-IP, private-network, link-local and loopback boundaries below TLS.
  return await resolveAllowedLocalCdpDestination(targetUrl, false, boundary, resolveHost);
}

interface ProxyTrackers {
  readonly sockets: Set<Socket>;
  readonly activeRequests: Set<ClientRequest>;
  readonly dial: (ip: string, port: number) => Socket;
  isClosed(): boolean;
  isUnreffed(): boolean;
  trackSocket(socket: Socket): void;
}

/** Connect to the first reachable IP before transmitting any request bytes. */
async function connectAcrossValidatedIps(
  ips: readonly string[],
  port: number,
  trackers: ProxyTrackers,
): Promise<Socket> {
  let lastError: unknown;
  for (const ip of ips) {
    if (trackers.isClosed()) {
      throw new Error("Local CDP trust proxy is closed.");
    }
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = trackers.dial(ip, port);
        trackers.trackSocket(socket);
        const onError = (err: Error) => {
          socket.destroy();
          reject(err);
        };
        socket.once("connect", () => {
          socket.removeListener("error", onError);
          if (trackers.isClosed()) {
            socket.destroy();
            reject(new Error("Local CDP trust proxy is closed."));
            return;
          }
          resolve(socket);
        });
        socket.once("error", onError);
      });
    } catch (error) {
      lastError = error;
      if (trackers.isClosed()) break;
    }
  }
  throw lastError ?? new Error("Unable to connect to validated destination.");
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function isRedirectLocationAllowed(
  statusCode: number | undefined,
  location: string | string[] | undefined,
  baseUrl: URL,
  isNav: boolean,
  boundary: LocalCdpTrustBoundary,
): boolean {
  if (statusCode === undefined || !REDIRECT_STATUS_CODES.has(statusCode)) return true;
  const rawLocation = Array.isArray(location) ? location[0] : location;
  if (!rawLocation) return true;
  let resolved: string;
  try {
    resolved = new URL(rawLocation, baseUrl).toString();
  } catch {
    return false;
  }
  return isLocalCdpRequestAllowed(resolved, isNav, boundary);
}

async function forwardHttpViaValidatedSocket(args: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly parsed: URL;
  readonly isNav: boolean;
  readonly boundary: LocalCdpTrustBoundary;
  readonly ips: readonly string[];
  readonly port: number;
  readonly trackers: ProxyTrackers;
}): Promise<void> {
  const { req, res, parsed, isNav, boundary, ips, port, trackers } = args;
  let connected: Socket;
  try {
    connected = await connectAcrossValidatedIps(ips, port, trackers);
  } catch {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end("Local CDP proxy upstream connect failed.");
    } else {
      res.destroy();
    }
    return;
  }
  if (res.destroyed || res.writableEnded) {
    connected.destroy();
    return;
  }

  // Fallback already completed at TCP connect time; stream the HTTP request once directly.
  const upstream = httpRequest(
    {
      method: req.method,
      path: `${parsed.pathname}${parsed.search}`,
      headers: { ...forwardHeaders(req.headers, parsed.host), connection: "close" },
      createConnection: () => connected,
    },
    (upstreamRes) => {
      // Inspect 3xx Location headers in plaintext before returning them to Chromium so a
      // loopback app cannot redirect a main frame or popup to a disallowed public HTTPS URL.
      if (
        !isRedirectLocationAllowed(
          upstreamRes.statusCode,
          upstreamRes.headers.location,
          parsed,
          isNav,
          boundary,
        )
      ) {
        upstreamRes.destroy();
        connected.destroy();
        writeProxyForbidden(res, "redirect target blocked by local-cdp trust boundary");
        return;
      }
      if (!res.headersSent) {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      }
      upstreamRes.on("error", () => res.destroy());
      upstreamRes.on("aborted", () => res.destroy());
      upstreamRes.pipe(res);
    },
  );
  trackers.activeRequests.add(upstream);
  const onDownstreamClose = () => {
    if (!res.writableEnded) upstream.destroy();
  };
  res.on("close", onDownstreamClose);
  const cleanupRequest = () => {
    trackers.activeRequests.delete(upstream);
    res.removeListener("close", onDownstreamClose);
  };
  upstream.on("close", () => {
    cleanupRequest();
    connected.destroy();
  });
  upstream.on("error", () => {
    cleanupRequest();
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end("Local CDP proxy upstream error.");
    } else {
      res.destroy();
    }
  });
  req.on("error", () => upstream.destroy());
  req.pipe(upstream);
}

async function handleProxyUpgrade(args: {
  readonly req: IncomingMessage;
  readonly clientSocket: Duplex;
  readonly head: Buffer;
  readonly boundary: LocalCdpTrustBoundary;
  readonly resolveHost: HostAddressResolver;
  readonly trackers: ProxyTrackers;
}): Promise<void> {
  const { req, clientSocket, head, boundary, resolveHost, trackers } = args;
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
    upstream = await connectAcrossValidatedIps(dest.ips, dest.port, trackers);
  } catch {
    rejectSocket(clientSocket, "502 Bad Gateway");
    return;
  }
  if (clientSocket.destroyed) {
    upstream.destroy();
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
  clientSocket.on("close", () => upstream.destroy());
}

/**
 * Start a localhost-only HTTP/CONNECT proxy that validates every destination against `boundary`,
 * connects directly to the DNS-resolved IP list before sending request bytes, and tracks every
 * upstream request and socket so shutdown cannot leak open streams.
 */
export async function startLocalCdpTrustProxy(
  boundary: LocalCdpTrustBoundary,
  resolveHost: HostAddressResolver = defaultHostResolver,
  options?: LocalCdpTrustProxyOptions,
): Promise<LocalCdpTrustProxy> {
  const sockets = new Set<Socket>();
  const activeRequests = new Set<ClientRequest>();
  const dial =
    options?.connectSocket ?? ((ip: string, port: number) => netConnect({ host: ip, port }));
  let closed = false;
  let unreffed = false;
  const trackers: ProxyTrackers = {
    sockets,
    activeRequests,
    dial,
    isClosed: () => closed,
    isUnreffed: () => unreffed,
    trackSocket(socket: Socket) {
      if (closed) {
        socket.destroy();
        return;
      }
      sockets.add(socket);
      if (unreffed) socket.unref();
      socket.on("close", () => sockets.delete(socket));
    },
  };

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
      await forwardHttpViaValidatedSocket({
        req,
        res,
        parsed,
        isNav,
        boundary,
        ips: dest.ips,
        port: dest.port,
        trackers,
      });
    })();
  });

  server.on("connection", (socket) => trackers.trackSocket(socket));

  server.on("connect", (req, clientSocket, head) => {
    // Attach socket error handling immediately so an early client reset cannot crash Node.
    clientSocket.on("error", () => clientSocket.destroy());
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
        upstream = await connectAcrossValidatedIps(dest.ips, dest.port, trackers);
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
      clientSocket.on("close", () => upstream.destroy());
    })();
  });

  server.on("upgrade", (req, clientSocket, head) => {
    clientSocket.on("error", () => clientSocket.destroy());
    void handleProxyUpgrade({ req, clientSocket, head, boundary, resolveHost, trackers });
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
      unreffed = true;
      server.unref();
      for (const socket of sockets) socket.unref();
    },
    close() {
      closed = true;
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
