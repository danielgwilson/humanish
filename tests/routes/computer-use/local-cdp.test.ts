import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTOR_TRACE_SCHEMA, type ActorTrace } from "../../../src/actors/contract.js";
import type { CuaExecutor, CuaLoopResult } from "../../../src/actors/computer-use/loop.js";
import { beginRunSignalPhase } from "../../../src/cli/commands/run-signals.js";
import { planRemoteRun } from "../../../src/remote/plan.js";
import { prepareLocalCdpRun } from "../../../src/routes/computer-use/local-cdp.js";
import { participantRunsAndPlan } from "../../../src/routes/computer-use/participant-runs.js";
import { planComputerUseStudy } from "../../../src/routes/computer-use/plan.js";
import { liveCuaRejection } from "../../../src/routes/computer-use/preflight.js";
import { buildSingleParticipantBundle } from "../../../src/routes/computer-use/single-bundle.js";
import { buildRunSource } from "../../../src/run/bundle.js";
import type { PreparedOutputRoot } from "../../../src/run/contained-output.js";
import { verdictForStatus } from "../../../src/run/judge.js";
import { parseStudy } from "../../../src/study/config.js";
import { planStudy } from "../../../src/study/plan.js";
import { normalizeRunStudyOptions } from "../../../src/study/run-study-options.js";
import { STUDY_SCHEMA, type StudyConfig } from "../../../src/study/types.js";
import { concurrentSandboxes, sandboxCeiling } from "../../../src/substrates/e2b/lifetime.js";
import { LocalCdpStartupError } from "../../../src/substrates/local-cdp/launch.js";
import type {
  LocalCdpExecutorHandle,
  LocalCdpExecutorOptions,
  LocalCdpTelemetry,
} from "../../../src/substrates/local-cdp/executor.js";
import { participantRun } from "../../helpers/participant-run.js";

const appUrl = "http://127.0.0.1:4173/";

function parseLocalCdp(overrides: Record<string, unknown> = {}): StudyConfig {
  const parsed = parseStudy({
    schema: STUDY_SCHEMA,
    id: "local-cdp-study",
    route: "computer-use",
    mode: "live",
    subject: { source: "app-url", appUrl },
    actor: {
      type: "computer-use",
      mission: "Open the workspace and save a short note.",
      stopWhen: { any: [{ id: "saved", textIncludes: "Saved" }] },
    },
    execution: { target: "local-cdp" },
    ...overrides,
  });
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.config;
}

function plannedRuns(config: StudyConfig) {
  const planned = planComputerUseStudy(config, {
    dryRun: false,
    sandboxCeiling: sandboxCeiling({}),
    concurrentSandboxes: concurrentSandboxes({}),
  });
  if (!planned.ok) throw new Error(planned.refusal.message);
  return participantRunsAndPlan(planned.plan).runs;
}

function fakeHandle(overrides: Partial<LocalCdpExecutorHandle> = {}): LocalCdpExecutorHandle {
  const telemetry: LocalCdpTelemetry = {
    paced: true,
    pointer: "glide",
    bootMs: 220,
    totalActions: 0,
    charKeystrokes: 0,
    glideMoves: 0,
    userDataDir: "/tmp/synthetic-profile",
    browser: { executablePath: "/usr/bin/chrome", source: "system", familyLabel: "chrome" },
  };
  return {
    executor: {} as CuaExecutor,
    page: {} as LocalCdpExecutorHandle["page"],
    cdp: {} as LocalCdpExecutorHandle["cdp"],
    width: 1440,
    height: 950,
    userDataDir: telemetry.userDataDir,
    browser: telemetry.browser,
    readGeometry: async () => ({
      viewport: { width: 1440, height: 950, deviceScaleFactor: 1 },
      browserWindow: { x: 0, y: 0, width: 1440, height: 950 },
      appliedMethods: [],
    }),
    getTelemetry: () => telemetry,
    close: async () => ({ status: "released", userDataDirRemoved: true }),
    ...overrides,
  };
}

