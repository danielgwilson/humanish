// Adversarial regression tests for E2B fast daemon: actor-loop outcome_uncertain stop,
// ok:false rejection, chunked typing boundaries, held-button glide/move safety, edge-glide
// clamping, stock-action error isolation, SDK CommandExitError launch cleanup, malformed launch
// stdout rejection, IPv6 loopback, and remote runner opt-out forwarding.

import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { PNG } from "pngjs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isComputerUseExecutorError } from "../../../src/actors/computer-use/executor-error.js";
import {
  runComputerUseLoop,
  type CuaAction,
  type CuaProvider,
} from "../../../src/actors/computer-use/loop.js";
import { defaultRedactionHooks } from "../../../src/evidence/redaction.js";
import { planRemoteRun } from "../../../src/remote/plan.js";
import { parseStudy } from "../../../src/study/config.js";
import { planStudy } from "../../../src/study/plan.js";
import {
  createE2BDesktopExecutor,
  type E2BDesktopLike,
} from "../../../src/substrates/e2b/desktop-executor.js";
import {
  createFastDaemonRequester,
  E2BFastDaemonRequestError,
  normalizeFastDaemonOrigin,
} from "../../../src/substrates/e2b/fast-daemon-http.js";
import {
  createE2BFastDaemonClient,
  generateFastDaemonToken,
  startE2BFastDaemon,
} from "../../../src/substrates/e2b/fast-daemon.js";
import type { E2BDesktopSandbox } from "../../../src/substrates/e2b/sdk.js";
import { lab } from "../../admission/fixtures.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

function solidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    png.data[o] = r;
    png.data[o + 1] = g;
    png.data[o + 2] = b;
    png.data[o + 3] = 255;
  }
  return PNG.sync.write(png);
}

interface ReqInfo {
  method: string;
  url: string;
  body: Record<string, unknown> | undefined;
}

async function startServer(
  token: string,
  handler: (req: ReqInfo, res: http.ServerResponse, raw: http.IncomingMessage) => boolean,
  host = "127.0.0.1",
): Promise<{ url: string; requests: ReqInfo[] }> {
  const requests: ReqInfo[] = [];
  const png = solidPng(8, 8, 30, 90, 150);
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString("utf8");
      const info: ReqInfo = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        body: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : undefined,
      };
      requests.push(info);
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (handler(info, res, req)) return;
      if (info.url.startsWith("/frame")) {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(png);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("bind failed");
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return { url: `http://${formattedHost}:${addr.port}`, requests };
}

function makeFakeDesktop(): { desktop: E2BDesktopLike; calls: string[] } {
  const calls: string[] = [];
  const shot = solidPng(8, 8, 90, 10, 10);
  return {
    calls,
    desktop: {
      commands: {
        run: async (command) => {
          calls.push(command);
          if (command.includes("mktemp -d /tmp/humanish-type"))
            return { exitCode: 0, stdout: "/tmp/humanish-type-S1" };
          return { exitCode: 0, stdout: "" };
        },
      },
      files: {
        write: async (target) => {
          calls.push(`files.write ${target}`);
        },
      },
      screenshot: async () => {
        calls.push("screenshot");
        return shot;
      },
      wait: async (ms) => {
        calls.push(`wait ${ms}`);
      },
    },
  };
}

