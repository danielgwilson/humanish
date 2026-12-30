// Fast localhost dev-server detector for bare `humanish`. Probes common development ports
// plus any explicit port declared in the current directory's package.json scripts within a
// bounded per-port budget so cold Next, Vite or Python dev servers are not missed.

import { readFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";

export const COMMON_DEV_PORTS = [3000, 5173, 4173, 8080, 8000, 4321, 5000, 4200, 3001] as const;

export const DEFAULT_DEV_PROBE_TIMEOUT_MS = 350;

export interface DetectedDevServer {
  readonly port: number;
  readonly url: string;
  readonly title?: string;
}

const PACKAGE_PORT_PATTERN =
  /(?:--port(?:=|\s+)|-p\s+|\bPORT=|(?:localhost|127\.0\.0\.1|0\.0\.0\.0):)(\d{2,5})\b/g;

const ANSI_ESCAPE_PATTERN =
  /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g;

/** Extract explicit port numbers mentioned in package.json dev/start scripts. */
async function packageScriptPorts(cwd: string): Promise<number[]> {
  try {
    const raw = await readFile(path.join(cwd, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    if (!parsed.scripts || typeof parsed.scripts !== "object") return [];
    const found = new Set<number>();
    for (const key of ["dev", "start", "serve", "preview"]) {
      const value = parsed.scripts[key];
      if (typeof value !== "string") continue;
      for (const match of value.matchAll(PACKAGE_PORT_PATTERN)) {
        const port = Number.parseInt(match[1]!, 10);
        if (port >= 1024 && port <= 65535) found.add(port);
      }
    }
    return [...found];
  } catch {
    return [];
  }
}

function extractHtmlTitle(body: string): string | undefined {
  const match = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(body);
  if (!match) return undefined;
  const cleaned = match[1]!
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(CONTROL_CHAR_PATTERN, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 60) : undefined;
}

type ProbeOutcome =
  | { readonly state: "found"; readonly server: DetectedDevServer }
  | { readonly state: "refused" }
  | { readonly state: "missed" };

function probeHostPort(
  host: string,
  port: number,
  timeoutMs: number,
  advertisedUrl: string,
): Promise<ProbeOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (outcome: ProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const hostHeader = new URL(advertisedUrl).host;
    const req = http.request(
      {
        host,
        port,
        path: "/",
        method: "GET",
        headers: { host: hostHeader, accept: "text/html,*/*;q=0.5" },
      },
      (res) => {
        const serverHeader = String(res.headers.server ?? "");
        const statusCode = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "");
        const isRedirect =
          statusCode >= 300 && statusCode < 400 && typeof res.headers.location === "string";
        const isHtml =
          statusCode >= 200 &&
          statusCode < 300 &&
          /(?:text\/html|application\/xhtml\+xml)/i.test(contentType);

        // Reject macOS AirPlay Receiver (403 on port 5000 with Server: AirTunes/...) and
        // non-web API daemons, destroying the stream immediately so keep-alive/streaming sockets
        // never hold the CLI open.
        if (/airtunes|airplay/i.test(serverHeader) || (!isHtml && !isRedirect)) {
          res.destroy();
          done({ state: "missed" });
          return;
        }
        if (isRedirect) {
          res.destroy();
          done({ state: "found", server: { port, url: advertisedUrl } });
          return;
        }

        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
          if (body.length >= 4096 || /<\/title>/i.test(body)) {
            res.destroy();
            const title = extractHtmlTitle(body);
            done({
              state: "found",
              server: {
                port,
                url: advertisedUrl,
                ...(title === undefined ? {} : { title }),
              },
            });
          }
        });
        res.on("end", () => {
          res.destroy();
          const title = extractHtmlTitle(body);
          done({
            state: "found",
            server: {
              port,
              url: advertisedUrl,
              ...(title === undefined ? {} : { title }),
            },
          });
        });
        res.on("error", () => {
          res.destroy();
          done({ state: "found", server: { port, url: advertisedUrl } });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      done({ state: "missed" });
    }, timeoutMs);
    timer.unref?.();

    req.on("error", (err: NodeJS.ErrnoException) => {
      done({ state: err.code === "ECONNREFUSED" ? "refused" : "missed" });
    });
    req.end();
  });
}

