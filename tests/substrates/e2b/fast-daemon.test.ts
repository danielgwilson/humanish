// Unit tests for the E2B fast daemon TypeScript client, executor pacing and glide payloads,
// dispatch-aware automatic fallback, RunSecrets redaction, HTTPS enforcement, and route teardown.

import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { PNG } from "pngjs";
import { afterEach, describe, expect, it } from "vitest";

import { isComputerUseExecutorError } from "../../../src/actors/computer-use/executor-error.js";
import { RunSecrets } from "../../../src/run/secrets.js";
import { createE2BParticipantDesktop } from "../../../src/routes/computer-use/e2b-desktop/desktop.js";
import {
  createE2BDesktopExecutor,
  type E2BDesktopLike,
} from "../../../src/substrates/e2b/desktop-executor.js";
import {
  createE2BFastDaemonClient,
  FAST_DAEMON_TYPE_DELAY_MS,
  FAST_DAEMON_TYPE_JITTER_MS,
  generateFastDaemonToken,
  startE2BFastDaemon,
} from "../../../src/substrates/e2b/fast-daemon.js";
import type { E2BDesktopModule, E2BDesktopSandbox } from "../../../src/substrates/e2b/sdk.js";
import { participantRun, participantRunDeps } from "../../helpers/participant-run.js";
import { x11vncRemote } from "../../helpers/x11vnc-remote.js";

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

interface RecordedRequest {
  method: string;
  url: string;
  auth: string | undefined;
  body: Record<string, unknown> | undefined;
}

async function startMockDaemonServer(
  token: string,
  handler?: (
    req: RecordedRequest,
    res: http.ServerResponse,
    rawReq: http.IncomingMessage,
  ) => boolean | Promise<boolean>,
): Promise<{ url: string; port: number; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const png = solidPng(8, 8, 40, 120, 200);
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> | undefined;
      if (rawBody.length > 0) {
        try {
          body = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          body = undefined;
        }
      }
      const recorded: RecordedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        auth: req.headers.authorization,
        body,
      };
      requests.push(recorded);

      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (handler !== undefined && (await handler(recorded, res, req))) return;

      if (recorded.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            seq: 5,
            capture_ready: true,
            input_mode: "xtest-ctypes",
            width: 1440,
            height: 900,
          }),
        );
        return;
      }
      if (recorded.url === "/pointer") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, x: 321, y: 654 }));
        return;
      }
      if (recorded.url.startsWith("/frame")) {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(png);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, server_ms: 0.5 }));
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind mock server");
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);
  return { url: `http://127.0.0.1:${address.port}`, port: address.port, requests, close };
}

function decodeFileWrite(data: string | ArrayBuffer): string {
  return typeof data === "string" ? data : Buffer.from(data).toString("utf8");
}