describe("E2B fast daemon actor-loop safety and protocol validation", () => {
  it("stops dependent batch actions on lost click acknowledgement via outcome_uncertain", async () => {
    const token = generateFastDaemonToken();
    const server = await startServer(token, (req, _res, raw) => {
      if (req.url === "/click") {
        raw.socket.destroy();
        return true;
      }
      return false;
    });
    const { desktop, calls } = makeFakeDesktop();
    const daemon = createE2BFastDaemonClient({ baseUrl: server.url, token });
    const executor = createE2BDesktopExecutor(desktop, { fastDaemon: daemon });
    const actions: CuaAction[] = [
      { kind: "click", x: 100, y: 100 },
      { kind: "type", text: "synthetic-secret-credential" },
      { kind: "keypress", keys: ["Enter"] },
    ];
    const provider: CuaProvider = {
      id: "fixture",
      version: "1",
      capabilities: {
        headless: true,
        structuredTrace: true,
        lanes: ["computer-use"],
        producesScreenshots: false,
        byoModel: true,
        preGrantableApprovals: false,
        inProcessTools: false,
        license: "open",
      },
      nextTurn: vi.fn(async () => ({
        actions,
        done: false,
        pendingSafetyChecks: [],
        message: "Click then type.",
      })),
    };

    const result = await runComputerUseLoop({
      instructions: "Test lost click acknowledgement.",
      provider,
      executor,
      persona: { id: "fixture", traitsApplied: [], promptDigest: "fixture" },
      redaction: defaultRedactionHooks,
      now: Date.now,
      timeoutMs: 30_000,
    });
    expect(result).toMatchObject({ completionReason: "harness_error", status: "failed" });
    expect(result.trace.items.at(-1)?.text).toContain("disposition: outcome_uncertain");
    expect(calls).toEqual([]);
    expect(server.requests.some((r) => r.url === "/type")).toBe(false);
    expect(JSON.stringify(result)).not.toContain("synthetic-secret-credential");
    await daemon.close();
  });

  it("propagates outcome_uncertain from glideBefore in runComputerUseLoop so dependent actions never run", async () => {
    const token = generateFastDaemonToken();
    const server = await startServer(token, (req, _res, raw) => {
      if (req.url === "/glide") {
        raw.socket.destroy();
        return true;
      }
      return false;
    });
    const { desktop, calls } = makeFakeDesktop();
    const daemon = createE2BFastDaemonClient({ baseUrl: server.url, token });
    const executor = createE2BDesktopExecutor(desktop, {
      fastDaemon: daemon,
      pointerMotion: "glide",
    });
    const actions: CuaAction[] = [
      { kind: "mouse_down", x: 10, y: 10 },
      { kind: "mouse_up", x: 300, y: 200 },
      { kind: "keypress", keys: ["Enter"] },
    ];
    const provider: CuaProvider = {
      id: "fixture",
      version: "1",
      capabilities: {
        headless: true,
        structuredTrace: true,
        lanes: ["computer-use"],
        producesScreenshots: false,
        byoModel: true,
        preGrantableApprovals: false,
        inProcessTools: false,
        license: "open",
      },
      nextTurn: vi.fn(async () => ({
        actions,
        done: false,
        pendingSafetyChecks: [],
        message: "Hold, release, submit.",
      })),
    };

    const result = await runComputerUseLoop({
      instructions: "Test lost glide acknowledgement.",
      provider,
      executor,
      persona: { id: "fixture", traitsApplied: [], promptDigest: "fixture" },
      redaction: defaultRedactionHooks,
      now: Date.now,
      timeoutMs: 30_000,
      pointer: "glide",
    });
    expect(result).toMatchObject({ completionReason: "harness_error", status: "failed" });
    expect(result.trace.items.at(-1)?.text).toContain("disposition: outcome_uncertain");
    expect(calls).toEqual([]);
    expect(server.requests.some((r) => r.url === "/key")).toBe(false);
    await daemon.close();
  });
});

