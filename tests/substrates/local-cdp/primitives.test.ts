import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CDPSession } from "playwright-core";
import { describe, expect, it } from "vitest";
import { planPointerGlide } from "../../../src/actors/computer-use/pointer-motion.js";
import {
  defaultChromeUserAgent,
  findLocalBrowser,
  parseChromeMajorVersion,
  resolveCommandInEnvPath,
  sanitizedBrowserEnv,
} from "../../../src/substrates/local-cdp/browser.js";
import {
  isLocalCdpStudy,
  localCdpUnsupportedReason,
} from "../../../src/substrates/local-cdp/config.js";
import {
  removeOwnedUserDataDir,
  withClearedTimeout,
} from "../../../src/substrates/local-cdp/launch.js";
import {
  abortableSleep,
  cdpModifiers,
  dispatchGlidePath,
  dispatchPacedText,
  expandDragPath,
  mouseButtonMask,
  movePointerTo,
  normalizePlaywrightKey,
  pacedCharDelayMs,
  runWithRelease,
} from "../../../src/substrates/local-cdp/pacing.js";
import { startLocalCdpTrustProxy } from "../../../src/substrates/local-cdp/proxy.js";
import {
  isLinkLocalIp,
  isLocalCdpRequestAllowed,
  isLocalCdpRequestAllowedAsync,
  isPrivateOrLoopbackHost,
  isPrivateOrLoopbackIp,
  resolveAllowedLocalCdpDestination,
  validateLocalCdpEntryUrl,
  validateLocalCdpEntryUrlAsync,
} from "../../../src/substrates/local-cdp/trust.js";
import { STUDY_SCHEMA, type StudyConfig } from "../../../src/study/types.js";
import { libraryConfig } from "../../helpers/library-config.js";

