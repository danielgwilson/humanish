import { describe, expect, it, vi } from "vitest";

import {
  createGeminiLiveProvider,
  type GeminiLiveProviderOptions,
} from "../../../src/actors/computer-use/gemini-live-provider.js";
import type { GeminiLiveSocket } from "../../../src/actors/computer-use/gemini-live-types.js";
import {
  computeModalityCostUsd,
  scrubToolArgs,
} from "../../../src/actors/computer-use/gemini-live-wire.js";

class FakeLiveSocket {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", { code: 1000 });
  }

  emit(type: string, event: unknown): void {
    const snapshot = Array.from(this.listeners.get(type) ?? []);
    for (const listener of snapshot) {
      listener(event);
    }
  }

  openAndSetup(): void {
    this.readyState = 1;
    this.emit("open", {});
    this.emit("message", { data: JSON.stringify({ setupComplete: {} }) });
  }

  serverJson(payload: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  serverRaw(data: unknown): void {
    this.emit("message", { data });
  }
}

function makeFakeJpeg(seed: number): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.alloc(32, seed & 0xff),
    Buffer.from([0xff, 0xd9]),
  ]);
}

function makeHarness(overrides: Partial<GeminiLiveProviderOptions> = {}) {
  const sockets: FakeLiveSocket[] = [];
  let nowMs = 10_000;
  const handle = createGeminiLiveProvider({
    apiKey: "test-gemini-key",
    initialSettleMs: 0,
    closingAudioWaitMs: 0,
    idlePollMs: 10_000,
    now: () => nowMs,
    delayFn: async (ms) => {
      nowMs += ms;
    },
    decodeGridFn: async (buf) => new Uint8Array(32 * 18).fill(buf[10] ?? 0),
    createWebSocket: () => {
      const sock = new FakeLiveSocket();
      sockets.push(sock);
      return sock as unknown as GeminiLiveSocket;
    },
    ...overrides,
  });
  return {
    handle,
    sockets,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("Gemini Live stall recovery, cancellations, async decode ordering, usage and deep scrubbing", () => {
  it("sends stall recovery nudges even when the screen is unchanged and fails closed after exhaustion", async () => {
    vi.useFakeTimers();
    try {
      const screen = makeFakeJpeg(1);
      const { handle, sockets, advance } = makeHarness();
      const controller = new AbortController();

      const turnPromise = handle.provider.nextTurn(
        {
          instructions: "Inspect app.",
          observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
        },
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(10);
      const sock = sockets[0]!;
      sock.openAndSetup();
      await vi.advanceTimersByTimeAsync(10);

      const beforeNudge = sock.sent.filter((m) => "clientContent" in m).length;
      // Trigger all 4 stall nudges on an unchanged screen, then let recovery exhaust cleanly.
      const settled = turnPromise.then(
        () => null,
        (err: unknown) => err,
      );
      for (let i = 0; i < 5; i += 1) {
        advance(8_000);
        await vi.advanceTimersByTimeAsync(2_100);
      }
      const failure = await settled;
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/stalled with no tool call/);

      const afterNudges = sock.sent.filter((m) => "clientContent" in m).length;
      expect(afterNudges - beforeNudge).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards a cancelled deferred finish call after a batched action and waits for the next tool call", async () => {
    const screen = makeFakeJpeg(2);
    const { handle, sockets } = makeHarness();
    const controller = new AbortController();

    const t1Promise = handle.provider.nextTurn(
      {
        instructions: "Click then finish.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      controller.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));

    sock.serverJson({
      toolCall: {
        functionCalls: [
          { id: "c-click", name: "click", args: { x: 200, y: 200 } },
          { id: "c-fin", name: "finish", args: { report: "premature finish" } },
        ],
      },
    });
    const t1 = await t1Promise;
    expect(t1.done).toBe(false);
    expect(t1.actions).toHaveLength(1);

    // Server cancels the deferred finish call before turn 2 runs.
    sock.serverJson({ toolCallCancellation: { ids: ["c-fin"] } });

    const t2Promise = handle.provider.nextTurn(
      {
        instructions: "Continue.",
        observation: {
          screenshot: makeFakeJpeg(3),
          url: "http://127.0.0.1:4123/",
          stateSignature: "s2",
        },
        previousExecution: { actions: [{ index: 0, status: "completed" }] },
      },
      controller.signal,
    );
    await new Promise((r) => setTimeout(r, 15));
    // Must not have completed prematurely; send a real replacement click.
    sock.serverJson({
      toolCall: {
        functionCalls: [{ id: "c-next", name: "click", args: { x: 300, y: 300 } }],
      },
    });
    const t2 = await t2Promise;
    expect(t2.done).toBe(false);
    expect(t2.actions).toHaveLength(1);
    await handle.provider.close?.();
  });
});

describe("Gemini Live closing-speech errors, ordered Blob decoding, incomplete usage and deep scrubbing", () => {
  it("propagates abort and socket close during closing speech instead of reporting success", async () => {
    const screen = makeFakeJpeg(4);

    // Case 1: AbortSignal fires during closingAudioWaitMs.
    const h1 = makeHarness({ closingAudioWaitMs: 500 });
    const c1 = new AbortController();
    const p1 = h1.handle.provider.nextTurn(
      {
        instructions: "Finish.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      c1.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    h1.sockets[0]!.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    h1.sockets[0]!.serverJson({
      toolCall: { functionCalls: [{ id: "f1", name: "finish", args: { report: "bye" } }] },
    });
    await new Promise((r) => setTimeout(r, 15));
    c1.abort();
    await expect(p1).rejects.toThrow(/aborted/);

    // Case 2: Unexpected WebSocket close during closingAudioWaitMs.
    const h2 = makeHarness({ closingAudioWaitMs: 500 });
    const c2 = new AbortController();
    const p2 = h2.handle.provider.nextTurn(
      {
        instructions: "Finish.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      c2.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    h2.sockets[0]!.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    h2.sockets[0]!.serverJson({
      toolCall: { functionCalls: [{ id: "f2", name: "finish", args: { report: "bye" } }] },
    });
    await new Promise((r) => setTimeout(r, 15));
    h2.sockets[0]!.emit("close", { code: 1006 });
    await expect(p2).rejects.toThrow(/WebSocket closed \(1006\)/);
  });

  it("serializes delayed binary Blob messages ahead of later tool calls and drops post-close decodes", async () => {
    const screen = makeFakeJpeg(5);
    const seenTranscripts: string[] = [];
    const { handle, sockets } = makeHarness({
      onTranscript: (entry) => seenTranscripts.push(entry.text),
    });
    const controller = new AbortController();

    const turnPromise = handle.provider.nextTurn(
      {
        instructions: "Narrate then finish.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      controller.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));

    // Craft a Blob whose text() resolves slowly (after a later synchronous JSON finish message).
    const slowBlob = new Blob([
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: "Spoken before finish." },
          turnComplete: true,
        },
      }),
    ]);
    const origText = slowBlob.text.bind(slowBlob);
    slowBlob.text = async () => {
      await new Promise((r) => setTimeout(r, 35));
      return origText();
    };
    sock.serverRaw(slowBlob);
    sock.serverJson({
      toolCall: {
        functionCalls: [{ id: "f-order", name: "finish", args: { report: "" } }],
      },
    });

    const turn = await turnPromise;
    expect(turn.done).toBe(true);
    expect(turn.message).toBe("Spoken before finish.");
    expect(seenTranscripts).toEqual(["Spoken before finish."]);
  });

  it("marks incomplete usageMetadata packets as incomplete instead of zero-cost and redacts over-depth tool args", async () => {
    // Deep nested secret beyond recursion depth 6 must be redacted, never returned raw.
    const deep: Record<string, unknown> = { secret: "synthetic-secret-deep" };
    let nested: Record<string, unknown> = deep;
    for (let i = 0; i < 8; i += 1) {
      nested = { child: nested };
    }
    const scrubbed = scrubToolArgs(nested, (t) => t.replace("synthetic-secret-deep", "[scrubbed]"));
    expect(JSON.stringify(scrubbed)).not.toContain("synthetic-secret-deep");
    expect(JSON.stringify(scrubbed)).toContain("[redacted-depth-limit]");

    // Incomplete usageMetadata ({} or prompt-only) keeps interactionUsageIncomplete true and omits turn.usage.
    const screen = makeFakeJpeg(6);
    const { handle, sockets } = makeHarness();
    const controller = new AbortController();
    const p1 = handle.provider.nextTurn(
      {
        instructions: "Test usage.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      controller.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sock.serverJson({ usageMetadata: {} });
    sock.serverJson({ usageMetadata: { promptTokenCount: 500 } });
    sock.serverJson({
      toolCall: { functionCalls: [{ id: "f-u", name: "finish", args: { report: "ok" } }] },
    });
    const t1 = await p1;
    expect(t1.usage).toBeUndefined();
    expect(handle.provider.interactionUsageIncomplete).toBe(true);

    // Details-only complete packet produces matching handle metrics and turn usage.
    const h2 = makeHarness();
    const p2 = h2.handle.provider.nextTurn(
      {
        instructions: "Details usage.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    h2.sockets[0]!.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    h2.sockets[0]!.serverJson({
      usageMetadata: {
        promptTokensDetails: [{ modality: "IMAGE", tokenCount: 1200 }],
        responseTokensDetails: [{ modality: "AUDIO", tokenCount: 300 }],
      },
    });
    h2.sockets[0]!.serverJson({
      toolCall: { functionCalls: [{ id: "f-u2", name: "finish", args: { report: "ok" } }] },
    });
    const t2 = await p2;
    expect(t2.usage).toMatchObject({ input: 1200, output: 300 });
    expect(h2.handle.getMetrics()).toMatchObject({ inputTokens: 1200, outputTokens: 300 });
    expect(h2.handle.provider.interactionUsageIncomplete).toBe(false);
  });
});

describe("Gemini Live zero/thought usage, malformed details, closed connect and failed batch finish", () => {
  it("infers response tokens alongside thoughts, rejects zero-only usage, and survives malformed detail arrays", async () => {
    const screen = makeFakeJpeg(7);

    // Zero-only usage packet must not mark usage complete or report $0.
    const hZero = makeHarness();
    const pZero = hZero.handle.provider.nextTurn(
      {
        instructions: "Zero usage.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    hZero.sockets[0]!.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    hZero.sockets[0]!.serverJson({
      usageMetadata: { promptTokenCount: 0, responseTokenCount: 0 },
    });
    hZero.sockets[0]!.serverJson({
      toolCall: { functionCalls: [{ id: "fz", name: "finish", args: { report: "done" } }] },
    });
    const tZero = await pZero;
    expect(tZero.usage).toBeUndefined();
    expect(hZero.handle.provider.interactionUsageIncomplete).toBe(true);
    expect(hZero.handle.estimateModalityCostUsd(60).estimatedCostUsd).toBeGreaterThan(0);

    // Thoughts + totalTokenCount without responseTokenCount infers remaining response tokens,
    // and malformed promptTokensDetails ({} / [null]) never throws in getMetrics().
    const hThought = makeHarness();
    const pThought = hThought.handle.provider.nextTurn(
      {
        instructions: "Thoughts usage.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    hThought.sockets[0]!.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    hThought.sockets[0]!.serverJson({
      usageMetadata: {
        promptTokenCount: 1000,
        thoughtsTokenCount: 50,
        totalTokenCount: 1250,
        promptTokensDetails: {} as unknown,
        responseTokensDetails: [null] as unknown,
      },
    });
    hThought.sockets[0]!.serverJson({
      toolCall: { functionCalls: [{ id: "ft", name: "finish", args: { report: "done" } }] },
    });
    const tThought = await pThought;
    expect(tThought.usage).toMatchObject({ input: 1000, output: 250 });
    expect(hThought.handle.getMetrics()).toMatchObject({ inputTokens: 1000, outputTokens: 250 });
  });

  it("rejects connect after close and discards deferred finish when batched browser action fails", async () => {
    const screen = makeFakeJpeg(8);

    // Closing before first nextTurn must reject without opening a WebSocket.
    const hClosed = makeHarness();
    await hClosed.handle.provider.close?.();
    await expect(
      hClosed.handle.provider.nextTurn(
        {
          instructions: "Too late.",
          observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/session closed/);
    expect(hClosed.sockets).toHaveLength(0);

    // Batched click + finish where click fails must discard deferred finish and let model recover.
    const hBatch = makeHarness();
    const ctrl = new AbortController();
    const p1 = hBatch.handle.provider.nextTurn(
      {
        instructions: "Submit.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      ctrl.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock = hBatch.sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sock.serverJson({
      toolCall: {
        functionCalls: [
          { id: "c-bad", name: "click", args: { x: 200, y: 200 } },
          { id: "c-fin-bad", name: "finish", args: { report: "Submitted successfully" } },
        ],
      },
    });
    const t1 = await p1;
    expect(t1.done).toBe(false);

    const p2 = hBatch.handle.provider.nextTurn(
      {
        instructions: "Submit.",
        observation: {
          screenshot: makeFakeJpeg(9),
          url: "http://127.0.0.1:4123/",
          stateSignature: "s2",
        },
        previousExecution: { actions: [{ index: 0, status: "not_dispatched" }] },
      },
      ctrl.signal,
    );
    await new Promise((r) => setTimeout(r, 15));
    const toolResps = sock.sent.filter((m) => "toolResponse" in m);
    expect(JSON.stringify(toolResps[0])).toContain("Deferred finish discarded");
    sock.serverJson({
      toolCall: {
        functionCalls: [{ id: "c-retry", name: "click", args: { x: 400, y: 400 } }],
      },
    });
    const t2 = await p2;
    expect(t2.done).toBe(false);
    expect(t2.actions).toHaveLength(1);
    await hBatch.handle.provider.close?.();
  });
});

describe("Gemini Live invalid finish batch, missing acks, usage total reconciliation and explicit close wake", () => {
  it("rejects finish batched with invalid click and attaches recovery screenshot on failed batch", async () => {
    const screen = makeFakeJpeg(10);
    const { handle, sockets } = makeHarness();
    const ctrl = new AbortController();
    const p1 = handle.provider.nextTurn(
      {
        instructions: "Click button.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      ctrl.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));

    // Invalid click + finish must not complete; must return failed tool responses with screen frame.
    sock.serverJson({
      toolCall: {
        functionCalls: [
          { id: "c-inv", name: "click", args: {} },
          { id: "c-fin-inv", name: "finish", args: { report: "Done" } },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const sentResponses = sock.sent.filter((m) => "toolResponse" in m);
    expect(sentResponses).toHaveLength(1);
    expect(JSON.stringify(sentResponses[0])).toContain("Deferred finish discarded");
    expect(JSON.stringify(sentResponses[0])).toContain("inlineData");

    // Model recovers with a valid finish.
    sock.serverJson({
      toolCall: { functionCalls: [{ id: "c-ok-fin", name: "finish", args: { report: "Fixed" } }] },
    });
    const t1 = await p1;
    expect(t1.done).toBe(true);
    expect(t1.message).toBe("Fixed");
  });

  it("reconciles unexplained usage totalTokenCount, preserves verified packets across mixed deltas, and wakes close()", async () => {
    const screen = makeFakeJpeg(11);
    const h = makeHarness({ closingAudioWaitMs: 500 });
    const p = h.handle.provider.nextTurn(
      {
        instructions: "Usage and close.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock = h.sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));

    // Packet 1: complete (1000 in, 200 out, 1200 total).
    sock.serverJson({
      usageMetadata: { promptTokenCount: 1000, responseTokenCount: 200, totalTokenCount: 1200 },
    });
    // Packet 2: unexplained total discrepancy (1000 in, 0 out, 1500 total -> incomplete!).
    sock.serverJson({
      usageMetadata: { promptTokenCount: 1000, responseTokenCount: 0, totalTokenCount: 1500 },
    });
    sock.serverJson({
      toolCall: { functionCalls: [{ id: "c-act", name: "click", args: { x: 100, y: 100 } }] },
    });
    const t1 = await p;
    expect(t1.usage).toMatchObject({ input: 1000, output: 200 });
    expect(h.handle.provider.interactionUsageIncomplete).toBe(true);

    // Next turn with missing previousExecution acknowledgement must not accept a deferred finish.
    const p2 = h.handle.provider.nextTurn(
      {
        instructions: "Finish.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s2" },
      },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 15));
    const resp = sock.sent.filter((m) => "toolResponse" in m).at(-1);
    expect(JSON.stringify(resp)).toContain("acknowledgement was missing");
    // Explicit close() wakes pending wait cleanly.
    await h.handle.provider.close?.();
    await expect(p2).rejects.toThrow(/session closed/);
  });
});

describe("Gemini Live cancelled prerequisites, goAway disconnects and per-turn usage tracking", () => {
  it("invalidates deferred finish when a prerequisite action in the same batch is cancelled", async () => {
    const screen = makeFakeJpeg(12);
    const { handle, sockets } = makeHarness();
    const ctrl = new AbortController();
    const p1 = handle.provider.nextTurn(
      {
        instructions: "Click then finish.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      ctrl.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));

    sock.serverJson({
      toolCall: {
        functionCalls: [
          { id: "c-prereq", name: "click", args: { x: 200, y: 200 } },
          { id: "c-fin-prereq", name: "finish", args: { report: "Should not finish" } },
        ],
      },
    });
    const t1 = await p1;
    expect(t1.done).toBe(false);

    // Server cancels the prerequisite click (not the finish call itself).
    sock.serverJson({ toolCallCancellation: { ids: ["c-prereq"] } });

    const p2 = handle.provider.nextTurn(
      {
        instructions: "Continue.",
        observation: {
          screenshot: makeFakeJpeg(13),
          url: "http://127.0.0.1:4123/",
          stateSignature: "s2",
        },
        previousExecution: { actions: [{ index: 0, status: "completed" }] },
      },
      ctrl.signal,
    );
    await new Promise((r) => setTimeout(r, 20));
    const resp = sock.sent.filter((m) => "toolResponse" in m).at(-1);
    expect(JSON.stringify(resp)).toContain("c-fin-prereq");
    expect(JSON.stringify(resp)).toContain("was cancelled");

    sock.serverJson({
      toolCall: {
        functionCalls: [{ id: "c-final", name: "finish", args: { report: "Verified" } }],
      },
    });
    const t2 = await p2;
    expect(t2.done).toBe(true);
    expect(t2.message).toBe("Verified");
  });

  it("includes goAway notice in terminal disconnect errors and flags unbilled later turns", async () => {
    // Partial prompt-only usage packets are excluded from modality cost estimates.
    const partialOnly = computeModalityCostUsd([{ promptTokenCount: 1500 }], 60);
    expect(partialOnly.usageTurns).toBe(0);
    expect(partialOnly.estimatedCostUsd).toBeGreaterThan(0);

    // goAway followed by unexpected close surfaces goAway context on the terminal error.
    const screen = makeFakeJpeg(14);
    const h1 = makeHarness();
    const p1 = h1.handle.provider.nextTurn(
      {
        instructions: "Check goAway.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock1 = h1.sockets[0]!;
    sock1.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sock1.serverJson({ goAway: { timeLeft: "5s" } });
    sock1.emit("close", { code: 1000 });
    await expect(p1).rejects.toThrow(/goAway \(timeLeft=5s\)/);

    // Valid usage on turn 1 followed by unbilled turn 2 marks interactionUsageIncomplete true.
    const h2 = makeHarness();
    const ctrl = new AbortController();
    const t1p = h2.handle.provider.nextTurn(
      {
        instructions: "Two turns.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      ctrl.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock2 = h2.sockets[0]!;
    sock2.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sock2.serverJson({
      usageMetadata: { promptTokenCount: 1000, responseTokenCount: 200, totalTokenCount: 1200 },
    });
    sock2.serverJson({
      toolCall: { functionCalls: [{ id: "c-t1", name: "click", args: { x: 100, y: 100 } }] },
    });
    await t1p;
    expect(h2.handle.provider.interactionUsageIncomplete).toBe(false);

    const t2p = h2.handle.provider.nextTurn(
      {
        instructions: "Two turns.",
        observation: {
          screenshot: makeFakeJpeg(15),
          url: "http://127.0.0.1:4123/",
          stateSignature: "s2",
        },
        previousExecution: { actions: [{ index: 0, status: "completed" }] },
      },
      ctrl.signal,
    );
    await new Promise((r) => setTimeout(r, 15));
    // Turn 2 emits finish without any usageMetadata packet.
    sock2.serverJson({
      toolCall: { functionCalls: [{ id: "c-t2", name: "finish", args: { report: "Done" } }] },
    });
    const t2 = await t2p;
    expect(t2.done).toBe(true);
    expect(h2.handle.provider.interactionUsageIncomplete).toBe(true);
  });
});