function makeFakeDesktop(screenshotBytes = solidPng(8, 8, 90, 10, 10)): {
  desktop: E2BDesktopLike;
  calls: string[];
} {
  const calls: string[] = [];
  const desktop: E2BDesktopLike = {
    commands: {
      run: async (command) => {
        calls.push(command);
        if (command.includes("mktemp -d /tmp/humanish-type"))
          return { exitCode: 0, stdout: "/tmp/humanish-type-F1" };
        if (command === "xdotool getmouselocation")
          return { exitCode: 0, stdout: "x:10 y:20 screen:0 window:1\n" };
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
      return screenshotBytes;
    },
    wait: async (ms) => {
      calls.push(`wait ${ms}`);
    },
  };
  return { desktop, calls };
}

describe("E2B fast daemon executor pacing, glide and waypoints", () => {
  it("sends paced typing defaults, single-RPC glide, avoids double-glide, and preserves drag waypoints", async () => {
    const token = generateFastDaemonToken();
    const server = await startMockDaemonServer(token);
    const { desktop, calls } = makeFakeDesktop();
    const secrets = new RunSecrets([]);
    const daemon = createE2BFastDaemonClient({
      baseUrl: server.url,
      token,
      registerSecrets: (values) => secrets.add(values),
    });
    expect(secrets.scrub(`leaked ${token} here`)).toBe("leaked [REDACTED_SECRET] here");

    const executor = createE2BDesktopExecutor(desktop, {
      fastDaemon: daemon,
      pointerMotion: "glide",
    });

    await executor.execute({ kind: "click", x: 100, y: 200 });
    await executor.glide?.(
      [
        { x: 120, y: 210 },
        { x: 250, y: 300 },
      ],
      16,
    );
    await executor.execute({ kind: "click", x: 251, y: 301 });
    await executor.glide?.([{ x: 15, y: 15 }], 16);
    await executor.execute({
      kind: "drag",
      path: [
        { x: 16, y: 16 },
        { x: 80, y: 40 },
        { x: 16, y: 16 },
      ],
    });
    await executor.execute({ kind: "type", text: "hello world" });
    const obs = await executor.observe();
    expect(obs.stateSignature).not.toBe("unreadable");

    expect(calls).toEqual([]);
    // Executor leaves approach glides to the actor loop (executor.glide -> /glide) so trace
    // pointerApproach matches actual motion on every turn; direct clicks send glide: false.
    expect(server.requests[0]!.body).toMatchObject({ x: 100, y: 200, glide: false });
    expect(server.requests[1]!.url).toBe("/glide");
    expect(server.requests[2]!.body).toMatchObject({ x: 251, y: 301, glide: false });
    // Drag preserves all waypoints, does not run unrecorded approach glide, and paces along drag.
    expect(server.requests[4]!.body).toMatchObject({
      points: [
        { x: 16, y: 16 },
        { x: 80, y: 40 },
        { x: 16, y: 16 },
      ],
      approach_glide: false,
      drag_glide: true,
    });
    expect(server.requests[5]!.body).toEqual({
      text: "hello world",
      delay_ms: FAST_DAEMON_TYPE_DELAY_MS,
      jitter_ms: FAST_DAEMON_TYPE_JITTER_MS,
      op_id: expect.stringMatching(/^op-\d+$/),
    });
    expect(server.requests.every((r) => r.auth === `Bearer ${token}`)).toBe(true);
    await daemon.close();
  });

  it("respects pointerMotion: jump and routes double_click, scroll, keypress, read_pointer, screenshot and zoom", async () => {
    const token = generateFastDaemonToken();
    const server = await startMockDaemonServer(token);
    const { desktop, calls } = makeFakeDesktop();
    const daemon = createE2BFastDaemonClient({ baseUrl: server.url, token });
    const executor = createE2BDesktopExecutor(desktop, {
      fastDaemon: daemon,
      pointerMotion: "jump",
    });

    await executor.execute({ kind: "double_click", x: 30, y: 40 });
    await executor.execute({ kind: "scroll", x: 30, y: 40, dx: 0, dy: 300 });
    await executor.execute({ kind: "keypress", keys: ["CTRL", "a"] });
    const ptr = await executor.execute({ kind: "read_pointer" });
    const shot = await executor.execute({ kind: "screenshot" });
    const zoomed = await executor.execute({
      kind: "zoom",
      region: { x: 1, y: 1, width: 4, height: 4 },
    });

    expect(calls).toEqual([]);
    expect(ptr).toEqual({ kind: "pointer", x: 321, y: 654 });
    expect(shot?.kind).toBe("frame");
    expect(zoomed?.kind).toBe("frame");
    expect(server.requests[0]!.body).toMatchObject({ count: 2, delay_ms: 100, glide: false });
    expect(server.requests[1]!.body).toMatchObject({ button: 5, repeat: 3, glide: false });
    expect(server.requests[2]!.body).toEqual({
      chord: "ctrl+a",
      mode: "press",
      clear_modifiers: true,
    });
    await daemon.close();
  });

  it("rejects cleartext http:// for non-loopback hosts and unsafe coordinates before dispatch", async () => {
    const token = generateFastDaemonToken();
    expect(() => createE2BFastDaemonClient({ baseUrl: "http://8765-sbx.e2b.app", token })).toThrow(
      /requires HTTPS/i,
    );

    const server = await startMockDaemonServer(token);
    const { desktop } = makeFakeDesktop();
    const daemon = createE2BFastDaemonClient({ baseUrl: server.url, token });
    const executor = createE2BDesktopExecutor(desktop, { fastDaemon: daemon });
    await expect(
      executor.execute({ kind: "move", x: "1; reboot" as unknown as number, y: 2 }),
    ).rejects.toMatchObject({ code: "action_rejected", disposition: "not_dispatched" });
    expect(server.requests).toEqual([]);
    await daemon.close();
  });
});

describe("E2B fast daemon dispatch-aware fallback and redaction", () => {
  it("delegates marked pre-dispatch 422/400 without degrading, and retries idempotent GET on stale socket reset", async () => {
    const token = generateFastDaemonToken();
    let frameAttempts = 0;
    const server = await startMockDaemonServer(token, (req, res, rawReq) => {
      if (req.url === "/type") {
        res.writeHead(422, {
          "Content-Type": "application/json",
          "X-Fast-Daemon-Not-Dispatched": "1",
        });
        res.end(JSON.stringify({ ok: false, unsupported: true, reason: "unmappable_character" }));
        return true;
      }
      if (req.url === "/scroll") {
        res.writeHead(400, {
          "Content-Type": "application/json",
          "X-Fast-Daemon-Not-Dispatched": "1",
        });
        res.end(JSON.stringify({ ok: false, error: "invalid_repeat" }));
        return true;
      }
      if (req.url.startsWith("/frame")) {
        frameAttempts += 1;
        // Destroy the reused keep-alive socket once to simulate an edge idle close.
        if (frameAttempts === 2) {
          rawReq.socket.destroy();
          return true;
        }
      }
      return false;
    });
    const diagnostics: string[] = [];
    const { desktop, calls } = makeFakeDesktop();
    const daemon = createE2BFastDaemonClient({
      baseUrl: server.url,
      token,
      onDiagnostic: (note) => diagnostics.push(note),
    });
    const executor = createE2BDesktopExecutor(desktop, { fastDaemon: daemon });

    await executor.observe();
    // Second observe hits a reset on the reused keep-alive socket and recovers on retry.
    const second = await executor.observe();
    expect(second.stateSignature).not.toBe("unreadable");
    expect(daemon.degraded).toBe(false);

    await executor.execute({ kind: "type", text: "café 🚀" });
    await executor.execute({ kind: "scroll", x: 10, y: 10, dx: 0, dy: 25_000 });
    expect(daemon.degraded).toBe(false);
    expect(diagnostics).toEqual([]);
    expect(calls.some((c) => c.includes("xdotool type --delay 75 --file"))).toBe(true);
    expect(calls.some((c) => c.includes("xdotool click --repeat 250 5"))).toBe(true);
    await daemon.close();
  });

  it.each([502, 503, 504, 422])(
    "never double-types on HTTP %i (including unmarked 422) and never leaks typed text or token",
    async (status) => {
      const token = generateFastDaemonToken();
      const server = await startMockDaemonServer(token, (req, res) => {
        if (req.url === "/type") {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify(
              status === 422
                ? { ok: false, unsupported: true, reason: "unmappable_character" }
                : { error: "ambiguous failure" },
            ),
          );
          return true;
        }
        return false;
      });
      const diagnostics: string[] = [];
      const { desktop, calls } = makeFakeDesktop();
      const daemon = createE2BFastDaemonClient({
        baseUrl: server.url,
        token,
        onDiagnostic: (note) => diagnostics.push(note),
      });
      const executor = createE2BDesktopExecutor(desktop, { fastDaemon: daemon });
      const secretPassword = "top-secret-password-999";

      const err = await executor
        .execute({ kind: "type", text: secretPassword })
        .then(() => undefined)
        .catch((error: unknown) => error);
      expect(isComputerUseExecutorError(err)).toBe(true);
      expect(err).toMatchObject({ code: "execution_failed", disposition: "outcome_uncertain" });
      expect(calls).toEqual([]);
      expect(daemon.degraded).toBe(true);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).not.toContain(secretPassword);
      expect(diagnostics[0]).not.toContain(token);
      await daemon.close();
    },
  );
});

