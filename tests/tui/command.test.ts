import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import * as observer from "../../src/observer/render.js";
import * as launch from "../../src/tui/launch.js";
import * as summaries from "../../src/study/summary.js";
import { setUserKey, userKeyStorePath } from "../../src/keys/key-resolution.js";
import { runDryRun } from "../../src/run/dry-run.js";

import { createProgram } from "../../src/cli/program.js";
import { type TuiRuntime } from "../../src/cli/commands/tui.js";
import {
  TUI_MIN_NODE_MAJOR,
  nodeSupportsTui,
  type TuiModule,
  type TuiOptions,
} from "../../src/tui/contract.js";

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const fakeTty = (isTTY: boolean): NodeJS.WriteStream =>
  ({
    isTTY,
    columns: 80,
    rows: 24,
    on: () => {},
    off: () => {},
    write: () => true,
  }) as unknown as NodeJS.WriteStream;

async function runCli(args: string[], runtime: Partial<TuiRuntime>): Promise<CliResult> {
  let exitCode = 0;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = createProgram({
    writeOut: (text) => stdout.push(text),
    writeErr: (text) => stderr.push(text),
    setExitCode: (code) => {
      exitCode = code;
    },
    keyDiscovery: async () => [],
    tuiRuntime: runtime,
  });
  program.exitOverride();
  await program.parseAsync(["node", "humanish", ...args], { from: "node" });
  return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
}

/** A runtime where everything works, so each test can break exactly one thing. */
function workingRuntime(
  overrides: Partial<TuiRuntime> = {},
): Partial<TuiRuntime> & { seen: TuiOptions[] } {
  const seen: TuiOptions[] = [];
  const module: TuiModule = {
    startTui: async (options) => {
      seen.push(options);
      return 0;
    },
  };
  return {
    stdin: fakeTty(true) as unknown as NodeJS.ReadStream,
    stdout: fakeTty(true),
    nodeVersion: `v${TUI_MIN_NODE_MAJOR}.0.0`,
    // A plain person's terminal by default. Tests that want an agent session declare it.
    env: {},
    checkComms: async () => ({
      schema: "humanish.comms-check.v1",
      ok: true,
      connection: "agentmail",
      online: true,
      credentialPresent: true,
      authenticated: true,
      ready: null,
      permissions: "unknown",
      capacity: "unknown",
      checkedAt: new Date().toISOString(),
      code: "authenticated",
      message: "Authentication passed; fixture transport.",
    }),
    loadTui: async () => module,
    seen,
    ...overrides,
  };
}

