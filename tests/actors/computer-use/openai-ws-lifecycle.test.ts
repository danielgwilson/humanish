import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { Agent } from "undici";
import { describe, expect, it, vi } from "vitest";
import { PNG } from "pngjs";

import { runCuaActorSession } from "../../../src/actors/computer-use/actor.js";
import type { CuaTurnRequest } from "../../../src/actors/computer-use/loop.js";
import { createOpenAiResponsesProvider } from "../../../src/actors/computer-use/openai-provider.js";
import {
  OpenAiResponsesWsClient,
  OpenAiWsClosedError,
  type OpenAiWsLike,
} from "../../../src/actors/computer-use/openai-ws.js";
import { PARTICIPANT_VENDORS } from "../../../src/actors/computer-use/providers.js";
import type { FetchLike } from "../../../src/actors/computer-use/provider-http.js";

function tinyPng(): Buffer {
  const png = new PNG({ width: 8, height: 8 });
  png.data.fill(80);
  return PNG.sync.write(png);
}

const FRAME = tinyPng();
const signal = new AbortController().signal;
const persona = { id: "synthetic", traitsApplied: [], promptDigest: "synthetic" };
const baseReq: CuaTurnRequest = {
  instructions: "Explore the synthetic app.",
  observation: { screenshot: FRAME, stateSignature: "s1" },
};

const completedDone = (id: string) => ({
  id,
  status: "completed",
  output: [{ type: "message", content: [{ type: "output_text", text: "Finished." }] }],
  usage: { input_tokens: 120, output_tokens: 15 },
});

class FakeWs implements OpenAiWsLike {
  readyState = 0;
  closed = false;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: { data?: unknown }) => void>>();

  constructor(
    private readonly onSend?: (ws: FakeWs, raw: string) => void,
    private readonly options: { readonly ignoreClose?: boolean } = {},
  ) {}

  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data?: unknown }) => void): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: "open" | "close" | "error", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: { data?: unknown }) => void): void;
  removeEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event?: { data?: unknown }): void {
    for (const listener of Array.from(this.listeners.get(type) ?? [])) listener(event ?? {});
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  send(data: string): void {
    this.sent.push(data);
    this.onSend?.(this, data);
  }

  close(): void {
    if (this.options.ignoreClose === true) {
      this.readyState = 2;
      return;
    }
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close");
  }
}