describe("E2B fast daemon chunked type preflight and ok:false rejection", () => {
  it("preflights >80-char ASCII text via dry_run before chunk 0 and rejects HTTP 200 ok:false", async () => {
    const token = generateFastDaemonToken();
    let preflightReject = true;
    const server = await startServer(token, (req, res) => {
      if (req.url === "/type") {
        if (req.body?.dry_run === true && preflightReject) {
          res.writeHead(422, {
            "Content-Type": "application/json",
            "X-Fast-Daemon-Not-Dispatched": "1",
          });
          res.end(JSON.stringify({ ok: false, unsupported: true, reason: "unmappable_character" }));
          return true;
        }
        if (req.body?.dry_run === true) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, dry_run: true }));
          return true;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unexpected" }));
        return true;
      }
      return false;
    });
    const { desktop, calls } = makeFakeDesktop();
    const daemon = createE2BFastDaemonClient({ baseUrl: server.url, token });
    const executor = createE2BDesktopExecutor(desktop, { fastDaemon: daemon });

    // >80 char ASCII text whose char 81 is unmappable on an alternate layout delegates before chunk 0.
    await executor.execute({ kind: "type", text: `${"a".repeat(80)}@` });
    expect(server.requests.filter((r) => r.url === "/type")).toHaveLength(1);
    expect(server.requests[0]!.body?.dry_run).toBe(true);
    expect(daemon.degraded).toBe(false);
    expect(calls.some((c) => c.includes("xdotool type"))).toBe(true);

    // When preflight succeeds, HTTP 200 ok:false on chunk 0 fails as outcome_uncertain and stops.
    preflightReject = false;
    calls.length = 0;
    server.requests.length = 0;
    const err = await executor
      .execute({ kind: "type", text: "b".repeat(90) })
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect(isComputerUseExecutorError(err)).toBe(true);
    expect(err).toMatchObject({ code: "execution_failed", disposition: "outcome_uncertain" });
    expect(
      server.requests.filter((r) => r.url === "/type" && r.body?.dry_run !== true),
    ).toHaveLength(1);
    expect(calls).toEqual([]);
    await daemon.close();
  });

  it("treats dropped dry_run preflight and failed HTTPS TLS handshakes as pre-dispatch fallback", async () => {
    const token = generateFastDaemonToken();
    const dropPreflight = await startServer(token, (req, _res, raw) => {
      if (req.url === "/type" && req.body?.dry_run === true) {
        raw.socket.destroy();
        return true;
      }
      return false;
    });
    const { desktop, calls } = makeFakeDesktop();
    const daemon = createE2BFastDaemonClient({ baseUrl: dropPreflight.url, token });
    await createE2BDesktopExecutor(desktop, { fastDaemon: daemon }).execute({
      kind: "type",
      text: `${"a".repeat(80)}é`,
    });
    expect(daemon.degraded).toBe(true);
    expect(calls.some((c) => c.includes("xdotool type"))).toBe(true);
    await daemon.close();

    // Fresh HTTPS socket dropped before TLS secureConnect stays pre-dispatch and falls back cleanly.
    const rawTcp = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => rawTcp.listen(0, "127.0.0.1", () => resolve()));
    const tcpPort = (rawTcp.address() as net.AddressInfo).port;
    cleanups.push(async () => new Promise<void>((resolve) => rawTcp.close(() => resolve())));

    calls.length = 0;
    const tlsDaemon = createE2BFastDaemonClient({
      baseUrl: `https://127.0.0.1:${tcpPort}`,
      token,
    });
    await createE2BDesktopExecutor(desktop, { fastDaemon: tlsDaemon }).execute({
      kind: "click",
      x: 10,
      y: 20,
    });
    expect(tlsDaemon.degraded).toBe(true);
    expect(calls).toContain("xdotool click 1");
    await tlsDaemon.close();
  });
});

describe("E2B fast daemon queued HTTPS dispatch safety", () => {
  it("marks queued HTTPS requests over established TLS sockets as dispatched so clicks never replay", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "humanish-fd-tls-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    const opensslBin = execFileSync("which", ["openssl"], { encoding: "utf8" }).trim();
    execFileSync(
      opensslBin,
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    );
    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    const token = generateFastDaemonToken();
    const clickSeen: number[] = [];
    const tlsSrv = https.createServer({ key, cert }, (req, res) => {
      if (req.url === "/pointer") {
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, x: 1, y: 2 }));
        }, 40);
        return;
      }
      if (req.url === "/click") {
        clickSeen.push(1);
        // Drop acknowledgement after receiving the queued HTTPS click.
        req.socket.destroy();
      }
    });
    await new Promise<void>((resolve) => tlsSrv.listen(0, "127.0.0.1", () => resolve()));
    const port = (tlsSrv.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      tlsSrv.closeAllConnections();
      await new Promise<void>((resolve) => tlsSrv.close(() => resolve()));
    });

    const requester = createFastDaemonRequester(
      normalizeFastDaemonOrigin(`https://127.0.0.1:${port}`),
      token,
      undefined,
      cert,
    );
    cleanups.push(async () => requester.destroy());
    // Saturate all 4 pooled TLS sockets with /pointer, then queue a 5th /click behind them.
    const pointers = Array.from({ length: 4 }, () =>
      requester.request({ method: "GET", path: "/pointer", timeoutMs: 5_000, maxBytes: 4096 }),
    );
    const queuedClick = requester
      .request({
        method: "POST",
        path: "/click",
        body: Buffer.from(JSON.stringify({ x: 5, y: 5 }), "utf8"),
        timeoutMs: 5_000,
        maxBytes: 4096,
      })
      .then(() => undefined)
      .catch((e: unknown) => e);
    await Promise.all(pointers);
    const err = await queuedClick;
    expect(clickSeen).toHaveLength(1);
    expect(err).toBeInstanceOf(E2BFastDaemonRequestError);
    expect((err as E2BFastDaemonRequestError).dispatched).toBe(true);
  });
});