describe("local CDP browser discovery, env sanitization and user-agent", () => {
  it("parses Chrome and Chromium major milestones and builds desktop user-agents", () => {
    expect(parseChromeMajorVersion("Google Chrome 149.0.7827.114")).toBe(149);
    expect(parseChromeMajorVersion("Chromium 138.0.7204.92 snap")).toBe(138);
    expect(parseChromeMajorVersion("unknown")).toBeUndefined();
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const ua = defaultChromeUserAgent(149, platform);
      expect(ua).toContain("Chrome/149.0.0.0");
      expect(ua).toContain("Safari/537.36");
      expect(ua).not.toContain("HeadlessChrome");
    }
  });

  it("strips provider keys and unrelated credentials from browser subprocess environments", () => {
    const clean = sanitizedBrowserEnv({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      LANG: "en_US.UTF-8",
      LC_ALL: "C.UTF-8",
      XDG_CONFIG_HOME: "/tmp/xdg",
      OPENAI_API_KEY: "sk-secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      E2B_API_KEY: "e2b-secret",
      GITHUB_TOKEN: "ghp_secret",
    });
    expect(clean).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      LANG: "en_US.UTF-8",
      LC_ALL: "C.UTF-8",
      XDG_CONFIG_HOME: "/tmp/xdg",
    });
  });

  it("resolves binaries from search path, enforces browser family and strips secrets during probe", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "humanish-cdp-bin-"));
    try {
      const envDump = path.join(dir, "probe-env.txt");
      const chromeShim = path.join(dir, "google-chrome");
      const chromiumShim = path.join(dir, "chromium");
      const nonExec = path.join(dir, "not-exec");
      await writeFile(
        chromeShim,
        `#!/bin/sh\nprintf '%s' "$OPENAI_API_KEY$E2B_API_KEY" > "${envDump}"\necho 'Google Chrome 149.0.7827.114'\n`,
        "utf8",
      );
      await writeFile(chromiumShim, "#!/bin/sh\necho 'Chromium 138.0.7204.92'\n", "utf8");
      await writeFile(nonExec, "#!/bin/sh\necho nope\n", "utf8");
      await chmod(chromeShim, 0o755);
      await chmod(chromiumShim, 0o755);
      await chmod(nonExec, 0o644);

      const customEnv = {
        PATH: dir,
        OPENAI_API_KEY: "sk-must-not-leak",
        E2B_API_KEY: "e2b-must-not-leak",
      };
      expect(resolveCommandInEnvPath("google-chrome", customEnv, "linux")).toBe(chromeShim);
      expect(resolveCommandInEnvPath("not-exec", customEnv, "linux")).toBeNull();
      expect(resolveCommandInEnvPath("missing-bin", customEnv, "linux")).toBeNull();

      const foundChrome = await findLocalBrowser(customEnv, "chrome", "linux");
      expect(foundChrome?.familyLabel).toBe("chrome");
      expect(foundChrome?.majorVersion).toBe(149);
      expect(await readFile(envDump, "utf8")).toBe("");

      const foundChromium = await findLocalBrowser(customEnv, "chromium", "linux");
      expect(foundChromium?.familyLabel).toBe("chromium");
      expect(foundChromium?.majorVersion).toBe(138);
      expect(await findLocalBrowser(customEnv, "firefox", "linux")).toBeNull();

      // An explicit invalid HUMANISH_BROWSER_COMMAND must not silently fall back to the search path.
      expect(
        await findLocalBrowser(
          { ...customEnv, HUMANISH_BROWSER_COMMAND: "/nonexistent/custom-browser" },
          "chrome",
          "linux",
        ),
      ).toBeNull();

      // A parent folder containing "edge" (such as "knowledge") must not mislabel Chrome as Edge.
      const knowledgeDir = path.join(dir, "knowledge");
      await mkdir(knowledgeDir);
      const chromeInKnowledge = path.join(knowledgeDir, "google-chrome");
      await writeFile(chromeInKnowledge, "#!/bin/sh\necho 'Google Chrome 149.0.0.0'\n", "utf8");
      await chmod(chromeInKnowledge, 0o755);
      const probed = await findLocalBrowser(
        { HUMANISH_BROWSER_COMMAND: chromeInKnowledge },
        "chrome",
        "linux",
      );
      expect(probed?.familyLabel).toBe("chrome");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("local CDP pacing primitives, drag interpolation and glide timing", () => {
  it("computes bounded delays, modifier masks, button masks and abortable sleeps", async () => {
    const first = pacedCharDelayMs("a", 0);
    expect(first).toBe(pacedCharDelayMs("a", 0));
    expect(first).toBeGreaterThanOrEqual(24);
    expect(first).toBeLessThanOrEqual(68);
    expect(normalizePlaywrightKey("ctrl")).toBe("Control");
    expect(normalizePlaywrightKey("cmd")).toBe("Meta");
    expect(normalizePlaywrightKey("esc")).toBe("Escape");
    expect(normalizePlaywrightKey("return")).toBe("Enter");
    expect(cdpModifiers(["alt", "ctrl", "cmd", "shift"])).toBe(15);
    expect(mouseButtonMask("left")).toBe(1);
    expect(mouseButtonMask("right")).toBe(2);
    expect(mouseButtonMask("middle")).toBe(4);

    const controller = new AbortController();
    const pending = abortableSleep(5_000, controller.signal);
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");

    // runWithRelease propagates release errors when body succeeded, and keeps primary errors first.
    await expect(
      runWithRelease(
        async () => {},
        async () => {
          throw new Error("release failed");
        },
      ),
    ).rejects.toThrow("release failed");
    await expect(
      runWithRelease(
        async () => {
          throw new Error("primary failed");
        },
        async () => {
          throw new Error("secondary failed");
        },
      ),
    ).rejects.toThrow("primary failed");
  });

  it("normalizes Windows line endings to single Enter sequences in paced and instant mode", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const mockCdp: Pick<CDPSession, "send"> = {
      send: (async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params: params ?? {} });
      }) as CDPSession["send"],
    };
    let keystrokes = 0;
    await dispatchPacedText({
      cdp: mockCdp,
      text: "A\t\r\nb\rc",
      paced: true,
      onKeystroke: () => {
        keystrokes += 1;
      },
    });
    expect(keystrokes).toBe(6);
    expect(
      calls.some(
        (call) =>
          call.method === "Input.dispatchKeyEvent" &&
          call.params.type === "rawKeyDown" &&
          call.params.key === "Shift",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.method === "Input.dispatchKeyEvent" &&
          call.params.type === "rawKeyDown" &&
          call.params.key === "Tab",
      ),
    ).toBe(true);
    expect(
      calls.filter(
        (call) =>
          call.method === "Input.dispatchKeyEvent" &&
          call.params.type === "rawKeyDown" &&
          call.params.key === "Enter",
      ),
    ).toHaveLength(2);

    calls.length = 0;
    await dispatchPacedText({
      cdp: mockCdp,
      text: "line1\r\nline2",
      paced: false,
      onKeystroke: () => {},
    });
    expect(calls).toEqual([{ method: "Input.insertText", params: { text: "line1\nline2" } }]);
  });
});

