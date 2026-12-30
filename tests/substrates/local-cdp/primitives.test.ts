import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CDPSession } from "playwright-core";
import { describe, expect, it } from "vitest";
import {
  defaultChromeUserAgent,
  findLocalBrowser,
  parseChromeMajorVersion,
  resolveCommandInEnvPath,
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
  mouseButtonMask,
  movePointerTo,
  normalizePlaywrightKey,
  pacedCharDelayMs,
} from "../../../src/substrates/local-cdp/pacing.js";
import {
  isLinkLocalIp,
  isLocalCdpRequestAllowed,
  isLocalCdpRequestAllowedAsync,
  isPrivateOrLoopbackHost,
  isPrivateOrLoopbackIp,
  validateLocalCdpEntryUrl,
  validateLocalCdpEntryUrlAsync,
} from "../../../src/substrates/local-cdp/trust.js";
import { STUDY_SCHEMA, type StudyConfig } from "../../../src/study/types.js";
import { libraryConfig } from "../../helpers/library-config.js";

describe("local CDP browser discovery, user-agent and version parsing", () => {
  it("parses Chrome and Chromium major milestones from --version output", () => {
    expect(parseChromeMajorVersion("Google Chrome 149.0.7827.114")).toBe(149);
    expect(parseChromeMajorVersion("Chromium 138.0.7204.92 snap")).toBe(138);
    expect(parseChromeMajorVersion("unknown")).toBeUndefined();
  });

  it("builds standard desktop Chrome user-agents without HeadlessChrome", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const ua = defaultChromeUserAgent(149, platform);
      expect(ua).toContain("Chrome/149.0.0.0");
      expect(ua).toContain("Safari/537.36");
      expect(ua).not.toContain("HeadlessChrome");
    }
    expect(defaultChromeUserAgent(140, "darwin")).toContain("Macintosh");
    expect(defaultChromeUserAgent(140, "win32")).toContain("Windows");
    expect(defaultChromeUserAgent(140, "linux")).toContain("Linux");
  });

  it("resolves binaries from the supplied search path and honors requested browser family", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "humanish-cdp-bin-"));
    try {
      const chromeShim = path.join(dir, "google-chrome");
      const chromiumShim = path.join(dir, "chromium");
      const nonExec = path.join(dir, "not-exec");
      await writeFile(chromeShim, "#!/bin/sh\necho 'Google Chrome 149.0.7827.114'\n", "utf8");
      await writeFile(chromiumShim, "#!/bin/sh\necho 'Chromium 138.0.7204.92'\n", "utf8");
      await writeFile(nonExec, "#!/bin/sh\necho nope\n", "utf8");
      await chmod(chromeShim, 0o755);
      await chmod(chromiumShim, 0o755);
      await chmod(nonExec, 0o644);

      const customEnv = { PATH: dir };
      expect(resolveCommandInEnvPath("google-chrome", customEnv, "linux")).toBe(chromeShim);
      expect(resolveCommandInEnvPath("not-exec", customEnv, "linux")).toBeNull();
      expect(resolveCommandInEnvPath("missing-bin", customEnv, "linux")).toBeNull();

      const foundChrome = await findLocalBrowser(customEnv, "chrome", "linux");
      expect(foundChrome?.familyLabel).toBe("chrome");
      expect(foundChrome?.majorVersion).toBe(149);

      const foundChromium = await findLocalBrowser(customEnv, "chromium", "linux");
      expect(foundChromium?.familyLabel).toBe("chromium");
      expect(foundChromium?.majorVersion).toBe(138);

      const chromeOnlyDir = await mkdtemp(path.join(tmpdir(), "humanish-cdp-chrome-only-"));
      try {
        const onlyChrome = path.join(chromeOnlyDir, "google-chrome");
        await writeFile(onlyChrome, "#!/bin/sh\necho 'Google Chrome 149.0.0.0'\n", "utf8");
        await chmod(onlyChrome, 0o755);
        // Requesting firefox always refuses even when Chrome is present.
        expect(await findLocalBrowser({ PATH: chromeOnlyDir }, "firefox", "linux")).toBeNull();
        expect(
          await findLocalBrowser(
            { PATH: chromeOnlyDir, HUMANISH_BROWSER_COMMAND: onlyChrome },
            "chrome",
            "linux",
          ),
        ).toMatchObject({ executablePath: onlyChrome, familyLabel: "chrome", source: "env" });
      } finally {
        await rm(chromeOnlyDir, { recursive: true, force: true });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("local CDP pacing primitives and monotonic scheduling", () => {
  it("computes bounded deterministic per-character delays and modifier/button masks", () => {
    const first = pacedCharDelayMs("a", 0);
    expect(first).toBe(pacedCharDelayMs("a", 0));
    expect(first).toBeGreaterThanOrEqual(24);
    expect(first).toBeLessThanOrEqual(68);
    expect(normalizePlaywrightKey("ctrl")).toBe("Control");
    expect(normalizePlaywrightKey("cmd")).toBe("Meta");
    expect(normalizePlaywrightKey("esc")).toBe("Escape");
    expect(normalizePlaywrightKey("return")).toBe("Enter");
    expect(cdpModifiers(["alt", "ctrl", "cmd", "shift"])).toBe(15);
    expect(cdpModifiers(undefined)).toBe(0);
    expect(mouseButtonMask("left")).toBe(1);
    expect(mouseButtonMask("right")).toBe(2);
    expect(mouseButtonMask("middle")).toBe(4);
  });

  it("aborts sleep promptly when signal fires", async () => {
    const controller = new AbortController();
    const pending = abortableSleep(5_000, controller.signal);
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");

    const preAborted = new AbortController();
    preAborted.abort(new Error("already stopped"));
    await expect(abortableSleep(100, preAborted.signal)).rejects.toThrow("already stopped");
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
      text: "a\r\nb\rc",
      paced: true,
      onKeystroke: () => {
        keystrokes += 1;
      },
    });
    expect(keystrokes).toBe(5);
    const enterDowns = calls.filter(
      (call) =>
        call.method === "Input.dispatchKeyEvent" &&
        call.params.type === "rawKeyDown" &&
        call.params.key === "Enter",
    );
    expect(enterDowns).toHaveLength(2);

    calls.length = 0;
    await dispatchPacedText({
      cdp: mockCdp,
      text: "line1\r\nline2",
      paced: false,
      onKeystroke: () => {
        keystrokes += 1;
      },
    });
    expect(calls).toEqual([{ method: "Input.insertText", params: { text: "line1\nline2" } }]);
  });

  it("forwards pressed buttons and schedules glides against monotonic deadlines", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const slowCdp: Pick<CDPSession, "send"> = {
      send: (async (_method: string, params?: Record<string, unknown>) => {
        sent.push(params ?? {});
        await new Promise((resolve) => setTimeout(resolve, 12));
      }) as CDPSession["send"],
    };

    const started = performance.now();
    await dispatchGlidePath({
      cdp: slowCdp,
      pathPoints: [
        { x: 10, y: 10 },
        { x: 40, y: 20 },
        { x: 70, y: 30 },
        { x: 100, y: 40 },
      ],
      stepMs: 14,
      viewport: { width: 800, height: 600 },
      buttons: 1,
      onGlideMove: () => {},
    });
    const elapsed = performance.now() - started;
    expect(sent).toHaveLength(4);
    expect(sent.every((params) => params.buttons === 1)).toBe(true);
    // Without monotonic deadlines, 4x12ms dispatch + 3x14ms sleep would exceed 90ms;
    // with monotonic deadlines, dispatch latency is absorbed into the 14ms interval.
    expect(elapsed).toBeLessThan(95);

    sent.length = 0;
    await movePointerTo({
      cdp: slowCdp,
      current: { x: 0, y: 0 },
      target: { x: 10, y: 10 },
      viewport: { width: 800, height: 600 },
      modifiers: 2,
      buttons: 1,
      glide: false,
      seed: "short",
      onGlideMove: () => {},
    });
    expect(sent[0]).toMatchObject({ type: "mouseMoved", x: 10, y: 10, modifiers: 2, buttons: 1 });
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
    expect(isPrivateOrLoopbackHost("100.127.255.254")).toBe(true);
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
    expect(isPrivateOrLoopbackHost("100.128.0.1")).toBe(false);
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
    expect(isLocalCdpRequestAllowed("data:text/html,<h1>x</h1>", true, loopback)).toBe(false);
    expect(isLocalCdpRequestAllowed("data:image/png;base64,AA==", false, loopback)).toBe(true);

    // Public targets enabled starting on loopback must not inherit blanket loopback trust.
    const hybrid = validateLocalCdpEntryUrl("http://127.0.0.1:4173/", true);
    expect(isLocalCdpRequestAllowed("http://127.0.0.1:4173/app", true, hybrid)).toBe(true);
    expect(isLocalCdpRequestAllowed("https://fc-example.com/start", true, hybrid)).toBe(true);
    expect(isLocalCdpRequestAllowed("http://127.0.0.1:8080/admin", true, hybrid)).toBe(false);
    expect(isLocalCdpRequestAllowed("http://localhost:3000/api", false, hybrid)).toBe(false);
    expect(isLocalCdpRequestAllowed("ws://127.0.0.1:8080/ws", false, hybrid)).toBe(false);
    expect(isLocalCdpRequestAllowed("http://[::ffff:7f00:1]:8080/", false, hybrid)).toBe(false);
  });
});