describe("execution.target: local-cdp parsing, planning and preflight", () => {
  it("parses valid local-cdp studies with mobile emulation, pointer mode, browser and clock", () => {
    const parsed = parseStudy({
      schema: STUDY_SCHEMA,
      id: "cdp-mobile-clock",
      route: "computer-use",
      mode: "live",
      subject: { source: "app-url", appUrl },
      actor: {
        type: "computer-use",
        mission: "Explore the mobile home page.",
        clock: { timeZone: "Europe/London" },
        stopWhen: { any: [{ id: "done", textIncludes: "Complete" }] },
      },
      execution: {
        target: "local-cdp",
        pointer: "glide",
        desktop: {
          device: "mobile",
          browser: "chromium",
          fidelity: { mobileEmulation: true },
        },
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.warnings).toEqual([]);
  });

  it("refuses unsupported features on local-cdp at parse time", () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      [
        "firefox",
        { execution: { target: "local-cdp", desktop: { browser: "firefox" } } },
        "Chrome or Chromium",
      ],
      [
        "template",
        { execution: { target: "local-cdp", desktop: { template: "my-template" } } },
        "E2B desktop",
      ],
      [
        "media",
        {
          execution: {
            target: "local-cdp",
            desktop: { media: { camera: { source: "synthetic" } } },
          },
        },
        "execution.desktop.media",
      ],
      [
        "recording",
        { execution: { target: "local-cdp", desktop: { recording: { audio: false } } } },
        "execution.desktop.recording",
      ],
      [
        "public target without policy",
        { subject: { source: "app-url", appUrl: "https://example.com/" } },
        "must be loopback",
      ],
      [
        "network capture",
        { execution: { target: "local-cdp", network: true } },
        "execution.network",
      ],
    ];
    for (const [, overrides, expected] of cases) {
      const result = parseStudy({
        schema: STUDY_SCHEMA,
        id: "cdp-invalid",
        route: "computer-use",
        mode: "live",
        subject: { source: "app-url", appUrl },
        actor: { type: "computer-use", mission: "Test." },
        execution: { target: "local-cdp" },
        ...overrides,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.message).toContain(expected);
    }
  });

  it("plans local-cdp with host-browser requirement and zero E2B or Modal keys", () => {
    const config = parseLocalCdp({
      actor: {
        type: "computer-use",
        mission: "Save a note.",
        clock: { timeZone: "Asia/Tokyo" },
      },
    });
    const planned = planStudy(config, { cwd: process.cwd(), dryRun: false });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const plan = planned.planned.plan;
    expect(plan.route).toBe("computer-use");
    if (plan.route !== "computer-use") return;
    expect(plan.runner.desktop).toBe("local-cdp");
    expect(plan.requirements).toEqual([
      { kind: "host-browser" },
      { kind: "key", name: "OPENAI_API_KEY" },
    ]);

    const remote = planRemoteRun({
      config,
      plan,
      cwd: process.cwd(),
      studyPath: path.join(process.cwd(), "humanish/studies/example.yaml"),
      ceilingMs: 3_600_000,
      concurrentSandboxes: 10,
    });
    expect(remote.ok).toBe(false);
    if (!remote.ok) expect(remote.reason).toContain("this machine's browser");

    const withPrepareDesktop = normalizeRunStudyOptions(config, "computer-use", {
      cwd: process.cwd(),
      prepareDesktop: async () => {},
    });
    expect(withPrepareDesktop.ok).toBe(false);
  });

  it("refuses live preflight when no local Chrome or Chromium binary exists and forwards browser family", async () => {
    const findBrowser = vi.fn(async () => null);
    const rejection = await liveCuaRejection({
      caps: {},
      brain: { kind: "provider-key", vendor: "openai", model: "gpt-6.1-sol" },
      env: { OPENAI_API_KEY: "sk-synthetic" },
      requirements: [{ kind: "host-browser" }, { kind: "key", name: "OPENAI_API_KEY" }],
      externalCommsConfig: undefined,
      requestedBrowser: "chromium",
      findBrowser,
    });
    expect(findBrowser).toHaveBeenCalledWith({ OPENAI_API_KEY: "sk-synthetic" }, "chromium");
    expect(rejection?.code).toBe("HUMANISH_COMPUTER_USE_LOCAL_BROWSER_MISSING");
    expect(rejection?.message).toContain("HUMANISH_BROWSER_COMMAND");
  });
});

describe("prepareLocalCdpRun participant desktop adapter", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), "humanish-local-cdp-route-"));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("passes device dimensions, mobile emulation, pointer mode and records CDP geometry", async () => {
    const calls: Array<{ url: string; options: LocalCdpExecutorOptions }> = [];
    const createExecutor = vi.fn(
      async (url: string, options: LocalCdpExecutorOptions): Promise<LocalCdpExecutorHandle> => {
        calls.push({ url, options });
        const em = options.mobileEmulation;
        return fakeHandle({
          width: options.width ?? 1440,
          height: options.height ?? 950,
          readGeometry: async () => ({
            viewport: {
              width: em?.width ?? options.width ?? 1440,
              height: em?.height ?? options.height ?? 950,
              deviceScaleFactor: em?.deviceScaleFactor ?? 1,
            },
            browserWindow: {
              x: 0,
              y: 0,
              width: em?.width ?? options.width ?? 1440,
              height: em?.height ?? options.height ?? 950,
            },
            ...(em
              ? {
                  fidelity: {
                    userAgent: em.userAgent,
                    devicePixelRatio: em.deviceScaleFactor,
                    innerWidth: em.width,
                    innerHeight: em.height,
                    maxTouchPoints: 5,
                    coarsePointer: true,
                  },
                }
              : {}),
            appliedMethods: em
              ? ["Emulation.setDeviceMetricsOverride", "Emulation.setUserAgentOverride"]
              : [],
          }),
        });
      },
    );

    const config = parseLocalCdp({
      participants: [
        { id: "phone-01", device: "mobile" },
        { id: "desktop-01", device: "desktop" },
      ],
      execution: {
        target: "local-cdp",
        desktop: { fidelity: { mobileEmulation: true } },
      },
    });
    const prepared = prepareLocalCdpRun({ cwd, config, dryRun: false, createExecutor });
    const runs = plannedRuns(config);
    const warnings: string[][] = [[], []];
    const desktops = runs.map((run, index) =>
      prepared.localDesktop.desktop(run, warnings[index]!, {} as PreparedOutputRoot),
    );
    for (const desktop of desktops) {
      await desktop.prepare();
      await desktop.openSession();
      await desktop.finalize({ failed: false });
    }
    await prepared.close();

    expect(calls[0]?.options).toMatchObject({
      width: 414,
      height: 896,
      paced: true,
      pointer: "jump",
      mobileEmulation: { width: 414, height: 896, deviceScaleFactor: 3, touch: true },
    });
    expect(calls[1]?.options).toMatchObject({
      width: 1440,
      height: 950,
      paced: true,
      pointer: "glide",
    });
    expect(calls[1]?.options.mobileEmulation).toBeUndefined();

    const phoneEvidence = desktops[0]!.snapshot();
    expect(phoneEvidence.released).toBe(true);
    expect(phoneEvidence.desktopBrowser).toEqual({ requested: "default", resolved: "chrome" });
    expect(phoneEvidence.desktopGeometry?.viewport).toEqual({
      width: 414,
      height: 896,
      deviceScaleFactor: 3,
      source: "cdp",
    });
    expect(phoneEvidence.desktopGeometry?.fidelity?.resolved?.maxTouchPoints).toBe(5);
    expect(prepared.localDesktop.analysisRefusal()).toBeUndefined();
  });

  it("forwards explicit desktop.browser and bounds hung geometry reads during finalize", async () => {
    const receivedOptions: LocalCdpExecutorOptions[] = [];
    const closeSpy = vi.fn(async () => ({ status: "released" as const, userDataDirRemoved: true }));
    let readCount = 0;
    const createExecutor = vi.fn(async (_url: string, options: LocalCdpExecutorOptions) => {
      receivedOptions.push(options);
      return fakeHandle({
        browser: { executablePath: "/usr/bin/chromium", source: "system", familyLabel: "chromium" },
        readGeometry: async () => {
          readCount += 1;
          if (readCount === 1) {
            return {
              viewport: { width: 1440, height: 950, deviceScaleFactor: 1 },
              appliedMethods: [],
            };
          }
          // Simulate a wedged page during finalize; finalize must time out and still close Chromium.
          return await new Promise<never>(() => {});
        },
        close: closeSpy,
      });
    });

    const config = parseLocalCdp({
      execution: { target: "local-cdp", desktop: { browser: "chromium" } },
    });
    const prepared = prepareLocalCdpRun({ cwd, config, dryRun: false, createExecutor });
    const run = plannedRuns(config)[0]!;
    const warnings: string[] = [];
    const desktop = prepared.localDesktop.desktop(run, warnings, {} as PreparedOutputRoot);
    await desktop.prepare();
    expect(receivedOptions[0]?.browser).toBe("chromium");
    expect(desktop.snapshot().desktopBrowser).toEqual({
      requested: "chromium",
      resolved: "chromium",
    });

    const started = performance.now();
    await desktop.finalize({ failed: false });
    expect(performance.now() - started).toBeLessThan(3_500);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(desktop.snapshot().released).toBe(true);
    expect(desktop.snapshot().desktopGeometry?.viewport?.width).toBe(1440);
    await prepared.close();
  });
});