describe("local CDP drag interpolation and glide timing", () => {
  it("interpolates two-point drags, schedules glide samples on time and routes touch contacts", async () => {
    const expanded = expandDragPath(
      [
        { x: 10, y: 10 },
        { x: 260, y: 180 },
      ],
      "drag-seed",
      true,
    );
    expect(expanded.length).toBeGreaterThanOrEqual(4);
    expect(expanded[0]).toEqual({ x: 10, y: 10 });
    expect(expanded.at(-1)).toEqual({ x: 260, y: 180 });
    // Sparse multi-point paths also interpolate across wide segments.
    const multiExpanded = expandDragPath(
      [
        { x: 0, y: 0 },
        { x: 120, y: 0 },
        { x: 240, y: 120 },
      ],
      "multi-seed",
      true,
    );
    expect(multiExpanded.length).toBeGreaterThanOrEqual(7);
    expect(
      expandDragPath(
        [
          { x: 10, y: 10 },
          { x: 260, y: 180 },
        ],
        "drag-seed",
        false,
      ),
    ).toHaveLength(2);

    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    const mockCdp: Pick<CDPSession, "send"> = {
      send: (async (method: string, params?: Record<string, unknown>) => {
        events.push({ method, params: params ?? {} });
      }) as CDPSession["send"],
    };

    const expectedDuration = planPointerGlide(
      { x: 10, y: 10 },
      { x: 250, y: 190 },
      "g-seed",
    ).durationMs;
    const started = performance.now();
    await movePointerTo({
      cdp: mockCdp,
      current: { x: 10, y: 10 },
      target: { x: 250, y: 190 },
      viewport: { width: 800, height: 600 },
      modifiers: 0,
      buttons: 1,
      glide: true,
      seed: "g-seed",
      onGlideMove: () => {},
    });
    const elapsed = performance.now() - started;
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(
      events.every((ev) => ev.method === "Input.dispatchMouseEvent" && ev.params.buttons === 1),
    ).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(expectedDuration - 25);

    // Held touch contact routes glide samples through touchMove.
    events.length = 0;
    await dispatchGlidePath({
      cdp: mockCdp,
      pathPoints: [
        { x: 20, y: 20 },
        { x: 60, y: 40 },
        { x: 100, y: 60 },
      ],
      stepMs: 12,
      viewport: { width: 414, height: 896 },
      touchContact: true,
      onGlideMove: () => {},
    });
    expect(events).toHaveLength(3);
    expect(
      events.every(
        (ev) => ev.method === "Input.dispatchTouchEvent" && ev.params.type === "touchMove",
      ),
    ).toBe(true);
  });
});

