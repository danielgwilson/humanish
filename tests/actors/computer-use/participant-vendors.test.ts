import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  PARTICIPANT_VENDORS,
  participantKeys,
} from "../../../src/actors/computer-use/providers.js";
import { probeKeySources } from "../../../src/keys/key-resolution.js";

// The vendor registry: each API participant vendor's key name and the provider it builds.

describe("the participant vendors", () => {
  it("read each vendor's key from its own variable and accept GOOGLE_API_KEY fallback", () => {
    expect(
      participantKeys({
        OPENAI_API_KEY: " sk-openai ",
        ANTHROPIC_API_KEY: "sk-ant-synthetic",
        GEMINI_API_KEY: "AIza-synthetic",
      }),
    ).toEqual({ openai: "sk-openai", anthropic: "sk-ant-synthetic", google: "AIza-synthetic" });
    expect(participantKeys({ GOOGLE_API_KEY: " AIza-fallback " }).google).toBe("AIza-fallback");
    expect(
      participantKeys({ GEMINI_API_KEY: "AIza-primary", GOOGLE_API_KEY: "AIza-fallback" }).google,
    ).toBe("AIza-primary");
  });

  it("build the Anthropic Messages provider for anthropic", () => {
    const provider = PARTICIPANT_VENDORS.anthropic.create({ apiKey: "sk-ant-synthetic" });
    expect(provider).toMatchObject({ id: "anthropic-messages-cu", version: "claude-haiku-5-5" });
  });

  it("build the Google Gemini computer-use provider for google", () => {
    const provider = PARTICIPANT_VENDORS.google.create({ apiKey: "AIza-synthetic" });
    expect(provider).toMatchObject({ id: "google-gemini-cu", version: "gemini-helium" });
  });

  it("refuse OpenAI Fast or Ultrafast mode for Anthropic and Google participants", () => {
    expect(() =>
      PARTICIPANT_VENDORS.anthropic.create({ apiKey: "sk-ant-synthetic", serviceTier: "fast" }),
    ).toThrow(/Fast mode/);
    expect(() =>
      PARTICIPANT_VENDORS.google.create({ apiKey: "AIza-synthetic", serviceTier: "ultrafast" }),
    ).toThrow(/Fast mode or Ultrafast mode/);
  });

  it("reports discovered GOOGLE_API_KEY as satisfying GEMINI_API_KEY in key probes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "humanish-gemini-probe-"));
    try {
      mkdirSync(join(dir, ".humanish", "local"), { recursive: true });
      writeFileSync(
        join(dir, ".humanish", "local", "provider.env"),
        "GOOGLE_API_KEY=synthetic-value\n",
      );
      const probes = await probeKeySources(["GEMINI_API_KEY"], {
        cwd: dir,
        env: { XDG_CONFIG_HOME: join(dir, "xdg") },
        deps: { homeDir: dir, execText: async () => null },
      });
      expect(probes[0]?.source).toBe(".humanish/local/provider.env (GOOGLE_API_KEY)");

      writeFileSync(join(dir, ".humanish", "local", "provider.env"), "GOOGLE_API_KEY=\n");
      const blankProbes = await probeKeySources(["GEMINI_API_KEY"], {
        cwd: dir,
        env: { XDG_CONFIG_HOME: join(dir, "xdg") },
        deps: { homeDir: dir, execText: async () => null },
      });
      expect(blankProbes[0]?.source).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