describe("local CDP async DNS trust checks, teardown ownership and config validation", () => {
  it("blocks public hostnames resolving or rebinding to private or loopback addresses", async () => {
    await expect(
      validateLocalCdpEntryUrlAsync("https://rebind.example/", true, [], async () => ["127.0.0.1"]),
    ).rejects.toThrow("resolves to a loopback");

    await expect(
      validateLocalCdpEntryUrlAsync("https://mapped.example/", true, [], async () => [
        "::ffff:a9fe:a9fe",
      ]),
    ).rejects.toThrow("resolves to a loopback");

    const boundary = await validateLocalCdpEntryUrlAsync(
      "https://app.example/",
      true,
      [],
      async () => ["93.184.216.34"],
    );
    let lookups = 0;
    const rebindingResolver = async () => {
      lookups += 1;
      return lookups === 1 ? ["93.184.216.34"] : ["127.0.0.1"];
    };
    expect(
      await isLocalCdpRequestAllowedAsync(
        "https://api.example/v1",
        false,
        boundary,
        rebindingResolver,
      ),
    ).toBe(true);
    expect(
      await isLocalCdpRequestAllowedAsync(
        "https://api.example/v1",
        false,
        boundary,
        rebindingResolver,
      ),
    ).toBe(false);
    expect(
      await isLocalCdpRequestAllowedAsync("wss://socket.example/ws", false, boundary, async () => [
        "10.0.0.8",
      ]),
    ).toBe(false);
  });

  it("clears timeout timers and verifies profile directory ownership before recursive deletion", async () => {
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

      // Removing with matching identity succeeds.
      expect(
        await removeOwnedUserDataDir(owned, { dev: stat.dev, ino: stat.ino }, Date.now() + 1_000),
      ).toBe(true);
      // Already removed returns true.
      expect(
        await removeOwnedUserDataDir(owned, { dev: stat.dev, ino: stat.ino }, Date.now() + 1_000),
      ).toBe(true);

      // Replacing the path with a symlink to another directory is refused without touching target.
      await symlink(other, owned);
      expect(
        await removeOwnedUserDataDir(owned, { dev: stat.dev, ino: stat.ino }, Date.now() + 1_000),
      ).toBe(false);
      await expect(lstat(other)).resolves.toBeDefined();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("identifies local-cdp studies and refuses unsupported desktop declarations", () => {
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
        baseStudy({ execution: { target: "local-cdp", desktop: { template: "custom" } } }),
      ),
    ).toContain("E2B desktop image");
    expect(
      localCdpUnsupportedReason(
        baseStudy({
          execution: {
            target: "local-cdp",
            desktop: { media: { camera: { source: "synthetic" } } },
          },
        }),
      ),
    ).toContain("execution.desktop.media");
    expect(
      localCdpUnsupportedReason(
        baseStudy({
          execution: { target: "local-cdp", desktop: { recording: { audio: false } } },
        }),
      ),
    ).toContain("execution.desktop.recording");
    expect(
      localCdpUnsupportedReason(
        baseStudy({ comms: { email: { kind: "real", connection: "mail-conn" } } }),
      ),
    ).toContain("Real email receiving");
  });
});