describe("local CDP IPv4/IPv6 classification and synchronous URL fencing", () => {
  it("classifies IPv4, IPv6, IPv4-mapped IPv6, link-local, shared-address and regular DNS names", () => {
    expect(isPrivateOrLoopbackHost("127.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("localhost")).toBe(true);
    expect(isPrivateOrLoopbackHost("[::1]")).toBe(true);
    expect(isPrivateOrLoopbackHost("[::ffff:7f00:1]")).toBe(true);
    expect(isPrivateOrLoopbackHost("[::ffff:127.0.0.1]")).toBe(true);
    expect(isPrivateOrLoopbackHost("[::ffff:a9fe:a9fe]")).toBe(true);
    expect(isPrivateOrLoopbackHost("[fe80::1]")).toBe(true);
    expect(isPrivateOrLoopbackHost("[febf::1]")).toBe(true);
    expect(isPrivateOrLoopbackHost("[fc00::1]")).toBe(true);
    expect(isPrivateOrLoopbackHost("[fd12:3456::1]")).toBe(true);
    expect(isPrivateOrLoopbackHost("[64:ff9b::169.254.169.254]")).toBe(true);
    expect(isPrivateOrLoopbackHost("100.64.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("169.254.169.254")).toBe(true);
    expect(isPrivateOrLoopbackHost("metadata.google.internal")).toBe(true);
    expect(isPrivateOrLoopbackHost("10.0.0.5")).toBe(true);
    expect(isPrivateOrLoopbackHost("172.16.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("192.168.1.10")).toBe(true);

    // Public IPs and regular DNS names starting with fc/fd must not be misclassified.
    expect(isPrivateOrLoopbackHost("example.com")).toBe(false);
    expect(isPrivateOrLoopbackHost("fc-example.com")).toBe(false);
    expect(isPrivateOrLoopbackHost("fdic.gov")).toBe(false);
    expect(isPrivateOrLoopbackHost("100.63.255.254")).toBe(false);
    expect(isPrivateOrLoopbackIp("93.184.216.34")).toBe(false);

    expect(isLinkLocalIp("169.254.169.254")).toBe(true);
    expect(isLinkLocalIp("fe80::1")).toBe(true);
    expect(isLinkLocalIp("febf::1")).toBe(true);
    expect(isLinkLocalIp("::ffff:a9fe:a9fe")).toBe(true);
    expect(isLinkLocalIp("10.0.0.1")).toBe(false);
  });

  it("validates entry URLs and fences loopback, public, and WebSocket origins cleanly", () => {
    expect(() => validateLocalCdpEntryUrl("file:///etc/passwd", false)).toThrow(
      "valid http(s) URL",
    );
    expect(() => validateLocalCdpEntryUrl("http://user:pass@127.0.0.1:3000/", false)).toThrow(
      "embedded credentials",
    );
    expect(() => validateLocalCdpEntryUrl("https://example.com/", false)).toThrow(
      "must be loopback",
    );
    expect(() => validateLocalCdpEntryUrl("http://169.254.169.254/latest/", true)).toThrow(
      "private network",
    );
    expect(() => validateLocalCdpEntryUrl("http://[::ffff:7f00:1]:8080/", true)).toThrow(
      "private network",
    );

    const loopback = validateLocalCdpEntryUrl("http://127.0.0.1:4173/", false, [
      "http://127.0.0.1:9001/",
    ]);
    expect(isLocalCdpRequestAllowed("http://127.0.0.1:4173/app", true, loopback)).toBe(true);
    expect(isLocalCdpRequestAllowed("http://127.0.0.1:9001/inbox", true, loopback)).toBe(true);
    expect(isLocalCdpRequestAllowed("ws://127.0.0.1:4173/live", false, loopback)).toBe(true);
    expect(isLocalCdpRequestAllowed("https://external.example/", true, loopback)).toBe(false);
    expect(isLocalCdpRequestAllowed("file:///etc/hosts", true, loopback)).toBe(false);
    expect(isLocalCdpRequestAllowed("chrome://settings", true, loopback)).toBe(false);

    const hybrid = validateLocalCdpEntryUrl("http://127.0.0.1:4173/", true);
    expect(isLocalCdpRequestAllowed("http://127.0.0.1:4173/app", true, hybrid)).toBe(true);
    expect(isLocalCdpRequestAllowed("https://fc-example.com/start", true, hybrid)).toBe(true);
    expect(isLocalCdpRequestAllowed("http://127.0.0.1:8080/admin", true, hybrid)).toBe(false);
    expect(isLocalCdpRequestAllowed("ws://127.0.0.1:8080/ws", false, hybrid)).toBe(false);
  });
});

describe("local CDP async DNS trust, loopback proxy and teardown ownership", () => {
  it("refuses unresolved, empty, or private DNS answers including rebinding on public appOrigin", async () => {
    await expect(
      validateLocalCdpEntryUrlAsync("https://nxdomain.example/", true, [], async () => {
        throw new Error("ENOTFOUND");
      }),
    ).rejects.toThrow("could not be resolved");
    await expect(
      validateLocalCdpEntryUrlAsync("https://empty.example/", true, [], async () => []),
    ).rejects.toThrow("returned no DNS addresses");
    await expect(
      validateLocalCdpEntryUrlAsync("https://rebind.example/", true, [], async () => ["127.0.0.1"]),
    ).rejects.toThrow("resolves to a loopback");

    const boundary = await validateLocalCdpEntryUrlAsync(
      "https://app.example/",
      true,
      [],
      async () => ["93.184.216.34"],
    );
    // Even the public appOrigin itself must fail closed if DNS rebinds to loopback.
    expect(
      await resolveAllowedLocalCdpDestination(
        "https://app.example/dashboard",
        true,
        boundary,
        async () => ["93.184.216.34"],
      ),
    ).toEqual({ allowed: true, host: "app.example", ips: ["93.184.216.34"], port: 443 });
    expect(
      await isLocalCdpRequestAllowedAsync(
        "https://app.example/dashboard",
        true,
        boundary,
        async () => ["127.0.0.1"],
      ),
    ).toBe(false);
    expect(
      await isLocalCdpRequestAllowedAsync("wss://app.example/ws", false, boundary, async () => [
        "::ffff:a9fe:a9fe",
      ]),
    ).toBe(false);
  });

  it("enforces DNS-bound destinations inside the loopback trust proxy with zero upstream leaks", async () => {
    let secretHits = 0;
    const secretServer = createServer((_req, res) => {
      secretHits += 1;
      res.writeHead(200);
      res.end("secret");
    });
    await new Promise<void>((resolve) => secretServer.listen(0, "127.0.0.1", resolve));
    const secretPort = (secretServer.address() as AddressInfo).port;
    const boundary = validateLocalCdpEntryUrl("http://127.0.0.1:4173/", true);
    const proxy = await startLocalCdpTrustProxy(boundary, async () => ["127.0.0.1"]);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: proxy.port,
            method: "GET",
            path: `http://rebind.example:${secretPort}/secret`,
            headers: { host: `rebind.example:${secretPort}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(status).toBe(403);
      expect(secretHits).toBe(0);
    } finally {
      await proxy.close();
      secretServer.closeAllConnections();
      await new Promise<void>((resolve) => secretServer.close(() => resolve()));
    }
  });
});

describe("local CDP proxy fallback, streaming teardown and ownership", () => {
  it("falls back across validated localhost IPs and terminates streaming or interrupted HTTP upstreams", async () => {
    let streamClosedOnServer = false;
    const appServer = createServer((req, res) => {
      if (req.url === "/echo-post" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const buf = Buffer.concat(chunks);
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(String(buf.length));
        });
        return;
      }
      if (req.url === "/ok") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("hello");
        return;
      }
      if (req.url === "/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: open\n\n");
        res.on("close", () => {
          streamClosedOnServer = true;
        });
        return;
      }
      res.writeHead(200, { "content-length": "100" });
      res.write("partial");
      res.socket?.destroy();
    });
    await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", resolve));
    const port = (appServer.address() as AddressInfo).port;
    const boundary = validateLocalCdpEntryUrl(`http://localhost:${port}/`, false);
    const proxy = await startLocalCdpTrustProxy(boundary, async () => ["::1", "127.0.0.1"]);
    try {
      // First IP (::1) refuses connection; proxy falls back to validated 127.0.0.1.
      const okBody = await new Promise<string>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: proxy.port,
            method: "GET",
            path: `http://localhost:${port}/ok`,
            headers: { host: `localhost:${port}` },
          },
          (res) => {
            let data = "";
            res.on("data", (chunk: Buffer) => {
              data += chunk.toString("utf8");
            });
            res.on("end", () => resolve(data));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(okBody).toBe("hello");

      // Large (>256 KB) POST upload through multi-IP localhost streams cleanly without truncation.
      const payload = Buffer.alloc(320 * 1024, 0x61);
      const echoedBytes = await new Promise<string>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: proxy.port,
            method: "POST",
            path: `http://localhost:${port}/echo-post`,
            headers: {
              host: `localhost:${port}`,
              "content-length": String(payload.length),
            },
          },
          (res) => {
            let data = "";
            res.on("data", (chunk: Buffer) => {
              data += chunk.toString("utf8");
            });
            res.on("end", () => resolve(data));
          },
        );
        req.on("error", reject);
        req.end(payload);
      });
      expect(echoedBytes).toBe(String(payload.length));

      // Early client socket reset during tunnel lookup must not cause an uncaught exception.
      const rawClient = netConnect({ host: "127.0.0.1", port: proxy.port });
      await new Promise<void>((resolve) => rawClient.once("connect", resolve));
      rawClient.write(`CONNECT localhost:${port} HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`);
      rawClient.destroy();
      await new Promise((resolve) => setTimeout(resolve, 40));

      // In loopback-only mode, tunnels to public HTTPS hosts are refused with 403.
      const publicConnectStatus = await new Promise<string>((resolve) => {
        const client = netConnect({ host: "127.0.0.1", port: proxy.port });
        let buf = "";
        client.once("connect", () => {
          client.write("CONNECT public.example:443 HTTP/1.1\r\nHost: public.example:443\r\n\r\n");
        });
        client.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          if (buf.includes("\r\n")) {
            client.destroy();
            resolve(buf.split("\r\n")[0] ?? "");
          }
        });
        client.on("error", () => resolve("error"));
      });
      expect(publicConnectStatus).toContain("403");

      // Interrupted upstream response terminates downstream instead of hanging.
      const interrupted = await new Promise<string>((resolve) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: proxy.port,
            method: "GET",
            path: `http://localhost:${port}/cut`,
            headers: { host: `localhost:${port}` },
          },
          (res) => {
            res.on("error", () => resolve("error"));
            res.on("close", () => resolve("closed"));
            res.resume();
          },
        );
        req.on("error", () => resolve("req-error"));
        req.end();
      });
      expect(["error", "closed", "req-error"]).toContain(interrupted);

      // Open streaming HTTP response is aborted when proxy closes.
      const streamReq = httpRequest({
        host: "127.0.0.1",
        port: proxy.port,
        method: "GET",
        path: `http://localhost:${port}/stream`,
        headers: { host: `localhost:${port}` },
      });
      await new Promise<void>((resolve, reject) => {
        streamReq.once("response", (res) => {
          res.once("data", () => resolve());
          res.on("error", () => {});
        });
        streamReq.on("error", reject);
        streamReq.end();
      });
      streamReq.on("error", () => {});
      await proxy.close();
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(streamClosedOnServer).toBe(true);
    } finally {
      await proxy.close();
      appServer.closeAllConnections();
      await new Promise<void>((resolve) => appServer.close(() => resolve()));
    }
  });
});

