import http from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CuaProvider } from "../../src/actors/computer-use/loop.js";
import { API_COMPUTER_USE_CAPABILITIES } from "../../src/actors/computer-use/provider-http.js";
import { executeQuickRun } from "../../src/cli/commands/quick-run.js";
import type { QuickRunResult } from "../../src/cli/quick-run-format.js";
import { resolveQuickPersona } from "../../src/cli/quick-run-url.js";
import { findLocalBrowser } from "../../src/substrates/local-cdp/browser.js";
import { makeTestTempDir } from "../helpers/temp-dir.js";

const servers: http.Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("quick-run everyday-user persona resolution", () => {
  it("resolves built-in everyday-user in a zero-config directory with no warnings", async () => {
    const cwd = await makeTestTempDir("humanish-quick-everyday-bare-");
    const resolved = await resolveQuickPersona(cwd, "everyday-user");
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.label).toBe("everyday-user");
    expect(resolved.warning).toBeUndefined();
    expect(resolved.promptContext).toContain("Persona: Everyday User (everyday-user).");
    expect(resolved.promptContext).toContain("ordinary everyday person");
  });

  it("keeps existing committed personas without opt-in fields unchanged in quick-run", async () => {
    const cwd = await makeTestTempDir("humanish-quick-existing-persona-");
    await mkdir(path.join(cwd, "humanish/personas"), { recursive: true });
    await writeFile(
      path.join(cwd, "humanish/personas/plain.yaml"),
      [
        "schema: humanish.persona.v1",
        "id: plain",
        "name: Plain Visitor",
        "background: Checks whether the primary button responds.",
        "constraints:",
        "  - Do not use real data.",
        "writing_samples:",
        "  - is this still open",
      ].join("\n"),
      "utf8",
    );
    const resolved = await resolveQuickPersona(cwd, "plain");
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.promptContext).toBe(
      "Persona: Plain Visitor (plain).\nChecks whether the primary button responds.",
    );
    expect(resolved.warning).toBeUndefined();
  });

  it("omits unsent full-study warnings when quick-run loads a local persona file", async () => {
    const cwd = await makeTestTempDir("humanish-quick-warn-filter-");
    await mkdir(path.join(cwd, "humanish/personas"), { recursive: true });
    const email = ["sam.rivers", "example.org"].join("@");
    await writeFile(
      path.join(cwd, "humanish/personas/everyday-user.yaml"),
      [
        "schema: humanish.persona.v1",
        "id: everyday-user",
        "name: Local Visitor",
        "background: Uses ordinary web apps on weekends.",
        "traits:",
        "  patience: low",
        "writing_samples:",
        `  - send receipt to ${email}`,
      ].join("\n"),
      "utf8",
    );
    const resolved = await resolveQuickPersona(cwd, "everyday-user");
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.warning).toBeUndefined();
    expect(resolved.promptContext).toBe(
      "Persona: Local Visitor (everyday-user).\nUses ordinary web apps on weekends.",
    );
  });
});

describe("quick-run everyday-user overrides and failures", () => {
  it("refuses an inaccessible personas directory instead of silently using built-in everyday-user", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const cwd = await makeTestTempDir("humanish-quick-everyday-eacces-");
    const dir = path.join(cwd, "humanish/personas");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "everyday-user.yaml"),
      "schema: humanish.persona.v1\nid: everyday-user\nname: Hidden\nbackground: Hidden override.\n",
      "utf8",
    );
    await chmod(dir, 0o000);
    try {
      const resolved = await resolveQuickPersona(cwd, "everyday-user");
      expect(resolved.ok).toBe(false);
      if (resolved.ok) return;
      expect(resolved.code).toBe("HUMANISH_QUICK_INVALID_PERSONA");
      expect(resolved.message).toContain("could not access");
    } finally {
      await chmod(dir, 0o755);
    }
  });

  it("lets humanish/personas/ and .humanish/local/personas/ overrides beat built-in everyday-user", async () => {
    const committedCwd = await makeTestTempDir("humanish-quick-everyday-override-");
    await mkdir(path.join(committedCwd, "humanish/personas"), { recursive: true });
    await writeFile(
      path.join(committedCwd, "humanish/personas/everyday-user.yaml"),
      [
        "schema: humanish.persona.v1",
        "id: everyday-user",
        "name: Custom Everyday Visitor",
        "background: Checks a neighborhood library site on Sunday mornings.",
        "traits:",
        "  domain_familiarity: everyday",
        "knowledge_boundary: Knows popular fiction, not Dewey classification codes.",
      ].join("\n"),
      "utf8",
    );
    const committed = await resolveQuickPersona(committedCwd, "everyday-user");
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    expect(committed.warning).toBeUndefined();
    expect(committed.promptContext).toContain("Persona: Custom Everyday Visitor (everyday-user).");
    expect(committed.promptContext).toContain("ordinary everyday person");
    expect(committed.promptContext).toContain(
      "Knowledge boundary: Knows popular fiction, not Dewey classification codes.",
    );

    const localCwd = await makeTestTempDir("humanish-quick-everyday-local-");
    await mkdir(path.join(localCwd, ".humanish/local/personas"), { recursive: true });
    await writeFile(
      path.join(localCwd, ".humanish/local/personas/everyday-user.yaml"),
      [
        "schema: humanish.persona.v1",
        "id: everyday-user",
        "name: Local Everyday Visitor",
        "background: Checks civic schedules from a laptop.",
        "traits:",
        "  domain_familiarity: everyday",
      ].join("\n"),
      "utf8",
    );
    const local = await resolveQuickPersona(localCwd, "everyday-user");
    expect(local.ok).toBe(true);
    if (!local.ok) return;
    expect(local.promptContext).toContain("Persona: Local Everyday Visitor (everyday-user).");
  });

  it.each([
    ["malformed YAML", "name: [unclosed\n"],
    ["empty file", ""],
    ["list-shaped YAML", "- item one\n- item two\n"],
    ["empty background", 'id: everyday-user\nname: Broken\nbackground: ""\n'],
  ])(
    "refuses a broken local everyday-user override (%s) instead of silently swapping personas",
    async (_label, body) => {
      const cwd = await makeTestTempDir("humanish-quick-everyday-broken-");
      await mkdir(path.join(cwd, "humanish/personas"), { recursive: true });
      await writeFile(path.join(cwd, "humanish/personas/everyday-user.yaml"), body, "utf8");
      const resolved = await resolveQuickPersona(cwd, "everyday-user");
      expect(resolved.ok).toBe(false);
      if (resolved.ok) return;
      expect(resolved.code).toBe("HUMANISH_QUICK_INVALID_PERSONA");
      expect(resolved.message).toContain("everyday-user");
    },
  );
});