async function probeSinglePort(port: number, timeoutMs: number): Promise<DetectedDevServer | null> {
  const startedAt = Date.now();
  const localhostUrl = `http://localhost:${port}`;
  const [ipv4, ipv6] = await Promise.all([
    probeHostPort("127.0.0.1", port, timeoutMs, localhostUrl),
    probeHostPort("::1", port, timeoutMs, localhostUrl),
  ]);

  if (ipv4.state === "found" && ipv6.state === "refused") return ipv4.server;
  if (ipv6.state === "found" && ipv4.state === "refused") return ipv6.server;
  if (ipv4.state === "found" && ipv6.state === "found") {
    if (ipv4.server.title === ipv6.server.title) return ipv4.server;
    // Distinct apps are bound to 127.0.0.1 and ::1 on the same port; verify the literal IPv4
    // authority before recommending it so Chrome hits the same app that answered.
    const remaining = Math.max(50, timeoutMs - (Date.now() - startedAt));
    const verified = await probeHostPort("127.0.0.1", port, remaining, `http://127.0.0.1:${port}`);
    return verified.state === "found" ? verified.server : null;
  }
  if (ipv4.state === "found") {
    const remaining = Math.max(50, timeoutMs - (Date.now() - startedAt));
    const verified = await probeHostPort("127.0.0.1", port, remaining, `http://127.0.0.1:${port}`);
    return verified.state === "found" ? verified.server : null;
  }
  if (ipv6.state === "found") {
    const remaining = Math.max(50, timeoutMs - (Date.now() - startedAt));
    const verified = await probeHostPort("::1", port, remaining, `http://[::1]:${port}`);
    return verified.state === "found" ? verified.server : null;
  }
  return null;
}

/**
 * Probe loopback dev ports in parallel within a bounded per-port timeout (default 350 ms).
 * Ports explicitly declared in package.json scripts rank ahead of common default ports.
 */
export async function probeLocalDevServers(
  cwd: string,
  options: { readonly ports?: readonly number[]; readonly timeoutMs?: number } = {},
): Promise<DetectedDevServer[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DEV_PROBE_TIMEOUT_MS;
  const extraPorts = options.ports === undefined ? await packageScriptPorts(cwd) : [];
  const ports = [...new Set([...extraPorts, ...(options.ports ?? COMMON_DEV_PORTS)])];
  const results = await Promise.all(ports.map((port) => probeSinglePort(port, timeoutMs)));
  return results.filter((entry): entry is DetectedDevServer => entry !== null);
}

function probeTcpHost(host: string, port: number, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (err: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(err);
    };
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      done(`Timed out after ${timeoutMs}ms waiting for ${host}:${port} to accept connections.`);
    }, timeoutMs);
    timer.unref?.();
    socket.once("connect", () => done(null));
    socket.once("error", (err) => done(err.message));
  });
}

/**
 * Connection-only TCP readiness check for loopback targets before launching Chromium so dead dev
 * servers fail fast without sending an HTTP GET that could consume a one-time application link.
 */
export async function checkLoopbackTcpReachable(
  navigationUrl: string,
  displayUrl: string,
  timeoutMs = 2_500,
): Promise<string | null> {
  const parsed = new URL(navigationUrl);
  const port = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (host.toLowerCase() === "localhost") {
    const startedAt = Date.now();
    const ipv4Err = await probeTcpHost("127.0.0.1", port, timeoutMs);
    if (ipv4Err === null) return null;
    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining >= 50) {
      const ipv6Err = await probeTcpHost("::1", port, remaining);
      if (ipv6Err === null) return null;
    }
    return `Could not reach ${displayUrl}: ${ipv4Err}`;
  }
  const err = await probeTcpHost(host, port, timeoutMs);
  return err === null ? null : `Could not reach ${displayUrl}: ${err}`;
}