describe("OpenAI Responses WebSocket shutdown and backoff cancellation", () => {
  it("cancels connecting sockets on close and prevents HTTP fallback after shutdown", async () => {
    const httpSpy = vi.fn();
    let onCreated: ((ws: FakeWs) => void) | undefined;
    const created = new Promise<FakeWs>((resolve) => {
      onCreated = resolve;
    });
    const provider = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      webSocketFactory: () => {
        const ws = new FakeWs();
        onCreated?.(ws);
        return ws;
      },
      fetchFn: httpSpy as unknown as FetchLike,
      env: {},
    });
    const pendingTurn = provider.nextTurn(baseReq, signal);
    const connectingSocket = await created;
    const closePromise = provider.close?.();
    await expect(pendingTurn).rejects.toBeInstanceOf(OpenAiWsClosedError);
    await closePromise;
    connectingSocket.open();
    expect(connectingSocket.sent).toEqual([]);
    expect(httpSpy).not.toHaveBeenCalled();

    let releaseDelay: (() => void) | undefined;
    const httpAfterClose = vi.fn();
    const cancelDuringBackoff = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      webSocketFactory: () => {
        const ws = new FakeWs((socket) => queueMicrotask(() => socket.emit("close")));
        queueMicrotask(() => ws.open());
        return ws;
      },
      fetchFn: httpAfterClose as unknown as FetchLike,
      delayFn: () =>
        new Promise<void>((resolve) => {
          releaseDelay = resolve;
        }),
      env: {},
    });
    const inBackoff = cancelDuringBackoff.nextTurn(baseReq, signal);
    await new Promise((r) => setTimeout(r, 20));
    await cancelDuringBackoff.close?.();
    releaseDelay?.();
    await expect(inBackoff).rejects.toBeInstanceOf(OpenAiWsClosedError);
    expect(httpAfterClose).not.toHaveBeenCalled();

    // HTTP fallback 429 retry delay also cancels immediately when provider.close() runs.
    let httpAttempts = 0;
    const httpRetryAbort = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      webSocketFactory: () => {
        const ws = new FakeWs();
        queueMicrotask(() => ws.emit("error"));
        return ws;
      },
      fetchFn: async () => {
        httpAttempts += 1;
        return {
          ok: false,
          status: 429,
          headers: { get: (k) => (k.toLowerCase() === "retry-after" ? "60" : null) },
          text: async () => JSON.stringify({ error: { code: "rate_limit_exceeded" } }),
          json: async () => ({}),
        };
      },
      delayFn: () => new Promise<void>(() => undefined),
      env: {},
    });
    const pendingHttp429 = httpRetryAbort.nextTurn(baseReq, signal);
    await new Promise((r) => setTimeout(r, 25));
    await httpRetryAbort.close?.();
    await expect(pendingHttp429).rejects.toBeInstanceOf(OpenAiWsClosedError);
    expect(httpAttempts).toBe(1);
  });

  it("rejects concurrent sends, tracks aborted sockets, and times out stuck close", async () => {
    let activeWs: FakeWs | undefined;
    const client = new OpenAiResponsesWsClient("https://api.openai.com/v1/responses", "sk-test", {
      webSocketFactory: () => {
        activeWs = new FakeWs();
        return activeWs;
      },
      closeTimeoutMs: 25,
      classifyError: (status) => ({ error: new Error(`err ${status}`), terminal: true }),
    });
    const first = client.send({ input: [] }, signal);
    await expect(client.send({ input: [] }, signal)).rejects.toThrow(
      /already has a request in flight/,
    );
    expect(activeWs!.closed).toBe(false);
    await client.close();
    await expect(first).rejects.toBeInstanceOf(OpenAiWsClosedError);

    const abortCtrl = new AbortController();
    const orphanClient = new OpenAiResponsesWsClient(
      "https://api.openai.com/v1/responses",
      "sk-test",
      {
        webSocketFactory: () => {
          const ws = new FakeWs(() => queueMicrotask(() => abortCtrl.abort(new Error("aborted"))), {
            ignoreClose: true,
          });
          queueMicrotask(() => ws.open());
          return ws;
        },
        closeTimeoutMs: 25,
        classifyError: (status) => ({ error: new Error(`err ${status}`), terminal: true }),
      },
    );
    await expect(orphanClient.send({ input: [] }, abortCtrl.signal)).rejects.toThrow(/aborted/);
    await expect(orphanClient.close()).rejects.toThrow(/close timed out without confirmation/);
  });
});

