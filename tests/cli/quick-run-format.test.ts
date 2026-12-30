import { describe, expect, it } from "vitest";

import { isComputerUseAdmissionLimitError } from "../../src/actors/computer-use/admission-limit.js";
import type { CuaProvider } from "../../src/actors/computer-use/loop.js";
import { API_COMPUTER_USE_CAPABILITIES } from "../../src/actors/computer-use/provider-http.js";
import {
  QUICK_RUN_SCHEMA,
  extractClosingSummary,
  formatQuickRunHuman,
  resolveQuickRunError,
  runQuickPostAnalysis,
  scrubQuickRunText,
  wrapQuickProvider,
  type QuickRunResult,
} from "../../src/cli/quick-run-format.js";

describe("quick-run URL scrubbing and error precedence", () => {
  it("scrubs query tokens and shorthand secrets without mutating clean normalized URLs or sub-paths", () => {
    const scrubbedErr = resolveQuickRunError({
      runOk: false,
      interrupted: false,
      verifyOk: true,
      analysisOk: true,
      outcomeError: {
        code: "HUMANISH_COMPUTER_USE_FAILED",
        message: "page.goto: net::ERR_SSL_PROTOCOL_ERROR at https://127.0.0.1:3000/cb?k=abc123#top",
      },
      navigationUrl: "https://127.0.0.1:3000/cb?k=abc123#top",
      displayUrl: "https://127.0.0.1:3000/cb",
    });
    expect(scrubbedErr?.message).not.toContain("abc123");
    expect(scrubbedErr?.message).not.toContain("#top");
    expect(scrubbedErr?.message).toContain("https://127.0.0.1:3000/cb");
    expect(
      scrubQuickRunText(
        "navigating to https://127.0.0.1:3000/cb?s=xyz9",
        "https://127.0.0.1:3000/cb?k=abc123",
        "https://127.0.0.1:3000/cb",
      ),
    ).not.toContain("xyz9");

    // Clean raw spellings (:3000, localhost:3000, http://localhost:3000, https://example.com) must
    // never double-expand normalized URLs or sub-paths, while shorthand queries scrub at boundaries.
    expect(
      scrubQuickRunText(
        "Could not reach http://localhost:3000/: connect ECONNREFUSED 127.0.0.1:3000",
        "http://localhost:3000/",
        "http://localhost:3000/",
        ":3000",
      ),
    ).toBe("Could not reach http://localhost:3000/: connect ECONNREFUSED 127.0.0.1:3000");
    expect(
      scrubQuickRunText(
        "Open http://localhost:3000/login",
        "http://localhost:3000/login",
        "http://localhost:3000/login",
        "localhost:3000/login",
      ),
    ).toBe("Open http://localhost:3000/login");
    expect(
      scrubQuickRunText(
        "Could not reach http://localhost:3000/: connect ECONNREFUSED 127.0.0.1:3000",
        "http://localhost:3000/",
        "http://localhost:3000/",
        "http://localhost:3000",
      ),
    ).toBe("Could not reach http://localhost:3000/: connect ECONNREFUSED 127.0.0.1:3000");
    expect(
      scrubQuickRunText(
        "Go to https://example.com/pricing",
        "https://example.com/",
        "https://example.com/",
        "https://example.com",
      ),
    ).toBe("Go to https://example.com/pricing");
    expect(
      scrubQuickRunText(
        "Open :3000/login?k=shortsecret77#top and http://localhost:3000/login?k=shortsecret77#top",
        "http://localhost:3000/login?k=shortsecret77#top",
        "http://localhost:3000/login",
        ":3000/login?k=shortsecret77#top",
      ),
    ).toBe("Open http://localhost:3000/login and http://localhost:3000/login");
    expect(
      scrubQuickRunText(
        "Open http://localhost:3000/login?k=1 and localhost:3000/login?k=1",
        "http://localhost:3000/login?k=1",
        "http://localhost:3000/login",
        "localhost:3000/login?k=1",
      ),
    ).toBe("Open http://localhost:3000/login and http://localhost:3000/login");
    // Clean shorthand target still strips query variants, and literal $&/$$ in paths never expand.
    expect(
      scrubQuickRunText(
        "Open :3000/login?k=abc123#top and localhost:3000/login?k=abc123",
        "http://localhost:3000/login",
        "http://localhost:3000/login",
        ":3000/login",
      ),
    ).toBe("Open :3000/login and localhost:3000/login");
    expect(
      scrubQuickRunText(
        "Open :3000/prices/$$/a$&b?k=xyz9",
        "http://localhost:3000/prices/$$/a$&b?k=xyz9",
        "http://localhost:3000/prices/$$/a$&b",
        ":3000/prices/$$/a$&b?k=xyz9",
      ),
    ).toBe("Open http://localhost:3000/prices/$$/a$&b");

    // Confirmed signal interruption takes precedence over secondary shutdown outcome errors.
    expect(
      resolveQuickRunError({
        runOk: false,
        interrupted: true,
        signalInterrupted: true,
        outcomeError: {
          code: "HUMANISH_COMPUTER_USE_FAILED",
          message: "browser target closed at https://127.0.0.1:3000/cb?k=abc123",
        },
        verifyOk: true,
        analysisOk: true,
        navigationUrl: "https://127.0.0.1:3000/cb?k=abc123",
        displayUrl: "https://127.0.0.1:3000/cb",
      }),
    ).toEqual({
      code: "HUMANISH_RUN_INTERRUPTED",
      message:
        "Quick-run was interrupted before finishing (browser target closed at https://127.0.0.1:3000/cb).",
    });
  });
});