describe("prepareLocalCdpRun cleanup accounting", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), "humanish-local-cdp-cleanup-"));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("blocks automatic analysis when startup fails with unconfirmed browser cleanup", async () => {
    const config = parseLocalCdp();
    const createExecutor = vi.fn(async () => {
      throw new LocalCdpStartupError("navigation aborted", {
        status: "failed",
        userDataDirRemoved: false,
      });
    });
    const prepared = prepareLocalCdpRun({ cwd, config, dryRun: false, createExecutor });
    const warnings: string[] = [];
    const run = plannedRuns(config)[0]!;
    const desktop = prepared.localDesktop.desktop(run, warnings, {} as PreparedOutputRoot);
    await expect(desktop.prepare()).rejects.toThrow("navigation aborted");
    expect(desktop.snapshot().sandboxRelease?.state).toBe("unconfirmed");
    expect(prepared.localDesktop.analysisRefusal()).toBe("AUTOMATIC_ANALYSIS_CLEANUP_UNCONFIRMED");
    expect(warnings).toContain("Local CDP browser cleanup after startup failure is unconfirmed.");
    await prepared.close();
  });

  it("bounds hung initial geometry reads during prepare and confirms Chromium cleanup", async () => {
    const config = parseLocalCdp();
    const closeSpy = vi.fn(async () => ({ status: "released" as const, userDataDirRemoved: true }));
    const createExecutor = vi.fn(async () =>
      fakeHandle({
        readGeometry: async () => await new Promise<never>(() => {}),
        close: closeSpy,
      }),
    );
    const prepared = prepareLocalCdpRun({ cwd, config, dryRun: false, createExecutor });
    const warnings: string[] = [];
    const run = plannedRuns(config)[0]!;
    const desktop = prepared.localDesktop.desktop(run, warnings, {} as PreparedOutputRoot);

    const started = performance.now();
    await expect(desktop.prepare()).rejects.toThrow("Initial local CDP geometry read timed out.");
    expect(performance.now() - started).toBeLessThan(3_500);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(desktop.snapshot().released).toBe(true);
    expect(prepared.localDesktop.analysisRefusal()).toBeUndefined();
    await prepared.close();
  });

  it("blocks automatic analysis when browser or userDataDir cleanup is unconfirmed", async () => {
    const config = parseLocalCdp();
    const createExecutor = vi.fn(async () =>
      fakeHandle({
        close: async () => ({ status: "failed", userDataDirRemoved: false }),
      }),
    );
    const prepared = prepareLocalCdpRun({ cwd, config, dryRun: false, createExecutor });
    const warnings: string[] = [];
    const run = participantRun({
      id: "participant-01",
      index: 0,
      persona: { id: "first-time", traitsApplied: [], promptDigest: "synthetic" },
      instructions: "Save a note.",
      targetUrl: appUrl,
    });
    const desktop = prepared.localDesktop.desktop(run, warnings, {} as PreparedOutputRoot);
    await desktop.prepare();
    await desktop.finalize({ failed: false });
    expect(desktop.snapshot().released).toBe(false);
    expect(desktop.snapshot().sandboxRelease?.state).toBe("unconfirmed");
    expect(prepared.localDesktop.analysisRefusal()).toBe("AUTOMATIC_ANALYSIS_CLEANUP_UNCONFIRMED");
    expect(warnings).toContain("Local CDP browser cleanup is unconfirmed.");
    await prepared.close();
  });
});

