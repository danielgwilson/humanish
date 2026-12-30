import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  COMMON_DEV_PORTS,
  DEFAULT_DEV_PROBE_TIMEOUT_MS,
  probeLocalDevServers,
} from "../../src/cli/dev-server-probe.js";

let tempDir: string | undefined;
const servers: http.Server[] = [];

async function startServer(
  handler: http.RequestListener,
  host: "127.0.0.1" | "::1" = "127.0.0.1",
): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("localhost dev-server probe", () => {
  it("exposes the expected default port list and 350 ms per-port timeout", () => {
    expect([...COMMON_DEV_PORTS]).toEqual([3000, 5173, 4173, 8080, 8000, 4321, 5000, 4200, 3001]);
    expect(DEFAULT_DEV_PROBE_TIMEOUT_MS).toBe(350);
  });

  it("detects a live loopback HTML server using the localhost Host header and strips terminal escapes", async () => {
    const seenHosts: string[] = [];
    const port = await startServer((req, res) => {
      seenHosts.push(String(req.headers.host ?? ""));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><head><title>\u001b[31mTiny\tTasks\u0007</title></head><body>Hi</body></html>",
      );
    });

    const found = await probeLocalDevServers(".", { ports: [port] });
    expect(found).toEqual([{ port, url: `http://localhost:${port}`, title: "Tiny Tasks" }]);
    expect(seenHosts).toEqual([`localhost:${port}`]);
  });

  it("detects a cold server responding in 180 ms under the 350 ms default budget", async () => {
    const port = await startServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          "<!doctype html><html><head><title>Cold App</title></head><body>Ready</body></html>",
        );
      }, 180);
    });

    const found = await probeLocalDevServers(".", { ports: [port] });
    expect(found).toEqual([{ port, url: `http://localhost:${port}`, title: "Cold App" }]);
  });

  it("detects a 302 redirect web app and destroys streaming responses without hanging", async () => {
    const redirectPort = await startServer((_req, res) => {
      res.writeHead(302, { location: "/login" });
      res.write("redirecting");
      // Intentionally leave stream open to confirm the probe destroys the response immediately.
    });
    const streamPort = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: keepalive\n\n");
    });

    const startedAt = Date.now();
    const found = await probeLocalDevServers(".", {
      ports: [redirectPort, streamPort],
      timeoutMs: 350,
    });
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(found).toEqual([{ port: redirectPort, url: `http://localhost:${redirectPort}` }]);
  });

  it("ignores AirPlay 403 responses and plain JSON API endpoints", async () => {
    const airplayPort = await startServer((_req, res) => {
      res.writeHead(403, { server: "AirTunes/740.25.1", "content-type": "text/html" });
      res.end("<html><title>Forbidden</title></html>");
    });
    const jsonPort = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const found = await probeLocalDevServers(".", { ports: [airplayPort, jsonPort] });
    expect(found).toEqual([]);
  });

  it("ranks package.json dev ports ahead of common ports and ignores arbitrary colon numbers", async () => {
    const port = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>Script App</title></head><body></body></html>");
    });
    const fakeColonPort = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>Not A Port</title></head><body></body></html>");
    });
    tempDir = await mkdtemp(path.join(tmpdir(), "humanish-dev-probe-"));
    await writeFile(
      path.join(tempDir, "package.json"),
      JSON.stringify({
        name: "demo",
        scripts: {
          dev: `PORT=${port} node server.mjs --label foo:${fakeColonPort}`,
        },
      }),
      "utf8",
    );

    const found = await probeLocalDevServers(tempDir);
    expect(found[0]).toEqual({ port, url: `http://localhost:${port}`, title: "Script App" });
    expect(found.some((entry) => entry.port === fakeColonPort)).toBe(false);
  });

  it("drops a server that exceeds the per-port timeout budget", async () => {
    const port = await startServer((_req, _res) => {
      // Intentionally never respond so the per-port timeout triggers.
    });

    const found = await probeLocalDevServers(".", { ports: [port], timeoutMs: 80 });
    expect(found).toEqual([]);
  });

  it("detects a responsive IPv4 app even when ::1 on the same port hangs until timeout", async () => {
    const ipv4Port = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>Fast IPv4</title></head><body>ok</body></html>");
    }, "127.0.0.1");

    // Bind a stalling server on ::1 with the exact same port (skip if IPv6 loopback is unavailable).
    const ipv6Server = http.createServer((_req, _res) => {
      // Intentionally stall until the probe deadline expires.
    });
    const boundIpv6 = await new Promise<boolean>((resolve) => {
      ipv6Server.once("error", () => resolve(false));
      ipv6Server.listen(ipv4Port, "::1", () => resolve(true));
    });
    if (!boundIpv6) return;
    servers.push(ipv6Server);

    const startedAt = Date.now();
    const found = await probeLocalDevServers(".", { ports: [ipv4Port], timeoutMs: 180 });
    expect(Date.now() - startedAt).toBeLessThan(350);
    expect(found).toEqual([
      { port: ipv4Port, url: `http://127.0.0.1:${ipv4Port}`, title: "Fast IPv4" },
    ]);
  });
});
