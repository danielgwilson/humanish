import { describe, expect, it } from "vitest";
import {
  defaultChromeUserAgent,
  parseChromeMajorVersion,
} from "../../../src/substrates/local-cdp/browser.js";
import {
  isLocalCdpStudy,
  localCdpUnsupportedReason,
} from "../../../src/substrates/local-cdp/config.js";
import {
  isLocalCdpRequestAllowed,
  isPrivateOrLoopbackHost,
  validateLocalCdpEntryUrl,
} from "../../../src/substrates/local-cdp/launch.js";
import {
  abortableSleep,
  cdpModifiers,
  normalizePlaywrightKey,
  pacedCharDelayMs,
} from "../../../src/substrates/local-cdp/pacing.js";
import { STUDY_SCHEMA, type StudyConfig } from "../../../src/study/types.js";
import { libraryConfig } from "../../helpers/library-config.js";

describe("local CDP browser user-agent and version parsing", () => {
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
});

describe("local CDP pacing primitives", () => {
  it("computes bounded deterministic per-character delays", () => {
    const first = pacedCharDelayMs("a", 0);
    expect(first).toBe(pacedCharDelayMs("a", 0));
    expect(first).toBeGreaterThanOrEqual(24);
    expect(first).toBeLessThanOrEqual(68);
    const space = pacedCharDelayMs(" ", 1);
    expect(space).toBeGreaterThanOrEqual(24);
    expect(space).toBeLessThanOrEqual(68);
  });

  it("normalizes modifier names and computes CDP modifier bitmasks", () => {
    expect(normalizePlaywrightKey("ctrl")).toBe("Control");
    expect(normalizePlaywrightKey("cmd")).toBe("Meta");
    expect(normalizePlaywrightKey("esc")).toBe("Escape");
    expect(normalizePlaywrightKey("return")).toBe("Enter");
    expect(cdpModifiers(["alt", "ctrl", "cmd", "shift"])).toBe(15);
    expect(cdpModifiers(undefined)).toBe(0);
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
});

describe("local CDP browser-trust URL boundary", () => {
  it("classifies loopback, private network and metadata hosts", () => {
    expect(isPrivateOrLoopbackHost("127.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("localhost")).toBe(true);
    expect(isPrivateOrLoopbackHost("[::1]")).toBe(true);
    expect(isPrivateOrLoopbackHost("169.254.169.254")).toBe(true);
    expect(isPrivateOrLoopbackHost("metadata.google.internal")).toBe(true);
    expect(isPrivateOrLoopbackHost("10.0.0.5")).toBe(true);
    expect(isPrivateOrLoopbackHost("172.16.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("192.168.1.10")).toBe(true);
    expect(isPrivateOrLoopbackHost("example.com")).toBe(false);
  });

  it("validates entry URLs against loopback default and credential rules", () => {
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

    const loopback = validateLocalCdpEntryUrl("http://127.0.0.1:4173/", false);
    expect(loopback.appIsLoopback).toBe(true);
    expect(loopback.allowPublicTargets).toBe(false);
  });

  it("fences loopback runs to loopback navigations and blocks dangerous schemes", () => {
    const boundary = validateLocalCdpEntryUrl("http://127.0.0.1:4173/", false, [
      "http://127.0.0.1:9001/",
    ]);
    expect(isLocalCdpRequestAllowed("http://127.0.0.1:4173/app", true, boundary)).toBe(true);
    expect(isLocalCdpRequestAllowed("http://127.0.0.1:9001/inbox", true, boundary)).toBe(true);
    expect(isLocalCdpRequestAllowed("http://localhost:4173/page", true, boundary)).toBe(true);
    expect(isLocalCdpRequestAllowed("https://external.example/", true, boundary)).toBe(false);
    expect(isLocalCdpRequestAllowed("http://169.254.169.254/latest/", true, boundary)).toBe(false);
    expect(isLocalCdpRequestAllowed("http://169.254.169.254/latest/", false, boundary)).toBe(false);
    expect(isLocalCdpRequestAllowed("file:///etc/hosts", true, boundary)).toBe(false);
    expect(isLocalCdpRequestAllowed("chrome://settings", true, boundary)).toBe(false);
    expect(isLocalCdpRequestAllowed("data:text/html,<h1>x</h1>", true, boundary)).toBe(false);
    expect(isLocalCdpRequestAllowed("data:image/png;base64,AA==", false, boundary)).toBe(true);
  });

  it("blocks public-target pages from reaching host loopback or private networks", () => {
    const boundary = validateLocalCdpEntryUrl("https://app.example.com/", true, [
      "http://127.0.0.1:9025/",
    ]);
    expect(isLocalCdpRequestAllowed("https://app.example.com/start", true, boundary)).toBe(true);
    expect(isLocalCdpRequestAllowed("https://cdn.example.com/app.js", false, boundary)).toBe(true);
    expect(isLocalCdpRequestAllowed("http://127.0.0.1:9025/inbox", true, boundary)).toBe(true);
    expect(isLocalCdpRequestAllowed("http://127.0.0.1:8080/admin", true, boundary)).toBe(false);
    expect(isLocalCdpRequestAllowed("http://localhost:3000/api", false, boundary)).toBe(false);
    expect(isLocalCdpRequestAllowed("http://192.168.1.1/", false, boundary)).toBe(false);
    expect(isLocalCdpRequestAllowed("http://169.254.169.254/latest/", false, boundary)).toBe(false);
  });
});

describe("local CDP study config detection and validation", () => {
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

  it("identifies local-cdp computer-use studies and accepts valid declarations", () => {
    const study = baseStudy();
    expect(isLocalCdpStudy(study)).toBe(true);
    expect(localCdpUnsupportedReason(study)).toBeUndefined();
  });

  it("refuses Firefox, templates, media, recording and real email on local-cdp", () => {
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