describe("prepareLocalCdpRun startup interrupt teardown", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), "humanish-local-cdp-start-sig-"));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("awaits in-flight browser startup teardown before CLI signal shutdown exits", async () => {
    const config = parseLocalCdp();
    let startupTeardownFinished = false;
    let notifyCreateStarted!: () => void;
    const createStarted = new Promise<void>((resolve) => {
      notifyCreateStarted = resolve;
    });
    const createExecutor = vi.fn(
      async (_url: string, options: LocalCdpExecutorOptions): Promise<LocalCdpExecutorHandle> => {
        notifyCreateStarted();
        await new Promise<void>((resolve) => {
          options.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        await new Promise((resolve) => setTimeout(resolve, 40));
        startupTeardownFinished = true;
        throw new Error("aborted during launch");
      },
    );

    const listeners = new Map<string, Set<() => void>>();
    const signalTarget = {
      on(event: string, listener: () => void) {
        const set = listeners.get(event) ?? new Set<() => void>();
        set.add(listener);
        listeners.set(event, set);
      },
      removeListener(event: string, listener: () => void) {
        listeners.get(event)?.delete(listener);
      },
    };
    let exitedAfterTeardown = false;
    let resolveExit!: (code: number) => void;
    const exitPromise = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    const phase = beginRunSignalPhase(
      { writeErr: () => {} },
      {
        signalTarget,
        exit: (code) => {
          exitedAfterTeardown = startupTeardownFinished;
          resolveExit(code);
        },
        deadlineMs: 3_000,
      },
    );
    const prepared = prepareLocalCdpRun({ cwd, config, dryRun: false, createExecutor });
    try {
      const desktop = prepared.localDesktop.desktop(
        plannedRuns(config)[0]!,
        [],
        {} as PreparedOutputRoot,
      );
      const prepPromise = desktop.prepare().catch(() => undefined);
      await createStarted;
      for (const listener of listeners.get("SIGINT") ?? []) listener();
      expect(await exitPromise).toBe(130);
      expect(exitedAfterTeardown).toBe(true);
      await prepPromise;
    } finally {
      phase.end();
      await prepared.close();
    }
  });
});