describe("E2B fast daemon deadlines and coordinate validation", () => {
  it("shares one timeout deadline across stale-socket GET retries, rejects NaN coordinates, and bounds readiness deadline", async () => {
    const token = generateFastDaemonToken();
    let frameReq = 0;
    const srv = await startServer(token, (req, _res, raw) => {
      if (req.url.startsWith("/frame")) {
        frameReq += 1;
        if (frameReq === 2) {
          setTimeout(() => raw.socket.destroy(), 180);
          return true;
        }
        if (frameReq === 3) return true; // Stall retry forever; must time out within remaining ~120ms.
      }
      return false;
    });
    const { desktop, calls } = makeFakeDesktop();
    const daemon = createE2BFastDaemonClient({
      baseUrl: srv.url,
      token,
      requestTimeoutMs: 300,
    });
    const executor = createE2BDesktopExecutor(desktop, { fastDaemon: daemon });
    // Nonfinite coordinates must be rejected pre-dispatch rather than serialized as JSON null.
    await expect(executor.execute({ kind: "click", x: Number.NaN, y: 190 })).rejects.toMatchObject({
      code: "action_rejected",
      disposition: "not_dispatched",
    });
    await expect(
      executor.execute({ kind: "scroll", x: 10, y: 20, dx: 0, dy: Number.NaN }),
    ).rejects.toMatchObject({ code: "action_rejected", disposition: "not_dispatched" });
    expect(srv.requests.some((r) => r.url === "/click" || r.url === "/scroll")).toBe(false);

    // Invalid drag path with a NaN endpoint must not dispatch any approach glide in runComputerUseLoop.
    const dragSrv = await startServer(token, () => false);
    const dragDaemon = createE2BFastDaemonClient({ baseUrl: dragSrv.url, token });
    const dragExec = createE2BDesktopExecutor(desktop, {
      fastDaemon: dragDaemon,
      pointerMotion: "glide",
    });
    let dragTurn = 0;
    const dragProvider: CuaProvider = {
      id: "fixture",
      version: "1",
      capabilities: {
        headless: true,
        structuredTrace: true,
        lanes: ["computer-use"],
        producesScreenshots: false,
        byoModel: true,
        preGrantableApprovals: false,
        inProcessTools: false,
        license: "open",
      },
      nextTurn: vi.fn(async () => ({
        actions:
          dragTurn++ === 0
            ? ([
                { kind: "mouse_down", x: 270, y: 300 },
                {
                  kind: "drag",
                  path: [
                    { x: 730, y: 590 },
                    { x: Number.NaN, y: 770 },
                  ],
                },
              ] satisfies CuaAction[])
            : [],
        done: dragTurn > 1,
        pendingSafetyChecks: [],
        message: "Done.",
      })),
    };
    await runComputerUseLoop({
      instructions: "Test invalid drag path does not glide.",
      provider: dragProvider,
      executor: dragExec,
      persona: { id: "fixture", traitsApplied: [], promptDigest: "fixture" },
      redaction: defaultRedactionHooks,
      now: Date.now,
      timeoutMs: 10_000,
      pointer: "glide",
    });
    expect(dragSrv.requests.some((r) => r.url === "/glide" || r.url === "/drag")).toBe(false);
    await dragDaemon.close();

    await executor.observe();
    const t0 = Date.now();
    await executor.observe();
    const elapsed = Date.now() - t0;
    expect(frameReq).toBe(3);
    expect(elapsed).toBeLessThan(400);
    expect(daemon.degraded).toBe(true);
    expect(calls).toContain("screenshot");
    // Degraded fallback must still reject nonfinite coordinates before calling xdotool.
    calls.length = 0;
    await expect(executor.execute({ kind: "click", x: Number.NaN, y: 190 })).rejects.toMatchObject({
      code: "action_rejected",
      disposition: "not_dispatched",
    });
    expect(calls).toEqual([]);
    await daemon.close();

    // Readiness polling bounds individual health probes by the remaining startupTimeoutMs budget.
    const slowHealth = http.createServer((req, res) => {
      if (req.url === "/shutdown") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
      // Stall /health indefinitely so readiness must cut it off at startupTimeoutMs.
    });
    await new Promise<void>((resolve) => slowHealth.listen(0, "127.0.0.1", () => resolve()));
    const slowPort = (slowHealth.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      slowHealth.closeAllConnections();
      await new Promise<void>((resolve) => slowHealth.close(() => resolve()));
    });
    const slowDir = "/tmp/humanish-fast-daemon-Slow9999";
    const slowSandbox = {
      sandboxId: "fake-sbx-slow-health",
      getHost: () => `http://127.0.0.1:${slowPort}`,
      commands: {
        run: async (command: string) => {
          if (command.includes("mktemp -d /tmp/humanish-fast-daemon"))
            return { exitCode: 0, stdout: slowDir };
          if (command.includes("DAEMON_READY_FILE=")) return { exitCode: 0, stdout: "8181 1234" };
          return { exitCode: 0, stdout: "" };
        },
      },
      files: { write: async () => undefined },
      launch: async () => undefined,
      screenshot: async () => new Uint8Array(),
      wait: async () => undefined,
      stream: {
        getAuthKey: () => "k",
        getUrl: () => "https://stream.invalid",
        start: async () => undefined,
      },
    } as unknown as E2BDesktopSandbox;
    const tReady0 = Date.now();
    const slowResult = await startE2BFastDaemon(slowSandbox, { startupTimeoutMs: 350 });
    expect(slowResult).toBeUndefined();
    expect(Date.now() - tReady0).toBeLessThan(1_200);
  });
});

