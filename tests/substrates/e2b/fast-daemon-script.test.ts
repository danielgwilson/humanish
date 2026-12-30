// Subprocess tests for the embedded zero-dependency Python 3 fast daemon script: bearer token
// enforcement, strict HTTP/1.1 framing, RFC 6455 masking, token file unlinking, pixel-exact
// lossless PNG parity, Fitts-law short-move timing, and live Xvfb integration verifying real
// post-change pixel freshness, real X11 KeyPress characters, keyboard-state guards, and cancellation.

import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { PNG } from "pngjs";
import { afterEach, describe, expect, it } from "vitest";

import { perceptualSignature } from "../../../src/evidence/frame-signature.js";
import { assertScreenshotEvidence, stripPngMetadataChunks } from "../../../src/evidence/image.js";
import {
  createE2BFastDaemonClient,
  E2BFastDaemonUnsupportedError,
  generateFastDaemonToken,
} from "../../../src/substrates/e2b/fast-daemon.js";
import { FAST_DAEMON_SCRIPT } from "../../../src/substrates/e2b/fast-daemon-script.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

function rawHttpExchange(port: number, rawRequest: string | Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => socket.end(), 1_500);
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = (await readFile(filePath, "utf8")).trim();
      if (content.length > 0) return content;
    } catch {
      // Wait until Python writes the bound port.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

async function sendMaskedWsPointer(port: number, token: string): Promise<string> {
  const wsKey = randomBytes(16).toString("base64");
  const wsPayload = Buffer.from(JSON.stringify({ id: "p1", op: "pointer" }), "utf8");
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = Buffer.from(wsPayload.map((b, i) => b ^ mask[i & 3]!));
  const raw = await rawHttpExchange(
    port,
    Buffer.concat([
      Buffer.from(
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      ),
      Buffer.from([0x81, 0x80 | wsPayload.length]),
      mask,
      masked,
      Buffer.from([0x88, 0x80, 0x01, 0x02, 0x03, 0x04]),
    ]),
  );
  return raw.toString("utf8");
}

function resolveBinary(name: string): string | undefined {
  try {
    const resolved = execFileSync("which", [name], { encoding: "utf8" }).trim();
    return resolved.length > 0 ? resolved : undefined;
  } catch {
    return undefined;
  }
}

async function startXvfbDisplay(
  xvfbBin: string,
): Promise<{ display: string; stop: () => Promise<void> }> {
  for (let num = 91; num <= 120; num += 1) {
    if (existsSync(`/tmp/.X${num}-lock`)) continue;
    const display = `:${num}`;
    const child = spawn(xvfbBin, [display, "-screen", "0", "320x240x24", "-nolisten", "tcp"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      if (existsSync(`/tmp/.X11-unix/X${num}`)) {
        const stop = async () => {
          if (child.exitCode === null) {
            child.kill("SIGTERM");
            await new Promise<void>((resolve) => {
              const t = setTimeout(() => {
                if (child.exitCode === null) child.kill("SIGKILL");
                resolve();
              }, 1_500);
              child.once("exit", () => {
                clearTimeout(t);
                resolve();
              });
            });
          }
        };
        cleanups.push(stop);
        return { display, stop };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  throw new Error("could not allocate an Xvfb display");
}

// Tiny ctypes X11 helper used in live Xvfb tests to paint solid root-sized colors, observe real
// X11 KeyPress/ButtonPress events, and toggle modifier keys without external X11 CLI utilities.
const X11_PROBE_SCRIPT = `import ctypes, json, sys
x11 = ctypes.CDLL("libX11.so.6")
xtst = ctypes.CDLL("libXtst.so.6")
vp, ci, cu, cul, ccp = ctypes.c_void_p, ctypes.c_int, ctypes.c_uint, ctypes.c_ulong, ctypes.c_char_p
class XKeyEvent(ctypes.Structure):
    _fields_ = [("type", ci), ("serial", cul), ("send_event", ci), ("display", vp), ("window", cul),
                ("root", cul), ("subwindow", cul), ("time", cul), ("x", ci), ("y", ci),
                ("x_root", ci), ("y_root", ci), ("state", cu), ("keycode", cu), ("same_screen", ci)]
class XEvent(ctypes.Union):
    _fields_ = [("type", ci), ("xkey", XKeyEvent), ("pad", ctypes.c_long * 24)]
x11.XOpenDisplay.argtypes, x11.XOpenDisplay.restype = [ccp], vp
x11.XDefaultScreen.argtypes, x11.XDefaultScreen.restype = [vp], ci
x11.XDefaultRootWindow.argtypes, x11.XDefaultRootWindow.restype = [vp], cul
x11.XCreateSimpleWindow.argtypes, x11.XCreateSimpleWindow.restype = [vp, cul, ci, ci, cu, cu, cu, cul, cul], cul
x11.XSelectInput.argtypes = [vp, cul, ctypes.c_long]
x11.XMapRaised.argtypes = [vp, cul]
x11.XSetInputFocus.argtypes = [vp, cul, ci, cul]
x11.XSetWindowBackground.argtypes = [vp, cul, cul]
x11.XClearWindow.argtypes = [vp, cul]
x11.XSync.argtypes = [vp, ci]
x11.XPending.argtypes, x11.XPending.restype = [vp], ci
x11.XNextEvent.argtypes = [vp, ctypes.POINTER(XEvent)]
x11.XLookupKeysym.argtypes, x11.XLookupKeysym.restype = [ctypes.POINTER(XKeyEvent), ci], cul
x11.XKeysymToString.argtypes, x11.XKeysymToString.restype = [cul], ccp
x11.XStringToKeysym.argtypes, x11.XStringToKeysym.restype = [ccp], cul
x11.XKeysymToKeycode.argtypes, x11.XKeysymToKeycode.restype = [vp, cul], ctypes.c_ubyte
xtst.XTestFakeKeyEvent.argtypes = [vp, cu, ci, cul]

dpy = x11.XOpenDisplay(sys.argv[1].encode("utf-8"))
root = x11.XDefaultRootWindow(dpy)
win = x11.XCreateSimpleWindow(dpy, root, 0, 0, 320, 240, 0, 0, 0)
x11.XSelectInput(dpy, win, (1 << 0) | (1 << 2) | (1 << 6))
x11.XMapRaised(dpy, win)
x11.XSync(dpy, 0)
x11.XSetInputFocus(dpy, win, 1, 0)
x11.XSync(dpy, 0)
print("ready", flush=True)

for raw in sys.stdin:
    parts = raw.strip().split()
    if not parts:
        continue
    cmd = parts[0]
    if cmd == "fill":
        r, g, b = int(parts[1]), int(parts[2]), int(parts[3])
        x11.XSetWindowBackground(dpy, win, (r << 16) | (g << 8) | b)
        x11.XClearWindow(dpy, win)
        x11.XSync(dpy, 0)
        print("ok", flush=True)
    elif cmd == "drain":
        x11.XSync(dpy, 0)
        keys, buttons, motions = [], 0, 0
        ev = XEvent()
        while x11.XPending(dpy) > 0:
            x11.XNextEvent(dpy, ctypes.byref(ev))
            if ev.type == 2:
                idx = 1 if (ev.xkey.state & 1) else 0
                ks = x11.XLookupKeysym(ctypes.byref(ev.xkey), idx)
                name = x11.XKeysymToString(ks)
                keys.append(name.decode("ascii") if name else "")
            elif ev.type == 4:
                buttons += 1
            elif ev.type == 6:
                motions += 1
        print(json.dumps({"keys": keys, "buttons": buttons, "motions": motions}), flush=True)
    elif cmd == "hold":
        ks = x11.XStringToKeysym(parts[1].encode("ascii"))
        kc = int(x11.XKeysymToKeycode(dpy, ks))
        xtst.XTestFakeKeyEvent(dpy, kc, int(parts[2]), 0)
        x11.XSync(dpy, 0)
        print("ok", flush=True)
    elif cmd == "tap":
        ks = x11.XStringToKeysym(parts[1].encode("ascii"))
        kc = int(x11.XKeysymToKeycode(dpy, ks))
        xtst.XTestFakeKeyEvent(dpy, kc, 1, 0)
        xtst.XTestFakeKeyEvent(dpy, kc, 0, 0)
        x11.XSync(dpy, 0)
        print("ok", flush=True)
`;

async function startX11Probe(display: string): Promise<{
  send: (cmd: string) => Promise<string>;
}> {
  const child = spawn("python3", ["-c", X11_PROBE_SCRIPT, display], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  cleanups.push(async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
  });
  const rl = readline.createInterface({ input: child.stdout });
  const lines: string[] = [];
  let waiter: ((line: string) => void) | undefined;
  rl.on("line", (line) => {
    if (waiter !== undefined) {
      const fn = waiter;
      waiter = undefined;
      fn(line);
    } else {
      lines.push(line);
    }
  });
  const nextLine = (): Promise<string> =>
    lines.length > 0
      ? Promise.resolve(lines.shift()!)
      : new Promise((resolve) => {
          waiter = resolve;
        });
  expect(await nextLine()).toBe("ready");
  return {
    send: async (cmd: string) => {
      child.stdin.write(`${cmd}\n`);
      return nextLine();
    },
  };
}

describe("E2B fast daemon bearer token, HTTP/1.1 framing and RFC 6455 security", () => {
  it("generates distinct 32-byte tokens and refuses to start with a short token", async () => {
    const a = generateFastDaemonToken();
    const b = generateFastDaemonToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);

    const dir = await mkdtemp(path.join(os.tmpdir(), "humanish-fd-notok-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const scriptPath = path.join(dir, "daemon.py");
    await writeFile(scriptPath, FAST_DAEMON_SCRIPT, "utf8");

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn("python3", [scriptPath], {
        env: { ...process.env, DAEMON_HOST: "127.0.0.1", DAEMON_PORT: "0", DAEMON_TOKEN: "short" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.on("error", reject);
      child.on("exit", (code) => resolve(code));
    });
    expect(exitCode).toBe(1);
  });

  it("unlinks token file, enforces Bearer auth, strict HTTP/1.1 framing, masked WebSocket frames, and shuts down", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "humanish-fd-py-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const scriptPath = path.join(dir, "daemon.py");
    const tokenPath = path.join(dir, "token");
    const readyPath = path.join(dir, "ready");
    const token = generateFastDaemonToken();
    await writeFile(scriptPath, FAST_DAEMON_SCRIPT, "utf8");
    await writeFile(tokenPath, token, { mode: 0o600 });

    const child: ChildProcess = spawn("python3", [scriptPath], {
      env: {
        ...process.env,
        X11_DISPLAY: ":199",
        DAEMON_HOST: "127.0.0.1",
        DAEMON_PORT: "0",
        DAEMON_TOKEN_FILE: tokenPath,
        DAEMON_READY_FILE: readyPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanups.push(async () => {
      if (child.exitCode === null) child.kill("SIGTERM");
    });

    const port = Number(await waitForFile(readyPath));
    expect(Number.isSafeInteger(port) && port > 0).toBe(true);
    await expect(stat(tokenPath)).rejects.toMatchObject({ code: "ENOENT" });

    const baseUrl = `http://127.0.0.1:${port}`;
    for (const [url, headers] of [
      [`${baseUrl}/health`, {}],
      [`${baseUrl}/health?token=${token}`, {}],
      [`${baseUrl}/pointer`, { Authorization: "Bearer wrong-token" }],
    ] as const) {
      const res = await fetch(url, { headers });
      expect(res.status).toBe(401);
      expect(res.headers.get("connection")?.toLowerCase()).toBe("close");
    }

    // Non-ASCII auth, Transfer-Encoding, duplicate Content-Length, and GET with body all close.
    const authHdr = `Authorization: Bearer ${token}`;
    for (const [raw, expectedStatus] of [
      [
        `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer caf\xe9\r\n\r\n`,
        "HTTP/1.1 401",
      ],
      [
        `POST /click HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${authHdr}\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
        "HTTP/1.1 400",
      ],
      [
        `POST /click HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${authHdr}\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}`,
        "HTTP/1.1 400",
      ],
      [
        `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${authHdr}\r\nContent-Length: 2\r\n\r\n{}`,
        "HTTP/1.1 400",
      ],
    ] as const) {
      const resp = (await rawHttpExchange(port, raw)).toString("latin1");
      expect(resp).toContain(expectedStatus);
      expect(resp.toLowerCase()).toContain("connection: close");
    }

    // RFC 6455: unauth WebSocket rejected; authenticated WebSocket upgrades and rejects unmasked client frames (1002).
    const wsKey = randomBytes(16).toString("base64");
    const unauthWs = (
      await rawHttpExchange(
        port,
        `GET /ws?token=${token} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      )
    ).toString("latin1");
    expect(unauthWs).toContain("HTTP/1.1 401");

    const expectedAccept = createHash("sha1")
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    const unmaskedTextFrame = Buffer.concat([Buffer.from([0x81, 0x02]), Buffer.from("{}")]);
    const wsRaw = await rawHttpExchange(
      port,
      Buffer.concat([
        Buffer.from(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${authHdr}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        ),
        unmaskedTextFrame,
      ]),
    );
    expect(wsRaw.toString("latin1")).toContain("HTTP/1.1 101 Switching Protocols");
    expect(wsRaw.toString("latin1")).toContain(`Sec-WebSocket-Accept: ${expectedAccept}`);
    // Server replies with RFC 6455 Close frame (0x88, len 2, code 1002 = 0x03ea).
    expect(wsRaw.includes(Buffer.from([0x88, 0x02, 0x03, 0xea]))).toBe(true);

    const client = createE2BFastDaemonClient({ baseUrl, token });
    expect((await client.health()).ok).toBe(true);
    await client.close();
    const exited = await new Promise<number | null>((resolve) => {
      if (child.exitCode !== null) resolve(child.exitCode);
      else child.once("exit", (code) => resolve(code));
    });
    expect(exited).toBe(0);
  });
});

describe("E2B fast daemon PNG encoding and Fitts-law glide planning", () => {
  it("encodes pixel-exact lossless PNGs and preserves Fitts-law minimum duration on short moves", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "humanish-fd-png-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const scriptPath = path.join(dir, "daemon.py");
    const outPng = path.join(dir, "frame.png");
    const outRaw = path.join(dir, "frame.rgb");
    const outGlide = path.join(dir, "glide.json");
    await writeFile(scriptPath, FAST_DAEMON_SCRIPT, "utf8");

    execFileSync("python3", [
      "-c",
      `import importlib.util, json
spec = importlib.util.spec_from_file_location("fd", ${JSON.stringify(scriptPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
w, h = 64, 48
rgb = bytearray(w * h * 3)
for y in range(h):
    for x in range(w):
        o = (y * w + x) * 3
        rgb[o], rgb[o + 1], rgb[o + 2] = (x * 4) % 256, (y * 5) % 256, (x + y) % 256
open(${JSON.stringify(outRaw)}, "wb").write(rgb)
open(${JSON.stringify(outPng)}, "wb").write(mod.encode_png_rgb24(bytes(rgb), w, h, 1))
long_pts = mod.plan_fitts_glide(10, 20, 610, 420, 16.0, "seed-1")
short_pts = mod.plan_fitts_glide(100, 100, 102, 100, 16.0, "seed-2")
drag_pts = mod.plan_fitts_glide(100, 120, 700, 120, 16.0, "seed-3", True)
open(${JSON.stringify(outGlide)}, "w").write(json.dumps({"long": long_pts, "short": short_pts, "drag": drag_pts}))
`,
    ]);

    const rawRgb = await readFile(outRaw);
    const pngBytes = await readFile(outPng);
    expect(stripPngMetadataChunks(pngBytes).equals(pngBytes)).toBe(true);
    await expect(assertScreenshotEvidence("turn-001.png", pngBytes)).resolves.toBeUndefined();
    const decoded = PNG.sync.read(pngBytes);
    expect([decoded.width, decoded.height]).toEqual([64, 48]);
    for (let i = 0; i < 64 * 48; i += 1) {
      expect(decoded.data[i * 4]).toBe(rawRgb[i * 3]);
      expect(decoded.data[i * 4 + 1]).toBe(rawRgb[i * 3 + 1]);
      expect(decoded.data[i * 4 + 2]).toBe(rawRgb[i * 3 + 2]);
      expect(decoded.data[i * 4 + 3]).toBe(255);
    }
    expect(perceptualSignature(pngBytes)).not.toBe("unreadable");

    const glides = JSON.parse(await readFile(outGlide, "utf8")) as {
      long: Array<[number, number, number]>;
      short: Array<[number, number, number]>;
      drag: Array<[number, number, number]>;
    };
    expect(glides.long.length).toBeGreaterThanOrEqual(5);
    expect(glides.long.at(-1)?.slice(0, 2)).toEqual([610, 420]);
    expect(glides.short.at(-1)?.slice(0, 2)).toEqual([102, 100]);
    expect(glides.short.reduce((acc, [, , w]) => acc + w, 0)).toBeGreaterThanOrEqual(119);
    // Drag trajectory stays faithfully on the requested straight line (no random lateral bow).
    expect(glides.drag.length).toBeGreaterThanOrEqual(5);
    expect(glides.drag.every(([, y]) => y === 120)).toBe(true);
  });
});

const xvfbBinary = process.platform === "linux" ? resolveBinary("Xvfb") : undefined;

describe.runIf(xvfbBinary !== undefined)(
  "E2B fast daemon live Xvfb freshness and X11 input",
  () => {
    it("captures 100% fresh post-change pixels, verifies real KeyPress chars, keyboard-state guards, and cancellation", async () => {
      const xvfb = await startXvfbDisplay(xvfbBinary!);
      const probe = await startX11Probe(xvfb.display);
      const dir = await mkdtemp(path.join(os.tmpdir(), "humanish-fd-xvfb-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      const scriptPath = path.join(dir, "daemon.py");
      const tokenPath = path.join(dir, "token");
      const readyPath = path.join(dir, "ready");
      const token = generateFastDaemonToken();
      await writeFile(scriptPath, FAST_DAEMON_SCRIPT, "utf8");
      await writeFile(tokenPath, token, { mode: 0o600 });

      const child = spawn("python3", [scriptPath], {
        env: {
          ...process.env,
          X11_DISPLAY: xvfb.display,
          DAEMON_HOST: "127.0.0.1",
          DAEMON_PORT: "0",
          DAEMON_TOKEN_FILE: tokenPath,
          DAEMON_READY_FILE: readyPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      cleanups.push(async () => {
        if (child.exitCode === null) child.kill("SIGTERM");
      });

      const port = Number(await waitForFile(readyPath));
      const client = createE2BFastDaemonClient({ baseUrl: `http://127.0.0.1:${port}`, token });
      cleanups.push(() => client.close());

      const health = await client.health();
      expect(health).toMatchObject({
        ok: true,
        captureReady: true,
        inputMode: "xtest-ctypes",
        width: 320,
        height: 240,
      });

      // 1. Synchronous pixel-freshness proof across 5 consecutive immediate screen changes
      // (pointer parked at 20,20 so XFixes cursor stays away from the center probe pixel 160,120).
      await client.move(20, 20, { glide: false });
      for (const [r, g, b] of [
        [220, 20, 20],
        [20, 210, 30],
        [20, 40, 230],
        [230, 220, 20],
        [200, 30, 210],
      ] as const) {
        expect(await probe.send(`fill ${r} ${g} ${b}`)).toBe("ok");
        const png = await client.capturePng({ fresh: true });
        await expect(assertScreenshotEvidence("fresh.png", png)).resolves.toBeUndefined();
        const decoded = PNG.sync.read(png);
        const o = (120 * 320 + 160) * 4;
        expect([decoded.data[o], decoded.data[o + 1], decoded.data[o + 2]]).toEqual([r, g, b]);
      }

      // Verify XFixes cursor compositing renders the moved pointer onto the captured frame.
      const beforeCursorMove = await client.capturePng({ fresh: true });
      await client.move(160, 120, { glide: false });
      const afterCursorMove = await client.capturePng({ fresh: true });
      expect(Buffer.compare(beforeCursorMove, afterCursorMove)).not.toBe(0);

      // Stationary mouse_down + mouse_up at identical coordinates must emit zero MotionNotify events.
      await client.button({ action: "down", x: 160, y: 120 });
      await probe.send("drain");
      await client.button({ action: "up", x: 160, y: 120 });
      const releaseEv = JSON.parse(await probe.send("drain")) as { motions: number };
      expect(releaseEv.motions).toBe(0);

      // 2. Real XTest glide + pointer round-trip and exact X11 KeyPress character verification.
      await client.move(20, 20, { glide: false });
      const tGlide = Date.now();
      await client.click({ x: 260, y: 180, glide: true });
      expect(Date.now() - tGlide).toBeGreaterThanOrEqual(100);
      expect(await client.readPointer()).toEqual({ x: 260, y: 180 });
      await probe.send("drain");

      await client.typeText("Ab!?", { delayMs: 25, jitterMs: 0 });
      const typed = JSON.parse(await probe.send("drain")) as { keys: string[] };
      expect(typed.keys.filter((k) => k !== "Shift_L")).toEqual(["A", "b", "exclam", "question"]);

      // 3. Keyboard-state guards: held Shift & Caps Lock reject cleanly without altering Shift; Num Lock succeeds; KP_7 delegates.
      await probe.send("hold Shift_L 1");
      await expect(client.typeText("aA")).rejects.toBeInstanceOf(E2BFastDaemonUnsupportedError);
      // Shift_L is still held, so both typing and clear_modifiers keypress delegate cleanly.
      await expect(client.typeText("a")).rejects.toBeInstanceOf(E2BFastDaemonUnsupportedError);
      await expect(client.key({ chord: "a", clearModifiers: true })).rejects.toBeInstanceOf(
        E2BFastDaemonUnsupportedError,
      );
      await probe.send("hold Shift_L 0");

      await probe.send("tap Caps_Lock");
      await expect(client.typeText("ab")).rejects.toBeInstanceOf(E2BFastDaemonUnsupportedError);
      await expect(client.key({ chord: "a", clearModifiers: true })).rejects.toBeInstanceOf(
        E2BFastDaemonUnsupportedError,
      );
      await probe.send("tap Caps_Lock");
      const wsReply = await sendMaskedWsPointer(port, token);
      expect(wsReply).toContain('"id": "p1"');
      expect(wsReply).toContain('"ok": true');

      await probe.send("tap Num_Lock");
      await probe.send("drain");
      await client.typeText("xy", { delayMs: 10, jitterMs: 0 });
      const withNumLock = JSON.parse(await probe.send("drain")) as { keys: string[] };
      expect(withNumLock.keys).toEqual(["x", "y"]);
      await probe.send("tap Num_Lock");

      await expect(client.key({ chord: "KP_7" })).rejects.toBeInstanceOf(
        E2BFastDaemonUnsupportedError,
      );
      await expect(client.key({ chord: "ctrl+less" })).rejects.toBeInstanceOf(
        E2BFastDaemonUnsupportedError,
      );
      await expect(client.key({ chord: "ctrl+shift+less" })).rejects.toBeInstanceOf(
        E2BFastDaemonUnsupportedError,
      );
      await expect(client.typeText("café 🚀")).rejects.toBeInstanceOf(
        E2BFastDaemonUnsupportedError,
      );

      // 4. Cooperative cancellation interrupts both long typing and non-glide triple-click.
      const typeAbort = new AbortController();
      const tCancel0 = Date.now();
      const pendingType = client.typeText("abcdefghijklmnopqrstuvwxyz0123456789", {
        delayMs: 120,
        jitterMs: 0,
        signal: typeAbort.signal,
      });
      setTimeout(() => typeAbort.abort(), 120);
      await expect(pendingType).rejects.toMatchObject({ name: "AbortError" });
      await client.move(160, 120, { glide: false });
      expect(Date.now() - tCancel0).toBeLessThan(1_500);

      await probe.send("drain");
      const clickAbort = new AbortController();
      const pendingClick = client.click({
        x: 160,
        y: 120,
        count: 3,
        delayMs: 150,
        glide: false,
        signal: clickAbort.signal,
      });
      setTimeout(() => clickAbort.abort(), 50);
      await expect(pendingClick).rejects.toMatchObject({ name: "AbortError" });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const clickEvents = JSON.parse(await probe.send("drain")) as { buttons: number };
      expect(clickEvents.buttons).toBeLessThan(3);

      await client.close();
    });
  },
);