describe("quick-run human formatting and summary extraction", () => {
  it("clarifies local_only verify status, prints observe --latest-quick, and keeps evidence on failed runs", () => {
    const base: QuickRunResult = {
      schema: QUICK_RUN_SCHEMA,
      ok: true,
      runId: "quick-2026-12-30T00-00-00Z-abc123",
      url: "http://localhost:3000/",
      mission: "Save a task",
      brain: {
        vendor: "openai",
        model: "gpt-6.1-terra",
        effort: "low",
        keyName: "OPENAI_API_KEY",
        keySource: "process env",
      },
      inputMode: "paced",
      wallTimeSec: 12.4,
      estimatedCostUsd: 0.0123,
      steps: 4,
      outcome: "passed",
      findings: ["Save button did nothing until Enter was pressed."],
      cacheDir: "/tmp/cache/quick-1",
      bundleDir: "/tmp/cache/quick-1/.humanish/runs/quick-1",
      observerPath: "/tmp/cache/quick-1/.humanish/runs/quick-1/observer/index.html",
      verify: { ok: true, shareSafety: "local_only", reasons: ["RAW_SCREENSHOTS"] },
    };

    const localText = formatQuickRunHuman(base);
    expect(localText).toContain("verify:   passed (local_only) (unredacted screenshots)");
    expect(localText).toContain("reopen:   humanish observe --latest-quick");
    expect(localText).toContain("(0 repo files written)");

    const shareReadyText = formatQuickRunHuman({
      ...base,
      verify: { ok: true, shareSafety: "share_ready" },
    });
    expect(shareReadyText).toContain("verify:   passed (share_ready)");
    expect(shareReadyText).not.toContain("(unredacted screenshots)");

    const failedWithBundle = formatQuickRunHuman({
      ...base,
      ok: false,
      outcome: "incomplete",
      analysis: {
        ok: true,
        status: "partial",
        provider: "anthropic",
        model: "claude-sonnet-5-6",
        findingsCount: 1,
        estimatedCostUsd: 0.04,
        dispatched: true,
        headlines: ["Save button gave no feedback"],
      },
      error: { code: "HUMANISH_QUICK_RUN_FAILED", message: "Stopped at turn cap." },
    });
    expect(failedWithBundle).toContain("humanish quick-run failed: Stopped at turn cap.");
    expect(failedWithBundle).toContain("partial coverage");
    expect(failedWithBundle).toContain("reopen:   humanish observe --latest-quick");
    expect(failedWithBundle).toContain("verify:   passed (local_only) (unredacted screenshots)");
  });

  it("extracts only structured findings and never guesses findings from ordinary summary prose", () => {
    const clean = extractClosingSummary({
      reason: "Completed.",
      items: [
        {
          id: "msg-1",
          kind: "message",
          lifecycle: "completed",
          title: "Closing summary",
          text: "I did not see any error and pressed enter to finish.",
        },
      ],
    });
    expect(clean.findings).toEqual([]);
    expect(clean.summary).toContain("I did not see any error");
  });
});