describe("OpenAI owned-provider cleanup in runCuaActorSession", () => {
  it("closes owned providers and propagates unconfirmed cleanup failures", async () => {
    const closeOk = vi.fn(async () => undefined);
    const makeFakeProvider = (close: () => Promise<void>) => ({
      id: "openai-responses-cu",
      version: "gpt-6.1-terra",
      capabilities: {
        headless: true,
        structuredTrace: true,
        lanes: ["computer-use"] as ["computer-use"],
        producesScreenshots: true,
        byoModel: false,
        preGrantableApprovals: false,
        inProcessTools: false,
        license: "proprietary" as const,
      },
      nextTurn: async () => ({
        actions: [],
        pendingSafetyChecks: [],
        done: true,
        message: "Done.",
      }),
      close,
    });
    const spy = vi
      .spyOn(PARTICIPANT_VENDORS.openai, "create")
      .mockImplementationOnce(() => makeFakeProvider(closeOk));

    await runCuaActorSession({
      instructions: "Test owned close.",
      persona,
      timeoutMs: 10_000,
      participant: { vendor: "openai", options: { apiKey: "sk-synthetic" } },
      executor: {
        observe: async () => ({ screenshot: FRAME, stateSignature: "s1" }),
        execute: async () => undefined,
      },
    });
    expect(closeOk).toHaveBeenCalledTimes(1);

    const unconfirmedReasons: string[] = [];
    spy.mockImplementationOnce(() =>
      makeFakeProvider(async () => {
        throw new Error("OpenAI Responses WebSocket close timed out without confirmation");
      }),
    );
    const preserved = await runCuaActorSession({
      instructions: "Test preserved result on unconfirmed close.",
      persona,
      timeoutMs: 10_000,
      participant: { vendor: "openai", options: { apiKey: "sk-synthetic" } },
      onProviderCleanupUnconfirmed: (reason) => unconfirmedReasons.push(reason),
      executor: {
        observe: async () => ({ screenshot: FRAME, stateSignature: "s1" }),
        execute: async () => undefined,
      },
    });
    expect(preserved.status).toBe("passed");
    expect(unconfirmedReasons).toEqual([
      "OpenAI Responses WebSocket close timed out without confirmation",
    ]);

    // When the loop itself throws (e.g., final debrief trace callback after the try/catch) and
    // ownedProvider.close() also fails, cleanup unconfirmed still reports.
    const throwReasons: string[] = [];
    let traceCalls = 0;
    spy.mockImplementationOnce(() => ({
      ...makeFakeProvider(async () => {
        throw new Error("OpenAI Responses WebSocket close timed out without confirmation");
      }),
      requestImpressions: async () => ({
        actions: [],
        pendingSafetyChecks: [],
        done: true,
        message: "Closing.",
      }),
    }));
    await expect(
      runCuaActorSession({
        instructions: "Test loop throw plus unconfirmed close.",
        persona,
        timeoutMs: 10_000,
        participant: { vendor: "openai", options: { apiKey: "sk-synthetic" } },
        onProviderCleanupUnconfirmed: (reason) => throwReasons.push(reason),
        onTrace: () => {
          traceCalls += 1;
          if (traceCalls >= 2) throw new Error("final trace sink blew up");
        },
        executor: {
          observe: async () => ({ screenshot: FRAME, stateSignature: "s1" }),
          execute: async () => undefined,
        },
      }),
    ).rejects.toThrow(/final trace sink blew up/);
    expect(throwReasons).toEqual([
      "OpenAI Responses WebSocket close timed out without confirmation",
    ]);

    spy.mockImplementationOnce(() =>
      makeFakeProvider(async () => {
        throw new Error("OpenAI Responses WebSocket close timed out without confirmation");
      }),
    );
    await expect(
      runCuaActorSession({
        instructions: "Test unconfirmed close.",
        persona,
        timeoutMs: 10_000,
        participant: { vendor: "openai", options: { apiKey: "sk-synthetic" } },
        executor: {
          observe: async () => ({ screenshot: FRAME, stateSignature: "s1" }),
          execute: async () => undefined,
        },
      }),
    ).rejects.toThrow(/close timed out without confirmation/);
    spy.mockRestore();
  });
});