describe("E2B fast daemon post-dispatch safety, PNG validation and redaction", () => {
  it("reports outcome_uncertain on post-dispatch click failure, never replays it, and falls back later", async () => {
    const token = generateFastDaemonToken();
    const server = await startMockDaemonServer(token, (req, res) => {
      if (req.url === "/click") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "input_failed" }));
        return true;
      }
      return false;
    });
    const diagnostics: string[] = [];
    const { desktop, calls } = makeFakeDesktop();
    const daemon = createE2BFastDaemonClient({
      baseUrl: server.url,
      token,
      onDiagnostic: (note) => diagnostics.push(note),
    });
    const executor = createE2BDesktopExecutor(desktop, { fastDaemon: daemon });

    const err = await executor
      .execute({ kind: "click", x: 50, y: 60 })
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(isComputerUseExecutorError(err)).toBe(true);
    expect(err).toMatchObject({ code: "execution_failed", disposition: "outcome_uncertain" });
    expect(calls).toEqual([]);
    expect(daemon.degraded).toBe(true);
    expect(diagnostics).toHaveLength(1);

    // Subsequent click goes cleanly to stock xdotool now that daemon is degraded.
    await executor.execute({ kind: "click", x: 70, y: 80 });
    expect(calls).toContain("xdotool click 1");
    await daemon.close();
  });

  it("falls back to stock typing when unreachable pre-dispatch, and rejects truncated PNGs", async () => {
    const token = generateFastDaemonToken();
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const deadPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const { desktop: d1, calls: calls1 } = makeFakeDesktop();
    const deadDaemon = createE2BFastDaemonClient({
      baseUrl: `http://127.0.0.1:${deadPort}`,
      token,
    });
    await createE2BDesktopExecutor(d1, { fastDaemon: deadDaemon }).execute({
      kind: "type",
      text: "fallback-text",
    });
    expect(deadDaemon.degraded).toBe(true);
    expect(calls1.some((c) => c.includes("xdotool type --delay 75 --file"))).toBe(true);
    await deadDaemon.close();

    // Valid 8-byte PNG signature with truncated body must fail structural validation and fall back.
    const stockShot = solidPng(8, 8, 220, 180, 40);
    const truncated = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const badPngServer = await startMockDaemonServer(token, (req, res) => {
      if (req.url.startsWith("/frame")) {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(truncated);
        return true;
      }
      return false;
    });
    const { desktop: d2, calls: calls2 } = makeFakeDesktop(stockShot);
    const badPngDaemon = createE2BFastDaemonClient({ baseUrl: badPngServer.url, token });
    const obs = await createE2BDesktopExecutor(d2, { fastDaemon: badPngDaemon }).observe();
    expect(Buffer.compare(obs.screenshot ?? Buffer.alloc(0), stockShot)).toBe(0);
    expect(badPngDaemon.degraded).toBe(true);
    expect(calls2).toContain("screenshot");
    await badPngDaemon.close();
  });

  it("scrubs the bearer token from diagnostic messages even if an error echoes it", () => {
    const token = generateFastDaemonToken();
    const diagnostics: string[] = [];
    const daemon = createE2BFastDaemonClient({
      baseUrl: "http://127.0.0.1:1",
      token,
      onDiagnostic: (note) => diagnostics.push(note),
    });
    daemon.markDegraded(`upstream echoed Bearer ${token} in error`);
    daemon.markDegraded("second call must be ignored");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).not.toContain(token);
    expect(diagnostics[0]).toContain("[REDACTED_SECRET]");
  });
});