describe("quick-run provider proxy and post-run analysis limits", () => {
  it("forwards all inner provider properties through Proxy, enforces --turns on closing calls, and tracks rejections", async () => {
    const inner: CuaProvider = {
      id: "synthetic-anthropic",
      version: "claude-sonnet-5-6",
      capabilities: API_COMPUTER_USE_CAPABILITIES,
      requireReportedUsageForSpendCap: true,
      requestPolicy: "fail_closed",
      async nextTurn() {
        return {
          actions: [{ kind: "click", x: 10, y: 10 }],
          pendingSafetyChecks: [],
          done: false,
          usage: { input: 10, output: 5 },
        };
      },
      async debrief() {
        return { actions: [], pendingSafetyChecks: [], done: true, usage: { input: 5, output: 5 } };
      },
      async requestImpressions() {
        return { actions: [], pendingSafetyChecks: [], done: true, usage: { input: 5, output: 5 } };
      },
    };
    const wrapped = wrapQuickProvider(inner, { maxTurns: 1, onStep: () => {} });
    expect(wrapped.provider.requireReportedUsageForSpendCap).toBe(true);
    expect(wrapped.provider.requestPolicy).toBe("fail_closed");

    const req = {} as Parameters<CuaProvider["nextTurn"]>[0];
    const sig = new AbortController().signal;
    await wrapped.provider.nextTurn(req, sig);
    expect(wrapped.isUsageComplete()).toBe(true);
    for (const call of [
      () => wrapped.provider.nextTurn(req, sig),
      () => wrapped.provider.debrief!(req, sig),
      () => wrapped.provider.requestImpressions!(req, sig),
    ]) {
      let thrown: unknown;
      try {
        await call();
      } catch (error) {
        thrown = error;
      }
      expect(isComputerUseAdmissionLimitError(thrown)).toBe(true);
    }
    expect(wrapped.isUsageComplete()).toBe(true);

    let rejectCount = 0;
    const failingWrapped = wrapQuickProvider(
      {
        ...inner,
        async nextTurn() {
          rejectCount += 1;
          if (rejectCount === 1) {
            return {
              actions: [],
              pendingSafetyChecks: [],
              done: false,
              usage: { input: 10, output: 5 },
            };
          }
          throw new Error("provider socket closed mid-request");
        },
      },
      { onStep: () => {} },
    );
    await failingWrapped.provider.nextTurn(req, sig);
    expect(failingWrapped.isUsageComplete()).toBe(true);
    await expect(failingWrapped.provider.nextTurn(req, sig)).rejects.toThrow(/socket closed/);
    expect(failingWrapped.isUsageComplete()).toBe(false);

    const partialWrapped = wrapQuickProvider(
      {
        ...inner,
        async nextTurn() {
          return {
            actions: [],
            pendingSafetyChecks: [],
            done: true,
            usage: { input: 50 },
          };
        },
      },
      { onStep: () => {} },
    );
    await partialWrapped.provider.nextTurn(req, sig);
    expect(partialWrapped.isUsageComplete()).toBe(false);
  });

  it("enforces remaining --max-usd budget and cancellation in runQuickPostAnalysis", async () => {
    const brain = {
      vendor: "openai" as const,
      model: "gpt-6.1-terra",
      effort: "low" as const,
      apiKey: "synthetic-key",
      keyName: "OPENAI_API_KEY",
      keySource: "process env",
    };

    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await runQuickPostAnalysis({
      cacheDir: "/tmp/unused",
      runId: "quick-2026-12-30T00-00-00Z-abc123",
      brain,
      maxUsd: 0.5,
      participantCostUsd: 0.02,
      signal: aborted.signal,
      log: () => {},
    });
    expect(cancelled).toMatchObject({ ok: false, dispatched: false, estimatedCostUsd: 0 });
    expect(cancelled.error).toContain("cancelled");

    const unknownCost = await runQuickPostAnalysis({
      cacheDir: "/tmp/unused",
      runId: "quick-2026-12-30T00-00-00Z-abc123",
      brain,
      maxUsd: 0.1,
      participantCostUsd: null,
      log: () => {},
    });
    expect(unknownCost).toMatchObject({ ok: false, dispatched: false, estimatedCostUsd: null });
    expect(unknownCost.error).toContain("participant cost is unknown");

    const exhausted = await runQuickPostAnalysis({
      cacheDir: "/tmp/unused",
      runId: "quick-2026-12-30T00-00-00Z-abc123",
      brain,
      maxUsd: 0.1,
      participantCostUsd: 0.12,
      log: () => {},
    });
    expect(exhausted).toMatchObject({ ok: false, dispatched: false, estimatedCostUsd: 0 });
    expect(exhausted.error).toContain("--max-usd limit was already reached");
  });
});

describe("wrapQuickProvider continuing-turn usage tracking", () => {
  it("keeps usage incomplete while providerRequestPending is open and completes once settled usage arrives", async () => {
    let callIdx = 0;
    const continuingInner: CuaProvider = {
      id: "synthetic-gemini-live",
      version: "gemini-live-1",
      capabilities: API_COMPUTER_USE_CAPABILITIES,
      async nextTurn() {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            actions: [{ kind: "click", x: 10, y: 10 }],
            pendingSafetyChecks: [],
            done: false,
            providerRequestPending: true,
          };
        }
        if (callIdx === 2) {
          return {
            actions: [{ kind: "click", x: 15, y: 15 }],
            pendingSafetyChecks: [],
            done: false,
            usage: { input: 20, output: 10 },
            providerRequestPending: true,
          };
        }
        return {
          actions: [{ kind: "click", x: 20, y: 20 }],
          pendingSafetyChecks: [],
          done: false,
          usage: { input: 30, output: 10 },
        };
      },
    };
    const contWrapped = wrapQuickProvider(continuingInner, { maxTurns: 4, onStep: () => {} });
    const req = {} as Parameters<CuaProvider["nextTurn"]>[0];
    const sig = new AbortController().signal;
    await contWrapped.provider.nextTurn(req, sig);
    expect(contWrapped.isUsageComplete()).toBe(false);
    await contWrapped.provider.nextTurn(req, sig);
    expect(contWrapped.isUsageComplete()).toBe(false);
    expect(contWrapped.getUsage()).toEqual({ input: 20, output: 10 });
    await contWrapped.provider.nextTurn(req, sig);
    expect(contWrapped.isUsageComplete()).toBe(true);
    expect(contWrapped.getUsage()).toEqual({ input: 50, output: 20 });
  });
});