describe("humanish tui: the one command that refuses instead of degrading", () => {
  it("refuses a non-interactive stdout, and names the commands that do answer the question", async () => {
    // The agent path. Every other humanish command is built to be driven by a program; this one
    // cannot be, and a TUI that rendered frames into a pipe would poison a transcript with escape
    // codes and read as a hang. So it fails closed, and the refusal is only useful if it says
    // where to go instead.
    const result = await runCli(["tui", "--json"], workingRuntime({ stdout: fakeTty(false) }));
    const parsed = JSON.parse(result.stdout) as {
      ok: boolean;
      error: { code: string; message: string };
    };

    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe("HUMANISH_TUI_REQUIRES_TTY");
    expect(parsed.error.message).toContain("humanish runs --json");
    expect(parsed.error.message).toContain("humanish run <study> --json");
    expect(result.exitCode).toBe(2);
  });

  it("refuses a non-interactive stdin too: a piped-in keystream is not an operator", async () => {
    const result = await runCli(
      ["tui", "--json"],
      workingRuntime({ stdin: fakeTty(false) as unknown as NodeJS.ReadStream }),
    );
    expect((JSON.parse(result.stdout) as { error: { code: string } }).error.code).toBe(
      "HUMANISH_TUI_REQUIRES_TTY",
    );
    expect(result.exitCode).toBe(2);
  });

  it("refuses an unsupported Node without implying the rest of the CLI is broken", async () => {
    const result = await runCli(["tui", "--json"], workingRuntime({ nodeVersion: "v20.11.0" }));
    const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe("HUMANISH_TUI_UNSUPPORTED_NODE");
    expect(parsed.error.message).toContain("v20.11.0");
    // The distinction that matters to someone on an older runtime: this is one optional surface,
    // not the tool.
    expect(parsed.error.message).toContain("Every other humanish command still works");
    expect(result.exitCode).toBe(2);
  });

  it("says so plainly when the bundle is missing instead of throwing a module-not-found", async () => {
    const result = await runCli(["tui", "--json"], workingRuntime({ loadTui: async () => null }));
    const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe("HUMANISH_TUI_BUNDLE_MISSING");
    expect(parsed.error.message).toContain("pnpm build");
    expect(result.exitCode).toBe(2);
  });

  it("hands the surface a resolved cwd and the project-reading capability, and returns its exit code", async () => {
    const runtime = workingRuntime();
    const result = await runCli(["tui", "--cwd", "."], runtime);

    expect(runtime.seen).toHaveLength(1);
    const options = runtime.seen[0]!;
    expect(options.cwd.startsWith("/")).toBe(true);
    expect(typeof options.capabilities.readRunIndex).toBe("function");
    expect(options.version.cli).toMatch(/^\d+\.\d+\.\d+/);
    expect(result.exitCode).toBe(0);
    // The surface owned the screen and has already said whatever there was to say; the CLI must not
    // print an envelope over the top of it.
    expect(result.stdout).toBe("");
  });

  it.each([false, true])(
    "closes its real Observer listener when the TUI exits (throws=%s)",
    async (throws) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "humanish-tui-lifetime-"));
      let url = "";
      vi.spyOn(observer, "openTarget").mockImplementation((target) => {
        url = target;
        return { opened: false };
      });
      try {
        await cp(path.resolve("fixtures/minimal-app"), root, { recursive: true });
        expect((await runDryRun({ cwd: root, dryRun: true, runId: "lifetime-run" })).ok).toBe(true);
        const runtime = workingRuntime({
          loadTui: async () => ({
            startTui: async (options) => {
              const action = await options.capabilities.openObserver(
                options.cwd,
                ".humanish/runs/lifetime-run/observer/index.html",
              );
              expect(action.ok).toBe(true);
              expect((await fetch(url)).status).toBe(200);
              if (throws) throw new Error("synthetic TUI failure");
              return 0;
            },
          }),
        });
        const invocation = runCli(["tui", "--cwd", root], runtime);
        if (throws)
          expect(await invocation).toMatchObject({
            exitCode: 2,
            stderr: expect.stringContaining("synthetic TUI failure"),
          });
        else expect((await invocation).exitCode).toBe(0);
        expect(url).toMatch(/^http:\/\/127\.0\.0\.1:/);
        await expect(fetch(url)).rejects.toThrow();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("propagates a non-zero exit from the surface", async () => {
    const runtime = workingRuntime({ loadTui: async () => ({ startTui: async () => 1 }) });
    const result = await runCli(["tui"], runtime);
    expect(result.exitCode).toBe(1);
  });

  it("uses the env file and inherited precedence for both summary and detached launch without exposing values", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-tui-env-"));
    const inherited = {
      OPENAI_API_KEY: "synthetic-inherited-key",
      CODEX_API_KEY: "",
      HUMANISH_STRICT_KEYS: "1",
    };
    const summary = vi.spyOn(summaries, "readStudySummary").mockResolvedValue(null);
    const start = vi.spyOn(launch, "launchRun").mockResolvedValue({
      ok: false,
      error: { code: "HUMANISH_LAUNCH_FAILED", message: "fixture: no child launched" },
    });
    try {
      await writeFile(
        path.join(cwd, "provider.env"),
        "OPENAI_API_KEY=synthetic-file-model\nE2B_API_KEY=synthetic-file-desktop\nCODEX_API_KEY=synthetic-file-codex\n",
      );
      const runtime = workingRuntime({
        env: inherited,
        loadTui: async () => ({
          startTui: async (options) => {
            expect(JSON.stringify(options)).not.toContain("synthetic-file");
            await options.capabilities.readStudySummary(options.cwd, "preview", {
              checkKeys: true,
            });
            await options.capabilities.startRun({
              cwd: options.cwd,
              study: "preview",
              mode: "live",
            });
            return 0;
          },
        }),
      });
      const result = await runCli(["tui", "--cwd", cwd, "--dotenv", "provider.env"], runtime);
      expect(result.exitCode).toBe(0);
      const summaryEnv = summary.mock.calls[0]?.[2]?.env;
      const launchEnv = start.mock.calls[0]?.[0].env;
      expect(summaryEnv).toBe(launchEnv);
      expect(summaryEnv).toMatchObject({
        OPENAI_API_KEY: "synthetic-inherited-key",
        E2B_API_KEY: "synthetic-file-desktop",
        CODEX_API_KEY: "",
      });
      expect(result.stdout + result.stderr).not.toMatch(/synthetic-(?:file|inherited)/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("refuses an invalid env file before opening the TUI and does not partially load it", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-tui-invalid-env-"));
    try {
      await writeFile(
        path.join(cwd, "provider.env"),
        "E2B_API_KEY=synthetic-partial-key\nnot an assignment\n",
      );
      const env: NodeJS.ProcessEnv = { HUMANISH_STRICT_KEYS: "1" };
      const runtime = workingRuntime({ env });
      const result = await runCli(
        ["tui", "--cwd", cwd, "--dotenv", "provider.env", "--json"],
        runtime,
      );
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout).error.code).toBe("HUMANISH_ENV_FILE_INVALID");
      expect(runtime.seen).toHaveLength(0);
      expect(env.E2B_API_KEY).toBeUndefined();
      expect(result.stdout + result.stderr).not.toContain("synthetic-partial-key");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("hands hidden entry to the host, saves outside project config and returns to Connections", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-tui-key-entry-"));
    const env = {
      XDG_CONFIG_HOME: path.join(cwd, "user-config"),
      E2B_API_KEY: "",
      GH_TOKEN: "",
      GITHUB_TOKEN: "",
    };
    const canary = "synthetic-hidden-key-canary";
    let entries = 0;
    const views: TuiOptions[] = [];
    try {
      const result = await runCli(
        ["tui", "--cwd", cwd],
        workingRuntime({
          env,
          promptSecret: async () => {
            entries++;
            return canary;
          },
          loadTui: async () => ({
            startTui: async (options) => {
              views.push(options);
              if (views.length === 1) return { action: "agentmail-key" };
              expect(options.initialScreen).toBe("connections");
              expect(options.connectionNotice).toContain("Key stored");
              expect(await options.capabilities.comms?.read()).toMatchObject({
                ok: true,
                credential: { present: true, stored: true },
              });
              return 0;
            },
          }),
        }),
      );
      expect(result.exitCode).toBe(0);
      expect(entries).toBe(1);
      expect(views).toHaveLength(2);
      expect(JSON.stringify(views) + result.stdout + result.stderr).not.toContain(canary);
      expect(await readFile(path.join(cwd, ".humanish/local/comms.yaml"), "utf8")).not.toContain(
        canary,
      );
      expect(await readFile(userKeyStorePath(env), "utf8")).toContain(canary);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("lists the keys humanish keys lists and stores the one the person picks", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-tui-provider-key-"));
    // Empty values keep discovery off this machine's e2b login and gh token.
    const env = {
      XDG_CONFIG_HOME: path.join(cwd, "user-config"),
      E2B_API_KEY: "",
      GH_TOKEN: "",
      GITHUB_TOKEN: "",
    };
    const canary = "synthetic-provider-key-canary";
    const labels: string[] = [];
    const views: TuiOptions[] = [];
    let before: unknown;
    let after: unknown;
    try {
      const result = await runCli(
        ["tui", "--cwd", cwd],
        workingRuntime({
          env,
          promptSecret: async (label) => {
            labels.push(label);
            return canary;
          },
          loadTui: async () => ({
            startTui: async (options) => {
              views.push(options);
              if (views.length === 1) {
                before = await options.capabilities.keys?.status();
                return { action: "provider-key", name: "OPENAI_API_KEY" };
              }
              after = await options.capabilities.keys?.status();
              return 0;
            },
          }),
        }),
      );
      expect(result.exitCode).toBe(0);
      expect(before).toEqual([
        {
          name: "E2B_API_KEY",
          set: false,
          line: "E2B_API_KEY (hosted desktops): missing; run `e2b auth login`, or `humanish keys set e2b`",
        },
        {
          name: "OPENAI_API_KEY",
          set: false,
          line: "OPENAI_API_KEY (participant model and analysis): missing; run `humanish keys set openai`",
        },
        {
          name: "GH_TOKEN",
          set: false,
          line: "GH_TOKEN (private repository subjects): missing; run `gh auth login`, or `humanish keys set github`",
        },
        {
          name: "AGENTMAIL_API_KEY",
          set: false,
          line: "AGENTMAIL_API_KEY (email in studies): missing; run `humanish keys set agentmail`",
        },
        {
          name: "GEMINI_API_KEY",
          set: false,
          line: "GEMINI_API_KEY (participant model and analysis on Gemini): missing; run `humanish keys set gemini`",
        },
        {
          name: "ANTHROPIC_API_KEY",
          set: false,
          line: "ANTHROPIC_API_KEY (participant model on Anthropic): missing; run `humanish keys set anthropic`",
        },
      ]);
      // The prompt `humanish keys set openai` shows.
      expect(labels).toEqual(["Value for OPENAI_API_KEY"]);
      expect(views[1]?.initialScreen).toBe("keys");
      expect(views[1]?.connectionNotice).toBe("OPENAI_API_KEY stored.");
      expect(after).toContainEqual({
        name: "OPENAI_API_KEY",
        set: true,
        line: `OPENAI_API_KEY (participant model and analysis): set, from ${userKeyStorePath(env)}`,
      });
      expect(await readFile(userKeyStorePath(env), "utf8")).toBe(`OPENAI_API_KEY=${canary}\n`);
      expect(JSON.stringify([views, before, after]) + result.stdout + result.stderr).not.toContain(
        canary,
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("asks for no value when the view names a key humanish keys does not list", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-tui-unlisted-key-"));
    const env = { XDG_CONFIG_HOME: path.join(cwd, "user-config"), HUMANISH_STRICT_KEYS: "1" };
    const prompt = vi.fn(async () => "synthetic-unlisted-value");
    let notice: string | undefined;
    let visits = 0;
    try {
      await runCli(
        ["tui", "--cwd", cwd],
        workingRuntime({
          env,
          promptSecret: prompt,
          loadTui: async () => ({
            startTui: async (options) => {
              if (++visits === 1) return { action: "provider-key", name: "NODE_OPTIONS" };
              notice = options.connectionNotice;
              return 0;
            },
          }),
        }),
      );
      expect(prompt).not.toHaveBeenCalled();
      expect(notice).toBe("NODE_OPTIONS is not a key humanish keys lists. Nothing was changed.");
      await expect(readFile(userKeyStorePath(env))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("preserves explicit env precedence when replacing a stored key", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-tui-key-replace-"));
    const env = {
      XDG_CONFIG_HOME: path.join(cwd, "user-config"),
      AGENTMAIL_API_KEY: "synthetic-explicit-key",
      HUMANISH_STRICT_KEYS: "1",
    };
    let visits = 0;
    try {
      setUserKey("AGENTMAIL_API_KEY", "synthetic-old-key", env);
      await runCli(
        ["tui", "--cwd", cwd],
        workingRuntime({
          env,
          promptSecret: async () => "synthetic-new-key",
          loadTui: async () => ({
            startTui: async (options) => {
              if (++visits === 1) return { action: "agentmail-key" };
              expect((await options.capabilities.comms?.read())?.credential).toMatchObject({
                present: true,
                source: "process env",
                stored: true,
              });
              return 0;
            },
          }),
        }),
      );
      expect(env.AGENTMAIL_API_KEY).toBe("synthetic-explicit-key");
      expect(await readFile(userKeyStorePath(env), "utf8")).toContain("synthetic-new-key");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("returns after cancelled entry without creating a key store or project config", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "humanish-tui-key-cancel-"));
    const env = { XDG_CONFIG_HOME: path.join(cwd, "user-config"), HUMANISH_STRICT_KEYS: "1" };
    let visits = 0;
    try {
      await runCli(
        ["tui", "--cwd", cwd],
        workingRuntime({
          env,
          promptSecret: async () => null,
          loadTui: async () => ({
            startTui: async (options) => {
              if (++visits === 1) return { action: "agentmail-key" };
              expect(options.connectionNotice).toContain("cancelled");
              return 0;
            },
          }),
        }),
      );
      await expect(readFile(userKeyStorePath(env))).rejects.toThrow();
      await expect(readFile(path.join(cwd, ".humanish/local/comms.yaml"))).rejects.toThrow();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("the Node floor is stated once and read by everyone", () => {
  it("parses real version strings, and refuses to guess at nonsense", () => {
    expect(nodeSupportsTui("v22.0.0")).toBe(true);
    expect(nodeSupportsTui("v24.12.0")).toBe(true);
    expect(nodeSupportsTui("v20.19.0")).toBe(false);
    expect(nodeSupportsTui("")).toBe(false);
    expect(nodeSupportsTui("banana")).toBe(false);
  });
});

describe("an agent session, even with a real terminal (studies/handed-a-human-surface.yaml)", () => {
  // Measured, not assumed. `codex exec` allocates a PTY for the commands it runs, so the TTY check
  // passed and the TUI opened: the study watched the agent navigate the labs list, open a lab, and
  // in its own words, "accidentally trigger a zero-cost dry run while navigating". A TTY says a
  // terminal exists; it does not say a person is reading it.
  it("refuses, names the marker that gave it away, and points at the JSON commands", async () => {
    const result = await runCli(
      ["tui", "--json"],
      workingRuntime({ env: { CODEX_SESSION_ID: "abc123" } }),
    );
    const parsed = JSON.parse(result.stdout) as {
      ok: boolean;
      error: { code: string; message: string };
    };

    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe("HUMANISH_TUI_AGENT_SESSION");
    // Names the evidence, so the reader can check the claim rather than take it.
    expect(parsed.error.message).toContain("CODEX_SESSION_ID");
    expect(parsed.error.message).toContain("Codex");
    // Including `study list --json`: the study asked "what studies does this project have", and the
    // old refusal named neither of the commands that answer that.
    expect(parsed.error.message).toContain("humanish study list --json");
    expect(parsed.error.message).toContain("humanish runs --json");
    expect(result.exitCode).toBe(2);
  });

  it("opens for a person who says they are one", async () => {
    const runtime = workingRuntime({ env: { CLAUDECODE: "1" } });
    const result = await runCli(["tui", "--force"], runtime);
    expect(runtime.seen).toHaveLength(1);
    expect(result.exitCode).toBe(0);
  });

  it("treats a blanked marker as absent: a wrapper that unsets one means it", async () => {
    const runtime = workingRuntime({ env: { CLAUDECODE: "", AI_AGENT: "0" } });
    const result = await runCli(["tui"], runtime);
    expect(runtime.seen).toHaveLength(1);
    expect(result.exitCode).toBe(0);
  });

  it("prefers the specific diagnosis over the generic one when both apply", async () => {
    // An agent in a pipe is both "no terminal" and "an agent". The second names what is actually
    // happening and carries three commands that answer the question; the first only says a
    // terminal is missing, which the reader already knows and cannot fix.
    const result = await runCli(
      ["tui", "--json"],
      workingRuntime({ stdout: fakeTty(false), env: { CLAUDECODE: "1" } }),
    );
    const parsed = JSON.parse(result.stdout) as { error: { code: string } };
    expect(parsed.error.code).toBe("HUMANISH_TUI_AGENT_SESSION");
  });
});