describe("startE2BFastDaemon lifecycle and route teardown", () => {
  it("confirms ephemeral port via ready file before sending token, verifies PID on cleanup, and closes on route finalize", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-fd-route-on-"));
    cleanups.push(() => rm(cwd, { recursive: true, force: true }));
    let writtenToken = "";
    let activeServer: Awaited<ReturnType<typeof startMockDaemonServer>> | undefined;
    const commandRuns: string[] = [];
    const secrets = new RunSecrets([]);
    const vnc = x11vncRemote();
    const daemonDir = "/tmp/humanish-fast-daemon-Live1234";

    const fakeSandbox = {
      sandboxId: "fake-sbx-route-on",
      getInfo: async () => ({ cpuCount: 8, memoryMB: 8192 }),
      getHost: (port: number) => `http://127.0.0.1:${port}`,
      commands: {
        run: async (command: string) => {
          commandRuns.push(command);
          if (command.includes("xdpyinfo"))
            return { exitCode: 0, stdout: "dimensions: 1440x950 pixels\n" };
          if (command.includes("mktemp -d /tmp/humanish-fast-daemon"))
            return { exitCode: 0, stdout: `${daemonDir}\n` };
          if (command.includes("DAEMON_READY_FILE=")) {
            activeServer = await startMockDaemonServer(writtenToken, (req, res) => {
              if (req.url === "/health") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    ok: true,
                    seq: 1,
                    capture_ready: true,
                    input_mode: "xtest-ctypes",
                    width: 1440,
                    height: 950,
                  }),
                );
                return true;
              }
              return false;
            });
            return { exitCode: 0, stdout: `4242 ${activeServer.port}\n` };
          }
          return vnc(command) ?? { exitCode: 0, stdout: "" };
        },
      },
      files: {
        write: async (target: string, data: string | ArrayBuffer) => {
          if (target === `${daemonDir}/token`) writtenToken = decodeFileWrite(data);
        },
      },
      launch: async () => undefined,
      open: async () => undefined,
      screenshot: async () => solidPng(8, 8, 5, 10, 15),
      wait: async () => undefined,
      stream: {
        getAuthKey: () => "fake-key",
        getUrl: () => "https://stream.invalid/fake-key",
        start: async () => undefined,
      },
    } as unknown as E2BDesktopSandbox;

    const deps = await participantRunDeps(cwd, {
      registerSecrets: (values) => secrets.add(values),
      desktopModule: async () =>
        ({
          Sandbox: { create: async () => fakeSandbox, kill: async () => true },
        }) as unknown as E2BDesktopModule,
    });
    const spec = participantRun({
      id: "participant-1",
      index: 0,
      persona: { id: "tester", traitsApplied: [], promptDigest: "digest" },
      instructions: "Test.",
    });
    const warnings: string[] = [];
    const desktop = createE2BParticipantDesktop(spec, deps, warnings);
    await desktop.prepare();
    const ready = await desktop.openSession();
    expect(writtenToken).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.scrub(`token=${writtenToken}`)).toBe("token=[REDACTED_SECRET]");
    expect(commandRuns.join("\n")).not.toContain(writtenToken);
    expect(commandRuns.some((c) => c.includes('X11_DISPLAY="${DISPLAY:-:0}"'))).toBe(true);

    await ready.executor.execute({ kind: "click", x: 40, y: 50 });
    expect(activeServer!.requests.some((r) => r.url === "/click")).toBe(true);

    await desktop.finalize({ failed: false });
    expect(activeServer!.requests.filter((r) => r.url === "/shutdown")).toHaveLength(1);
    const cleanupCmd = commandRuns.find((c) => c.includes(`rm -rf -- '${daemonDir}'`));
    expect(cleanupCmd).toContain("/proc/$p/cmdline");
    expect(cleanupCmd).toContain("p='4242'");
  });
});