describe("quick-run provider dispatch with everyday-user", () => {
  it("delivers built-in everyday-user instructions in a bare dir and refuses broken local overrides before dispatch", async () => {
    const browser = await findLocalBrowser(process.env);
    if (!browser) {
      if (process.env.CI) throw new Error("Local Chromium binary required in CI.");
      return;
    }

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body><button id='go'>Go</button></body></html>");
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const bareDir = await makeTestTempDir("humanish-quick-everyday-dispatch-");
    const cacheRoot = await makeTestTempDir("humanish-quick-everyday-cache-");
    vi.stubEnv("HUMANISH_QUICK_RUN_DIR", cacheRoot);
    vi.stubEnv("HUMANISH_STRICT_KEYS", "1");
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-key");

    const seenInstructions: string[] = [];
    const runIn = async (cwd: string) => {
      const originalCwd = process.cwd();
      const stdout: string[] = [];
      let exitCode = 0;
      const cmd = new Command("quick").option("--json");
      cmd.setOptionValue("json", true);
      const provider: CuaProvider = {
        id: "synthetic-everyday-provider",
        version: "gpt-6.1-terra",
        capabilities: API_COMPUTER_USE_CAPABILITIES,
        async nextTurn(req) {
          seenInstructions.push(req.instructions);
          return {
            actions: [],
            pendingSafetyChecks: [],
            done: true,
            message: "Inspected page as an everyday visitor.",
            usage: { input: 120, output: 20 },
          };
        },
      };
      process.chdir(cwd);
      try {
        await executeQuickRun(
          {
            writeOut: (text) => stdout.push(text),
            writeErr: () => {},
            setExitCode: (code) => {
              exitCode = code;
            },
          },
          `http://127.0.0.1:${port}/`,
          "Try the main page",
          { persona: "everyday-user", turns: "2", timeout: "30", json: true },
          cmd,
          { createProvider: () => provider },
        );
      } finally {
        process.chdir(originalCwd);
      }
      return { exitCode, parsed: JSON.parse(stdout.join("")) as QuickRunResult };
    };

    const bareRun = await runIn(bareDir);
    expect(bareRun.exitCode).toBe(0);
    expect(bareRun.parsed).toMatchObject({ ok: true, persona: "everyday-user" });
    expect(bareRun.parsed.warnings).toBeUndefined();
    expect(seenInstructions[0]).toContain("Persona: Everyday User (everyday-user).");
    expect(seenInstructions[0]).toContain("ordinary everyday person");

    // Broken local override fails preflight before contacting the provider.
    const brokenDir = await makeTestTempDir("humanish-quick-everyday-broken-dispatch-");
    await mkdir(path.join(brokenDir, "humanish/personas"), { recursive: true });
    await writeFile(path.join(brokenDir, "humanish/personas/everyday-user.yaml"), "name: [bad\n");
    const callsBefore = seenInstructions.length;
    const brokenRun = await runIn(brokenDir);
    expect(brokenRun.exitCode).toBe(2);
    expect(brokenRun.parsed).toMatchObject({
      ok: false,
      error: { code: "HUMANISH_QUICK_INVALID_PERSONA" },
    });
    expect(seenInstructions.length).toBe(callsBefore);
  }, 60_000);
});