describe("local-cdp bundle wording", () => {
  it("describes local-cdp runs truthfully in single-participant bundles", async () => {
    const trace: ActorTrace = {
      schema: ACTOR_TRACE_SCHEMA,
      provider: "openai-responses-cu",
      protocol: "cua-loop",
      lane: "computer-use",
      persona: { id: "first-time", traitsApplied: [], promptDigest: "digest" },
      redaction: { status: "passed", screenshots: "raw", notes: "synthetic" },
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:02.000Z",
      durationMs: 2_000,
      status: "passed",
      completionReason: "goal_satisfied",
      reason: "Done.",
      ids: {},
      counts: { turns: 1, actions: 0, screenshots: 0, reasonings: 0, messages: 0 },
      items: [],
      capabilities: {
        headless: true,
        structuredTrace: true,
        lanes: ["computer-use"],
        producesScreenshots: true,
        byoModel: false,
        preGrantableApprovals: false,
        inProcessTools: false,
        license: "proprietary",
      },
    };
    const session: CuaLoopResult = {
      status: trace.status,
      completionReason: trace.completionReason,
      reason: trace.reason,
      trace,
    };
    const bundle = buildSingleParticipantBundle({
      verdict: verdictForStatus(session.status),
      actorId: "computer-use",
      appUrl,
      subject: { source: "app-url", state: { provenance: "undeclared" } },
      run: {
        runId: "cua-2026-01-01T00-00-00-000Z-00000000",
        mode: "live",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      dryRun: false,
      studyId: "local-cdp-wording",
      mission: "Save a note.",
      persona: trace.persona,
      resolution: [1440, 950],
      screenshots: [],
      substrate: "local-cdp",
      session,
      traceArtifactPath: "actor.json",
      source: await buildRunSource({
        cwd: process.cwd(),
        humanishSource: "present",
        packageName: "humanish",
      }),
    });
    expect(bundle.simulations[0]?.summary).toContain("in a local Chromium browser over CDP");
    expect(bundle.events.find((event) => event.type === "cua-lab.subject.declared")?.message).toBe(
      "Subject app declared at http://127.0.0.1:4173/ (loopback, opened in a local Chromium browser over CDP).",
    );
  });
});