describe("E2B fast daemon motion safety, delegation, launch errors and remote opt-out", () => {
  it("reports outcome_uncertain on post-dispatch move/glide, passes --clearmodifiers on keyboard-state delegation, and honors abort before paste", async () => {
    const token = generateFastDaemonToken();
    const server = await startServer(token, (req, res) => {
      if (req.url === "/type") {
        res.writeHead(422, {
          "Content-Type": "application/json",
          "X-Fast-Daemon-Not-Dispatched": "1",
        });
        res.end(
          JSON.stringify({ ok: false, unsupported: true, reason: "non_default_keyboard_state" }),
        );
        return true;
      }
      if (req.url === "/move") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "failed" }));
        return true;
      }
      if (req.url === "/click") {
        res.writeHead(503, {
          "Content-Type": "application/json",
          "X-Fast-Daemon-Not-Dispatched": "1",
        });
        res.end(JSON.stringify({ ok: false, error: "busy" }));
        return true;
      }
      return false;
    });
    const { desktop, calls } = makeFakeDesktop();
    desktop.wait = async () => {
      throw new Error("stock wait boom");
    };
    const daemon = createE2BFastDaemonClient({ baseUrl: server.url, token });
    const executor = createE2BDesktopExecutor(desktop, { fastDaemon: daemon });

    // Stock wait error does not degrade daemon.
    await expect(executor.execute({ kind: "wait", ms: 10 })).rejects.toThrow("stock wait boom");
    expect(daemon.degraded).toBe(false);

    // Negative edge glide coordinates are clamped to 0.
    await executor.glide?.([{ x: -4.4, y: 12.6 }], 16);
    expect(server.requests.find((r) => r.url === "/glide")?.body).toMatchObject({
      points: [{ x: 0, y: 13 }],
    });

    // Keyboard-state 422 delegates with --clearmodifiers so Caps Lock / Ctrl do not corrupt text.
    await executor.execute({ kind: "type", text: "abC" });
    expect(calls.some((c) => c.includes("xdotool type --clearmodifiers --delay 75 --file"))).toBe(
      true,
    );
    expect(daemon.degraded).toBe(false);

    // Abort during delegated prepareText does not run xdotool type.
    calls.length = 0;
    const abortCtrl = new AbortController();
    const origWrite = desktop.files.write;
    desktop.files.write = async (target, data, opts) => {
      await origWrite(target, data, opts);
      abortCtrl.abort();
    };
    await expect(
      executor.execute({ kind: "type", text: "canceled" }, abortCtrl.signal),
    ).rejects.toThrow(/aborted/i);
    expect(calls.some((c) => c.includes("xdotool type"))).toBe(false);
    desktop.files.write = origWrite;

    // Post-dispatch move failure returns outcome_uncertain (never replays via xdotool).
    calls.length = 0;
    const moveErr = await executor
      .execute({ kind: "move", x: 100, y: 100 })
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect(isComputerUseExecutorError(moveErr)).toBe(true);
    expect(moveErr).toMatchObject({ code: "execution_failed", disposition: "outcome_uncertain" });
    expect(calls).toEqual([]);
    await daemon.close();

    // Marked capacity 503 is pre-dispatch and falls back cleanly on a fresh client.
    const daemon2 = createE2BFastDaemonClient({ baseUrl: server.url, token });
    await createE2BDesktopExecutor(desktop, { fastDaemon: daemon2 }).execute({
      kind: "click",
      x: 5,
      y: 5,
    });
    expect(calls).toContain("xdotool click 1");
    await daemon2.close();
  });

  it("cleans up PID via pid file on silent launch disconnect, rejects malformed launch output, supports IPv6 loopback, and forwards remote opt-out", async () => {
    const commandRuns: string[] = [];
    const dir = "/tmp/humanish-fast-daemon-Sdk12345";
    const sandbox = {
      sandboxId: "fake-sbx-sdk-err",
      getHost: () => {
        throw new Error("getHost must not be called");
      },
      commands: {
        run: async (command: string) => {
          commandRuns.push(command);
          if (command.includes("mktemp -d /tmp/humanish-fast-daemon"))
            return { exitCode: 0, stdout: dir };
          if (command.includes("DAEMON_READY_FILE=")) {
            // Simulate a transport disconnect with no stdout at all; cleanup must still use pid file.
            throw new Error("connection reset during launch");
          }
          return { exitCode: 0, stdout: "" };
        },
      },
      files: { write: async () => undefined },
      launch: async () => undefined,
      screenshot: async () => new Uint8Array(),
      wait: async () => undefined,
      stream: {
        getAuthKey: () => "k",
        getUrl: () => "https://stream.invalid",
        start: async () => undefined,
      },
    } as unknown as E2BDesktopSandbox;

    expect(await startE2BFastDaemon(sandbox)).toBeUndefined();
    expect(commandRuns.at(-1)).toContain(`cat '${dir}/pid'`);
    expect(commandRuns.at(-1)).toContain("/proc/$p/cmdline");

    // Malformed launch stdout (invalid PID / trailing port junk) never calls getHost.
    const badSandbox = {
      ...sandbox,
      commands: {
        run: async (command: string) => {
          if (command.includes("mktemp -d /tmp/humanish-fast-daemon"))
            return { exitCode: 0, stdout: dir };
          if (command.includes("DAEMON_READY_FILE="))
            return { exitCode: 0, stdout: "badpid 3210abc\n" };
          return { exitCode: 0, stdout: "" };
        },
      },
    } as unknown as E2BDesktopSandbox;
    expect(await startE2BFastDaemon(badSandbox)).toBeUndefined();

    // IPv6 loopback strips brackets cleanly.
    const token = generateFastDaemonToken();
    const v6 = await startServer(token, () => false, "::1");
    const v6Client = createE2BFastDaemonClient({ baseUrl: v6.url, token });
    await expect(v6Client.move(1, 2)).resolves.toBeUndefined();
    await v6Client.close();

    // Remote planner forwards HUMANISH_E2B_FAST_DAEMON so remote runs honor opt-out.
    const cwd = path.resolve("/synthetic/project");
    const parsed = parseStudy(
      lab("cuAppUrl", {
        subject: { source: "app-url", appUrl: "https://app.example.com/" },
        policies: { allowPublicTargets: true },
        execution: { target: "e2b-desktop", timeoutMs: 600_000 },
      }),
    );
    if (!parsed.ok) throw new Error(parsed.error.message);
    const planned = planStudy(parsed.config, { cwd, dryRun: false });
    if (!planned.ok) throw new Error(planned.refusal.message);
    const remotePlan = planRemoteRun({
      config: parsed.config,
      plan: planned.planned.plan,
      cwd,
      studyPath: path.join(cwd, "humanish/studies/remote.yaml"),
      ceilingMs: 24 * 60 * 60_000,
      concurrentSandboxes: 20,
    });
    expect(remotePlan.ok).toBe(true);
    if (remotePlan.ok) expect(remotePlan.plan.envNames).toContain("HUMANISH_E2B_FAST_DAEMON");
  });
});
