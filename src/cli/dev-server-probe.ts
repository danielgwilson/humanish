// Fast localhost dev-server detector for bare `humanish`. Probes common development ports
// plus any explicit port declared in the current directory's package.json scripts within a
// bounded per-port budget so cold Next, Vite or Python dev servers are not missed.

import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

export const COMMON_DEV_PORTS = [3000, 5173, 4173, 8080, 8000, 4321, 5000, 4200, 3001] as const;

export const DEFAULT_DEV_PROBE_TIMEOUT_MS = 350;

export interface DetectedDevServer {
  readonly port: number;
  readonly url: string;
  readonly title?: string;
}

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
      for (const match of value.matchAll(/(?:--port(?:=|\s+)|-p\s+|PORT=|:)(\d{2,5})\b/g)) {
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
  const cleaned = match[1]!.replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 60) : undefined;
}

type ProbeOutcome =
  | { readonly state: "found"; readonly server: DetectedDevServer }
  | { readonly state: "refused" }
  | { readonly state: "missed" };

function probeHostPort(host: string, port: number, timeoutMs: number): Promise<ProbeOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (outcome: ProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const url = `http://localhost:${port}`;
    const req = http.request(
      {
        host,
        port,
        path: "/",
        method: "GET",
        headers: { accept: "text/html,*/*;q=0.5" },
      },
      (res) => {
        let body = "";
        const contentType = String(res.headers["content-type"] ?? "");
        const wantsTitle = contentType.includes("text/html");
        if (!wantsTitle) {
          res.resume();
          done({ state: "found", server: { port, url } });
          return;
        }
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
                url,
                ...(title === undefined ? {} : { title }),
              },
            });
          }
        });
        res.on("end", () => {
          const title = extractHtmlTitle(body);
          done({
            state: "found",
            server: {
              port,
              url,
              ...(title === undefined ? {} : { title }),
            },
          });
        });
        res.on("error", () => {
          done({ state: "found", server: { port, url } });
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
  const ipv4 = await probeHostPort("127.0.0.1", port, timeoutMs);
  if (ipv4.state === "found") return ipv4.server;
  if (ipv4.state !== "refused") return null;
  const remaining = timeoutMs - (Date.now() - startedAt);
  if (remaining < 25) return null;
  const ipv6 = await probeHostPort("::1", port, remaining);
  return ipv6.state === "found" ? ipv6.server : null;
}

/**
 * Probe loopback dev ports in parallel within a bounded per-port timeout (default 350 ms).
 * Returns live HTTP servers ordered by configured port priority.
 */
export async function probeLocalDevServers(
  cwd: string,
  options: { readonly ports?: readonly number[]; readonly timeoutMs?: number } = {},
): Promise<DetectedDevServer[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DEV_PROBE_TIMEOUT_MS;
  const extraPorts = options.ports === undefined ? await packageScriptPorts(cwd) : [];
  const ports = [...new Set([...(options.ports ?? COMMON_DEV_PORTS), ...extraPorts])];
  const results = await Promise.all(ports.map((port) => probeSinglePort(port, timeoutMs)));
  return results.filter((entry): entry is DetectedDevServer => entry !== null);
}