describe("OpenAI Responses real undici WebSocket loopback", () => {
  const wsAccept = (key: string) =>
    crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");

  const textFrame = (text: string): Buffer => {
    const payload = Buffer.from(text, "utf8");
    if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  };

  it("defaults direct library calls to HTTP and cleanly closes real loopback WebSockets", async () => {
    let ignoreClose = false;
    let httpRequests = 0;
    const serverSockets = new Set<Socket>();
    const server = http.createServer((_req, res) => {
      httpRequests += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(completedDone("r_http")));
    });
    server.on("upgrade", (req, socket) => {
      serverSockets.add(socket as Socket);
      const key = String(req.headers["sec-websocket-key"] ?? "");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
      );
      socket.on("data", (chunk) => {
        const opcode = chunk[0]! & 0x0f;
        if (opcode === 0x8) {
          if (!ignoreClose) {
            socket.write(Buffer.from([0x88, 0x00]));
            socket.end();
          }
          return;
        }
        if (opcode === 0x1) {
          socket.write(
            textFrame(
              JSON.stringify({ type: "response.completed", response: completedDone("r_real") }),
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const endpoint = `http://127.0.0.1:${port}/v1/responses`;

    try {
      // Direct createOpenAiResponsesProvider without transport defaults to HTTP (no open socket).
      const directHttp = createOpenAiResponsesProvider({
        apiKey: "sk-loopback",
        endpoint,
        env: {},
      });
      const httpTurn = await directHttp.nextTurn(baseReq, signal);
      expect(httpTurn.done).toBe(true);
      expect(httpRequests).toBe(1);

      const clean = new OpenAiResponsesWsClient(endpoint, "sk-loopback", {
        closeTimeoutMs: 500,
        classifyError: (status) => ({ error: new Error(`err ${status}`), terminal: true }),
      });
      const reply = (await clean.send({ input: [] }, signal)) as { id: string };
      expect(reply.id).toBe("r_real");
      await clean.close();

      ignoreClose = true;
      const stuck = new OpenAiResponsesWsClient(endpoint, "sk-loopback", {
        closeTimeoutMs: 60,
        classifyError: (status) => ({ error: new Error(`err ${status}`), terminal: true }),
      });
      await stuck.send({ input: [] }, signal);
      await expect(stuck.close()).rejects.toThrow(/close timed out without confirmation/);
    } finally {
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

const wsAccept = (key: string) =>
  crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");

const textFrame = (text: string): Buffer => {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
};

describe("OpenAI Responses stalled TLS and mid-session close timeouts", () => {
  it("destroys connecting TLS sockets immediately on close and surfaces mid-session close timeouts", async () => {
    // 1. Stalled TLS handshake: server accepts TCP and never replies to TLS ClientHello.
    const acceptedSockets: Socket[] = [];
    let onAccepted: ((sock: Socket) => void) | undefined;
    const accepted = new Promise<Socket>((resolve) => {
      onAccepted = resolve;
    });
    const stalledTls = net.createServer((sock) => {
      sock.resume();
      acceptedSockets.push(sock);
      onAccepted?.(sock);
    });
    await new Promise<void>((resolve) => stalledTls.listen(0, "127.0.0.1", resolve));
    const tlsPort = (stalledTls.address() as AddressInfo).port;
    try {
      const client = new OpenAiResponsesWsClient(
        `https://127.0.0.1:${tlsPort}/v1/responses`,
        "sk-loopback",
        {
          connectTimeoutMs: 10_000,
          closeTimeoutMs: 100,
          classifyError: (status) => ({ error: new Error(`err ${status}`), terminal: true }),
        },
      );
      const pending = client.send({ input: [] }, signal);
      const serverSock = await accepted;
      const serverClosed = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1_000);
        serverSock.once("close", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      await client.close();
      await expect(pending).rejects.toBeInstanceOf(OpenAiWsClosedError);
      expect(await serverClosed).toBe(true);
    } finally {
      for (const s of acceptedSockets) s.destroy();
      await new Promise<void>((resolve) => stalledTls.close(() => resolve()));
    }

    // 2. Mid-session unconfirmed close on a real managed socket destroys TCP and still reports on close().
    let ignoreClose = true;
    const wsSockets: Socket[] = [];
    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      const sock = socket as Socket;
      wsSockets.push(sock);
      const key = String(req.headers["sec-websocket-key"] ?? "");
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
      );
      sock.on("data", (chunk) => {
        const opcode = chunk[0]! & 0x0f;
        if (opcode === 0x8) {
          if (!ignoreClose) {
            sock.write(Buffer.from([0x88, 0x00]));
            sock.end();
          }
          return;
        }
        if (opcode === 0x1) {
          sock.write(
            textFrame(
              JSON.stringify({ type: "response.completed", response: completedDone("r_mid") }),
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const client = new OpenAiResponsesWsClient(
        `http://127.0.0.1:${port}/v1/responses`,
        "sk-loopback",
        {
          closeTimeoutMs: 60,
          classifyError: (status) => ({ error: new Error(`err ${status}`), terminal: true }),
        },
      );
      await client.send({ input: [] }, signal);
      const firstServerSock = wsSockets[0]!;
      const firstClosed = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1_000);
        const done = () => {
          clearTimeout(timer);
          resolve(true);
        };
        firstServerSock.once("end", done);
        firstServerSock.once("close", done);
      });
      client.closeNow();
      expect(await firstClosed).toBe(true);
      ignoreClose = false;
      await client.send({ input: [] }, signal);
      await expect(client.close()).rejects.toThrow(/close timed out without confirmation/);
    } finally {
      for (const s of wsSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

const DETECTED_BUN_BIN = ["bun", path.join(os.homedir(), ".bun", "bin", "bun")].find((bin) => {
  if (bin.includes(path.sep) && !fs.existsSync(bin)) return false;
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
});

describe("OpenAiResponsesWsClient agent teardown without close or destroy", () => {
  it("closes cleanly when undici Agent lacks close and destroy methods", async ({
    signal: testSignal,
  }) => {
    const wsSockets: Socket[] = [];
    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      const sock = socket as Socket;
      wsSockets.push(sock);
      const key = String(req.headers["sec-websocket-key"] ?? "");
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
      );
      sock.on("data", (chunk) => {
        const opcode = chunk[0]! & 0x0f;
        if (opcode === 0x8) {
          sock.write(Buffer.from([0x88, 0x00]));
          sock.end();
          return;
        }
        if (opcode === 0x1) {
          sock.write(
            textFrame(
              JSON.stringify({
                type: "response.completed",
                response: completedDone("r_no_agent_fn"),
              }),
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const proto = Agent.prototype as unknown as Record<string, unknown>;
    const origClose = Object.getOwnPropertyDescriptor(proto, "close");
    const origDestroy = Object.getOwnPropertyDescriptor(proto, "destroy");
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      Object.defineProperty(proto, "close", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(proto, "destroy", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const client = new OpenAiResponsesWsClient(
        `http://127.0.0.1:${port}/v1/responses`,
        "sk-loopback",
        {
          closeTimeoutMs: 500,
          classifyError: (status) => ({ error: new Error(`err ${status}`), terminal: true }),
        },
      );
      const res = (await client.send({ input: [] }, testSignal)) as { id?: string };
      expect(res.id).toBe("r_no_agent_fn");
      await expect(client.close()).resolves.toBeUndefined();
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      if (origClose) Object.defineProperty(proto, "close", origClose);
      else delete proto.close;
      if (origDestroy) Object.defineProperty(proto, "destroy", origDestroy);
      else delete proto.destroy;
      for (const s of wsSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.skipIf(!DETECTED_BUN_BIN)(
    "sends, closes open sockets, and cancels stalled connects cleanly under Bun",
    () => {
      const modulePath = path.resolve(
        import.meta.dirname,
        "../../../src/actors/computer-use/openai-ws.ts",
      );
      const script = [
        `import net from "node:net";`,
        `import { OpenAiResponsesWsClient, OpenAiWsClosedError } from ${JSON.stringify(modulePath)};`,
        `let authSeen = "";`,
        `const server = Bun.serve({`,
        `  hostname: "127.0.0.1", port: 0,`,
        `  fetch(req, srv) { authSeen = req.headers.get("authorization") ?? ""; return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },`,
        `  websocket: { message(ws) { ws.send(JSON.stringify({ type: "response.completed", response: { id: "r_bun_ok", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }], usage: { input_tokens: 10, output_tokens: 5 } } })); } },`,
        `});`,
        `let stalledClosed = false;`,
        `const stalledSockets = [];`,
        `let onAccepted;`,
        `const accepted = new Promise((resolve) => { onAccepted = resolve; });`,
        `const stalled = net.createServer((sock) => { sock.resume(); stalledSockets.push(sock); sock.once("close", () => { stalledClosed = true; }); onAccepted?.(sock); });`,
        `await new Promise((r) => stalled.listen(0, "127.0.0.1", r));`,
        `const stalledPort = stalled.address().port;`,
        `try {`,
        `  const client = new OpenAiResponsesWsClient("http://127.0.0.1:" + server.port + "/v1/responses", "sk-bun-test", { closeTimeoutMs: 500, classifyError: (s) => ({ error: new Error("err " + s), terminal: true }) });`,
        `  const res = await client.send({ input: [] }, new AbortController().signal);`,
        `  await client.close();`,
        `  const client2 = new OpenAiResponsesWsClient("http://127.0.0.1:" + stalledPort + "/v1/responses", "sk-bun-test", { closeTimeoutMs: 250, classifyError: (s) => ({ error: new Error("err " + s), terminal: true }) });`,
        `  const pending = client2.send({ input: [] }, new AbortController().signal);`,
        `  const srvSock = await accepted;`,
        `  const peerClosed = new Promise((resolve) => { const t = setTimeout(() => resolve(false), 1000); srvSock.once("close", () => { clearTimeout(t); resolve(true); }); });`,
        `  await client2.close();`,
        `  let closedErr = false;`,
        `  try { await pending; } catch (e) { closedErr = e instanceof OpenAiWsClosedError; }`,
        `  const tcpDropped = await peerClosed;`,
        `  console.log(JSON.stringify({ id: res.id, authOk: authSeen === "Bearer sk-bun-test", closedErr, tcpDropped, stalledClosed }));`,
        `} finally { server.stop(true); for (const s of stalledSockets) s.destroy(); await new Promise((r) => stalled.close(() => r())); }`,
      ].join("\n");
      const out = execFileSync(DETECTED_BUN_BIN!, ["-e", script], {
        encoding: "utf8",
        timeout: 15_000,
      }).trim();
      expect(JSON.parse(out)).toEqual({
        id: "r_bun_ok",
        authOk: true,
        closedErr: true,
        tcpDropped: true,
        stalledClosed: true,
      });
    },
  );
});