describe("local CDP teardown ownership and study config limits", () => {
  it("clears timeout timers, checks profile inode ownership and validates study config limits", async () => {
    await expect(withClearedTimeout(Promise.resolve(42), 5_000, "nope")).resolves.toBe(42);
    await expect(
      withClearedTimeout(new Promise(() => {}), 20, "timed out cleanly"),
    ).rejects.toThrow("timed out cleanly");

    const parent = await mkdtemp(path.join(tmpdir(), "humanish-cdp-own-"));
    try {
      const owned = path.join(parent, "profile-a");
      const other = path.join(parent, "other-dir");
      await mkdir(owned);
      await mkdir(other);
      const stat = await lstat(owned);
      expect(
        await removeOwnedUserDataDir(owned, { dev: stat.dev, ino: stat.ino }, Date.now() + 1_000),
      ).toBe(true);
      await symlink(other, owned);
      expect(
        await removeOwnedUserDataDir(owned, { dev: stat.dev, ino: stat.ino }, Date.now() + 1_000),
      ).toBe(false);
      await expect(lstat(other)).resolves.toBeDefined();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }

    const baseStudy = (overrides: Record<string, unknown> = {}): StudyConfig =>
      libraryConfig({
        schema: STUDY_SCHEMA,
        id: "cdp-config",
        route: "computer-use",
        mode: "live",
        subject: { source: "app-url", appUrl: "http://127.0.0.1:4173/" },
        actor: { type: "computer-use", mission: "Verify local CDP." },
        execution: { target: "local-cdp" },
        ...overrides,
      });
    expect(isLocalCdpStudy(baseStudy())).toBe(true);
    expect(localCdpUnsupportedReason(baseStudy())).toBeUndefined();
    expect(
      localCdpUnsupportedReason(
        baseStudy({ execution: { target: "local-cdp", desktop: { browser: "firefox" } } }),
      ),
    ).toContain("Chrome or Chromium");
    expect(
      localCdpUnsupportedReason(
        baseStudy({ comms: { email: { kind: "real", connection: "mail-conn" } } }),
      ),
    ).toContain("Real email receiving");
  });
});
