import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { normalizeQuickProvider, selectQuickBrain } from "../../src/cli/quick-brain.js";
import { discoverProviderKeys, setUserKey } from "../../src/keys/key-resolution.js";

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
  it("selects gpt-6.1-terra when only OPENAI_API_KEY is set", async () => {
    const cwd = await makeTempDir("humanish-brain-openai-");
    const res = await selectQuickBrain({
      cwd,
      env: { OPENAI_API_KEY: "synthetic-openai", HUMANISH_STRICT_KEYS: "1" },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.brain).toMatchObject({
      vendor: "openai",
      model: "gpt-6.1-terra",
      effort: "low",
      keyName: "OPENAI_API_KEY",
      keySource: "process env",
    });
  });

  it("selects gemini-live-1 when only GEMINI_API_KEY or GOOGLE_API_KEY is set", async () => {
    const cwd = await makeTempDir("humanish-brain-gemini-");
    const gemini = await selectQuickBrain({
      cwd,
      env: { GEMINI_API_KEY: "synthetic-gemini", HUMANISH_STRICT_KEYS: "1" },
    });
    expect(gemini.ok).toBe(true);
    if (!gemini.ok) return;
    expect(gemini.brain).toMatchObject({
      vendor: "google",
      model: "gemini-live-1",
      effort: "low",
      keyName: "GEMINI_API_KEY",
      voice: true,
    });

    const google = await selectQuickBrain({
      cwd,
      env: { GOOGLE_API_KEY: "synthetic-google", HUMANISH_STRICT_KEYS: "1" },
    });
    expect(google.ok).toBe(true);
    if (!google.ok) return;
    expect(google.brain).toMatchObject({
      vendor: "google",
      model: "gemini-live-1",
      effort: "low",
      keyName: "GOOGLE_API_KEY",
      voice: true,
    });
  });

  it("selects claude-sonnet-5-6 when only ANTHROPIC_API_KEY is set", async () => {
    const cwd = await makeTempDir("humanish-brain-anthropic-");
    const res = await selectQuickBrain({
      cwd,
      env: { ANTHROPIC_API_KEY: "synthetic-ant", HUMANISH_STRICT_KEYS: "1" },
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

  it("keeps stored OPENAI_API_KEY ahead of ambient GOOGLE_API_KEY and honors OPENAI_API_KEY='' opt-out", async () => {
    const home = await makeTempDir("humanish-brain-home-");
    const cwd = await makeTempDir("humanish-brain-cwd-");
    const storeEnv: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: path.join(home, ".config") };
    setUserKey("OPENAI_API_KEY", "synthetic-stored-openai", storeEnv, { homeDir: home });
    const execText = vi.fn(async () => null);

    const keepOpenai = await selectQuickBrain({
      cwd,
      env: { ...storeEnv, GOOGLE_API_KEY: "synthetic-ambient-google" },
      keyDeps: { homeDir: home, execText },
    });
    expect(keepOpenai.ok).toBe(true);
    if (keepOpenai.ok) {
      expect(keepOpenai.brain.vendor).toBe("openai");
      expect(keepOpenai.brain.keyName).toBe("OPENAI_API_KEY");
    }

    const optOutOpenai = await selectQuickBrain({
      cwd,
      env: { ...storeEnv, OPENAI_API_KEY: "", GEMINI_API_KEY: "synthetic-explicit-gemini" },
      keyDeps: { homeDir: home, execText },
    });
    expect(optOutOpenai.ok).toBe(true);
    if (optOutOpenai.ok) {
      expect(optOutOpenai.brain.vendor).toBe("google");
      expect(optOutOpenai.brain.keyName).toBe("GEMINI_API_KEY");
    }

    // Model-key discovery never spawns `gh auth token`.
    expect(execText).not.toHaveBeenCalled();
  });

  it("discovers a stored key when process env has none without spawning external CLIs", async () => {
    const home = await makeTempDir("humanish-brain-store-home-");
    const cwd = await makeTempDir("humanish-brain-store-cwd-");
    const storeEnv: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: path.join(home, ".config") };
    setUserKey("ANTHROPIC_API_KEY", "synthetic-ant-stored", storeEnv, { homeDir: home });
    const execText = vi.fn(async () => null);

    const res = await selectQuickBrain({
      cwd,
      env: storeEnv,
      keyDeps: { homeDir: home, execText },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.brain).toMatchObject({
      vendor: "anthropic",
      model: "claude-sonnet-5-6",
      keyName: "ANTHROPIC_API_KEY",
    });
    expect(execText).not.toHaveBeenCalled();

    // Non-provider names already set in process env must not emit "ignored" warnings.
    await mkdir(path.join(cwd, ".humanish"), { recursive: true });
    await writeFile(path.join(cwd, ".humanish", ".env.local"), "DATABASE_URL=postgres://local\n");
    const announcements: string[] = [];
    await discoverProviderKeys({
      cwd,
      env: { DATABASE_URL: "postgres://already-set", XDG_CONFIG_HOME: path.join(home, ".config") },
      announce: (line) => announcements.push(line),
      deps: { homeDir: home, execText },
    });
    expect(announcements.some((line) => line.includes("DATABASE_URL"))).toBe(false);
  });
});

describe("quick-brain overrides and discriminated failure codes", () => {
  it("honors explicit --provider and --model overrides and returns INVALID_OPTION on bad config", async () => {
    const cwd = await makeTempDir("humanish-brain-override-");
    const env: NodeJS.ProcessEnv = {
      OPENAI_API_KEY: "synthetic-openai",
      GEMINI_API_KEY: "synthetic-gemini",
      ANTHROPIC_API_KEY: "synthetic-ant",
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
    expect(badEffort).toMatchObject({ ok: false, code: "HUMANISH_QUICK_INVALID_OPTION" });

    const badProvider = await selectQuickBrain({ cwd, env, provider: "mystery" });
    expect(badProvider).toMatchObject({ ok: false, code: "HUMANISH_QUICK_INVALID_OPTION" });

    const mismatch = await selectQuickBrain({
      cwd,
      env,
      provider: "openai",
      model: "claude-sonnet-5-6",
    });
    expect(mismatch).toMatchObject({ ok: false, code: "HUMANISH_QUICK_INVALID_OPTION" });
  });

  it("returns HUMANISH_QUICK_KEYS_MISSING with single-key guidance when no key is set", async () => {
    const cwd = await makeTempDir("humanish-brain-empty-");
    const res = await selectQuickBrain({
      cwd,
      env: { HUMANISH_STRICT_KEYS: "1" },
    });
    expect(res).toMatchObject({ ok: false, code: "HUMANISH_QUICK_KEYS_MISSING" });
    if (res.ok) return;
    expect(res.message).toContain("OPENAI_API_KEY");
    expect(res.message).toContain("GEMINI_API_KEY");
    expect(res.message).toContain("ANTHROPIC_API_KEY");
  });
});