describe("startE2BFastDaemon startup failure and opt-out", () => {
  it("fails fast without sending token if daemon exits before binding a port", async () => {
    const commandRuns: string[] = [];
    const diagnostics: string[] = [];
    const daemonDir = "/tmp/humanish-fast-daemon-Fail5678";
    const sandbox = {
      sandboxId: "fake-sbx-fail-1",
      getHost: () => {
        throw new Error("getHost must not be called when bind fails");
      },
      commands: {
        run: async (command: string) => {
          commandRuns.push(command);
          if (command.includes("mktemp -d /tmp/humanish-fast-daemon"))
            return { exitCode: 0, stdout: daemonDir };
          if (command.includes("DAEMON_READY_FILE=")) return { exitCode: 1, stdout: "9999 0" };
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

    const daemon = await startE2BFastDaemon(sandbox, {
      onDiagnostic: (note) => diagnostics.push(note),
    });
    expect(daemon).toBeUndefined();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain("falling back to stock xdotool");
    expect(commandRuns.at(-1)).toContain(`rm -rf -- '${daemonDir}'`);

    // Mismatched capture geometry (wrong X display) fails startup and cleans up.
    let mismatchToken = "";
    const mismatchDir = "/tmp/humanish-fast-daemon-Geom9999";
    const mismatchDiag: string[] = [];
    const mismatchSandbox = {
      ...sandbox,
      getHost: (port: number) => `http://127.0.0.1:${port}`,
      files: {
        write: async (target: string, data: string | ArrayBuffer) => {
          if (target === `${mismatchDir}/token`) mismatchToken = decodeFileWrite(data);
        },
      },
      commands: {
        run: async (command: string) => {
          if (command.includes("mktemp -d /tmp/humanish-fast-daemon"))
            return { exitCode: 0, stdout: mismatchDir };
          if (command.includes("DAEMON_READY_FILE=")) {
            const wrongSrv = await startMockDaemonServer(mismatchToken);
            return { exitCode: 0, stdout: `5151 ${wrongSrv.port}\n` };
          }
          return { exitCode: 0, stdout: "" };
        },
      },
    } as unknown as E2BDesktopSandbox;
    const rejected = await startE2BFastDaemon(mismatchSandbox, {
      resolution: [320, 240],
      onDiagnostic: (note) => mismatchDiag.push(note),
    });
    expect(rejected).toBeUndefined();
    expect(mismatchDiag[0]).toContain("did not match verified 320x240");
  });

  it("skips fast daemon cleanly when HUMANISH_E2B_FAST_DAEMON=0", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-fd-route-off-"));
    cleanups.push(() => rm(cwd, { recursive: true, force: true }));
    const commandRuns: string[] = [];
    const vnc = x11vncRemote();
    const fakeSandbox = {
      sandboxId: "fake-sbx-route-off",
      getInfo: async () => ({ cpuCount: 8, memoryMB: 8192 }),
      getHost: (port: number) => `${port}-fake-sbx-route-off.e2b.app`,
      commands: {
        run: async (command: string) => {
          commandRuns.push(command);
          if (command.includes("xdpyinfo"))
            return { exitCode: 0, stdout: "dimensions: 1440x950 pixels\n" };
          return vnc(command) ?? { exitCode: 0, stdout: "" };
        },
      },
      files: { write: async () => undefined },
      launch: async () => undefined,
      open: async () => undefined,
      screenshot: async () => solidPng(8, 8, 5, 10, 15),
      wait: async () => undefined,
      stream: {
        getAuthKey: () => "fake-key",
        getUrl: () => "https://stream.invalid/fake-key",
        start: async () => undefined,
      },
    } as unknown as E2BDesktopSandbox;

    const deps = await participantRunDeps(cwd, {
      env: { HUMANISH_E2B_FAST_DAEMON: "0" },
      desktopModule: async () =>
        ({
          Sandbox: { create: async () => fakeSandbox, kill: async () => true },
        }) as unknown as E2BDesktopModule,
    });
    const spec = participantRun({
      id: "participant-1",
      index: 0,
      persona: { id: "tester", traitsApplied: [], promptDigest: "digest" },
      instructions: "Test.",
    });
    const desktop = createE2BParticipantDesktop(spec, deps, []);
    await desktop.prepare();
    await desktop.openSession();
    expect(commandRuns.some((c) => c.includes("humanish-fast-daemon"))).toBe(false);
    await desktop.finalize({ failed: false });
  });
});
