import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { normalizeQuickProvider, selectQuickBrain } from "../../src/cli/quick-brain.js";
import { setUserKey } from "../../src/keys/key-resolution.js";

const cleanup: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanup.length > 0) {
    await rm(cleanup.pop()!, { recursive: true, force: true });
  }
});

describe("normalizeQuickProvider", () => {
  it("accepts openai, google, gemini alias, and anthropic", () => {
    expect(normalizeQuickProvider("openai")).toBe("openai");
    expect(normalizeQuickProvider("google")).toBe("google");
    expect(normalizeQuickProvider("gemini")).toBe("google");
    expect(normalizeQuickProvider("ANTHROPIC")).toBe("anthropic");
    expect(normalizeQuickProvider("unknown")).toBeUndefined();
  });
});

describe("single-key auto-brain selection", () => {
  it("selects gpt-6.1-terra over WebSocket and JPEG when only OPENAI_API_KEY is set", async () => {
    const cwd = await makeTempDir("humanish-brain-openai-");
    const res = await selectQuickBrain({
      cwd,
      env: { OPENAI_API_KEY: "sk-test-openai", HUMANISH_STRICT_KEYS: "1" },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.brain).toMatchObject({
      vendor: "openai",
      model: "gpt-6.1-terra",
      effort: "low",
      transport: "websocket",
      imageFormat: "jpeg",
      keyName: "OPENAI_API_KEY",
      keySource: "process env",
    });
  });

  it("selects gemini-helium when only GEMINI_API_KEY or GOOGLE_API_KEY is set", async () => {
    const cwd = await makeTempDir("humanish-brain-gemini-");
    const gemini = await selectQuickBrain({
      cwd,
      env: { GEMINI_API_KEY: "AIza-test-gemini", HUMANISH_STRICT_KEYS: "1" },
    });
    expect(gemini.ok).toBe(true);
    if (!gemini.ok) return;
    expect(gemini.brain).toMatchObject({
      vendor: "google",
      model: "gemini-helium",
      effort: "low",
      keyName: "GEMINI_API_KEY",
    });

    const google = await selectQuickBrain({
      cwd,
      env: { GOOGLE_API_KEY: "AIza-test-google", HUMANISH_STRICT_KEYS: "1" },
    });
    expect(google.ok).toBe(true);
    if (!google.ok) return;
    expect(google.brain).toMatchObject({
      vendor: "google",
      model: "gemini-helium",
      effort: "low",
      keyName: "GOOGLE_API_KEY",
    });
  });

  it("selects claude-sonnet-5-6 when only ANTHROPIC_API_KEY is set", async () => {
    const cwd = await makeTempDir("humanish-brain-anthropic-");
    const res = await selectQuickBrain({
      cwd,
      env: { ANTHROPIC_API_KEY: "sk-ant-test", HUMANISH_STRICT_KEYS: "1" },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.brain).toMatchObject({
      vendor: "anthropic",
      model: "claude-sonnet-5-6",
      effort: "low",
      keyName: "ANTHROPIC_API_KEY",
    });
  });

  it("prefers an explicit process env key over another vendor key saved in keys.env", async () => {
    const home = await makeTempDir("humanish-brain-home-");
    const cwd = await makeTempDir("humanish-brain-cwd-");
    const storeEnv: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: path.join(home, ".config") };
    setUserKey("OPENAI_API_KEY", "sk-stored-openai", storeEnv, { homeDir: home });

    const res = await selectQuickBrain({
      cwd,
      env: { ...storeEnv, GEMINI_API_KEY: "AIza-explicit-gemini" },
      keyDeps: { homeDir: home, execText: async () => null },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.brain).toMatchObject({
      vendor: "google",
      model: "gemini-helium",
      keyName: "GEMINI_API_KEY",
      keySource: "process env",
    });
  });

  it("discovers a stored key when process env has none", async () => {
    const home = await makeTempDir("humanish-brain-store-home-");
    const cwd = await makeTempDir("humanish-brain-store-cwd-");
    const storeEnv: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: path.join(home, ".config") };
    setUserKey("ANTHROPIC_API_KEY", "sk-ant-stored", storeEnv, { homeDir: home });

    const res = await selectQuickBrain({
      cwd,
      env: storeEnv,
      keyDeps: { homeDir: home, execText: async () => null },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.brain).toMatchObject({
      vendor: "anthropic",
      model: "claude-sonnet-5-6",
      keyName: "ANTHROPIC_API_KEY",
    });
  });
});

describe("quick-brain overrides and customization seam", () => {
  it("honors explicit --provider and --model overrides and validates effort support", async () => {
    const cwd = await makeTempDir("humanish-brain-override-");
    const env: NodeJS.ProcessEnv = {
      OPENAI_API_KEY: "sk-openai",
      GEMINI_API_KEY: "AIza-gemini",
      ANTHROPIC_API_KEY: "sk-ant",
      HUMANISH_STRICT_KEYS: "1",
    };

    const byProvider = await selectQuickBrain({ cwd, env, provider: "gemini" });
    expect(byProvider.ok).toBe(true);
    if (byProvider.ok) {
      expect(byProvider.brain.vendor).toBe("google");
      expect(byProvider.brain.model).toBe("gemini-helium");
    }

    const byModel = await selectQuickBrain({
      cwd,
      env,
      model: "claude-haiku-5-5",
      effort: "medium",
    });
    expect(byModel.ok).toBe(true);
    if (byModel.ok) {
      expect(byModel.brain.vendor).toBe("anthropic");
      expect(byModel.brain.model).toBe("claude-haiku-5-5");
      expect(byModel.brain.effort).toBe("medium");
    }

    const badEffort = await selectQuickBrain({
      cwd,
      env,
      provider: "anthropic",
      effort: "minimal",
    });
    expect(badEffort.ok).toBe(false);

    const badProvider = await selectQuickBrain({ cwd, env, provider: "mystery" });
    expect(badProvider.ok).toBe(false);
  });

  it("explains single-key setup cleanly when no key is set", async () => {
    const cwd = await makeTempDir("humanish-brain-empty-");
    const res = await selectQuickBrain({
      cwd,
      env: { HUMANISH_STRICT_KEYS: "1" },
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.message).toContain("OPENAI_API_KEY");
    expect(res.message).toContain("GEMINI_API_KEY");
    expect(res.message).toContain("ANTHROPIC_API_KEY");
  });

  it("supports the customize extension seam for alternate quick-run transports", async () => {
    const cwd = await makeTempDir("humanish-brain-hook-");
    const res = await selectQuickBrain({
      cwd,
      env: { GEMINI_API_KEY: "AIza-gemini", HUMANISH_STRICT_KEYS: "1" },
      customize: (selected, context) =>
        selected.vendor === "google" && !context.explicitModel
          ? {
              ok: true,
              brain: { ...selected, model: "gemini-custom-stream", transport: "websocket" },
            }
          : undefined,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.brain).toMatchObject({
      vendor: "google",
      model: "gemini-custom-stream",
      transport: "websocket",
    });
  });
});
