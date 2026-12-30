import { describe, expect, it } from "vitest";

import {
  createGeminiLiveProvider,
  type GeminiLiveProviderOptions,
} from "../../../src/actors/computer-use/gemini-live-provider.js";
import type { GeminiLiveSocket } from "../../../src/actors/computer-use/gemini-live-types.js";
import { runComputerUseLoopWithTaps } from "../../../src/actors/computer-use/loop.js";
import { defaultRedactionHooks } from "../../../src/evidence/redaction.js";
import { estimateActorCost } from "../../../src/run/pricing.js";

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
    for (const listener of Array.from(this.listeners.get(type) ?? [])) listener(event);
  }

  openAndSetup(): void {
    this.readyState = 1;
    this.emit("open", {});
    this.emit("message", { data: JSON.stringify({ setupComplete: {} }) });
  }

  serverJson(payload: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(payload) });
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
  return { handle, sockets };
}

describe("Gemini Live queued cancellation, duplicate finish, closing audio billing and retained narration", () => {
  it("rejects queued finish batches whose prerequisite was cancelled and balances duplicate finish calls", async () => {
    const screen = makeFakeJpeg(16);
    const { handle, sockets } = makeHarness();
    const ctrl = new AbortController();
    const p1 = handle.provider.nextTurn(
      {
        instructions: "Act then finish.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      ctrl.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sock.serverJson({
      toolCall: { functionCalls: [{ id: "c-a", name: "click", args: { x: 100, y: 100 } }] },
    });
    await p1;

    // While turn 1's action executes, server queues [click B, finish F], then cancels B.
    sock.serverJson({
      toolCall: {
        functionCalls: [
          { id: "c-b", name: "click", args: { x: 200, y: 200 } },
          { id: "c-f-queued", name: "finish", args: { report: "Premature queued finish" } },
        ],
      },
    });
    sock.serverJson({ toolCallCancellation: { ids: ["c-b"] } });

    const p2 = handle.provider.nextTurn(
      {
        instructions: "Continue.",
        observation: {
          screenshot: makeFakeJpeg(17),
          url: "http://127.0.0.1:4123/",
          stateSignature: "s2",
        },
        previousExecution: { actions: [{ index: 0, status: "completed" }] },
      },
      ctrl.signal,
    );
    await new Promise((r) => setTimeout(r, 20));
    const queuedResp = sock.sent.filter((m) => "toolResponse" in m).at(-1);
    expect(JSON.stringify(queuedResp)).toContain("c-f-queued");
    expect(JSON.stringify(queuedResp)).toContain("was cancelled");

    // Duplicate finish calls in one batch must both receive failed tool responses before recovery.
    sock.serverJson({
      toolCall: {
        functionCalls: [
          { id: "c-dup-1", name: "finish", args: { report: "First" } },
          { id: "c-dup-2", name: "finish", args: { report: "Second" } },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const dupResp = sock.sent.filter((m) => "toolResponse" in m).at(-1);
    expect(JSON.stringify(dupResp)).toContain("c-dup-1");
    expect(JSON.stringify(dupResp)).toContain("c-dup-2");

    sock.serverJson({
      toolCall: { functionCalls: [{ id: "c-ok", name: "finish", args: { report: "Final" } }] },
    });
    const t2 = await p2;
    expect(t2.done).toBe(true);
    expect(t2.message).toBe("Final");
  });

  it("tracks unbilled closing audio, undrained post-action usage on close, and retains spoken narration with finish report", async () => {
    const screen = makeFakeJpeg(18);
    // Case 1: Closing audio with no usageMetadata marks interactionUsageIncomplete and retains transcript.
    const h1 = makeHarness({ closingAudioWaitMs: 30 });
    const p1 = h1.handle.provider.nextTurn(
      {
        instructions: "Narrate and finish.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock1 = h1.sockets[0]!;
    sock1.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sock1.serverJson({
      usageMetadata: { promptTokenCount: 1000, responseTokenCount: 200, totalTokenCount: 1200 },
    });
    sock1.serverJson({
      serverContent: { outputTranscription: { text: "Looking at the form." }, turnComplete: true },
    });
    sock1.serverJson({
      toolCall: {
        functionCalls: [{ id: "c-fin-1", name: "finish", args: { report: "Summary." } }],
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    // Closing audio arrives after finish ack with no accompanying usageMetadata.
    sock1.serverJson({
      serverContent: {
        modelTurn: {
          parts: [
            { inlineData: { mimeType: "audio/pcm", data: Buffer.alloc(16).toString("base64") } },
          ],
        },
        outputTranscription: { text: "All done now." },
      },
    });
    const t1 = await p1;
    expect(t1.done).toBe(true);
    expect(t1.message).toContain("Summary.");
    expect(t1.message).toContain("Looking at the form.");
    expect(t1.message).toContain("All done now.");
    expect(h1.handle.provider.interactionUsageIncomplete).toBe(true);

    // Case 2: Complete usage arriving after last returned action and never drained marks close incomplete.
    const h2 = makeHarness();
    const p2 = h2.handle.provider.nextTurn(
      {
        instructions: "One click.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock2 = h2.sockets[0]!;
    sock2.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sock2.serverJson({
      usageMetadata: { promptTokenCount: 1000, responseTokenCount: 200, totalTokenCount: 1200 },
    });
    sock2.serverJson({
      toolCall: { functionCalls: [{ id: "c-act-last", name: "click", args: { x: 100, y: 100 } }] },
    });
    await p2;
    sock2.serverJson({
      usageMetadata: { promptTokenCount: 1200, responseTokenCount: 250, totalTokenCount: 1450 },
    });
    await new Promise((r) => setTimeout(r, 10));
    await h2.handle.provider.close?.();
    expect(h2.handle.provider.interactionUsageIncomplete).toBe(true);
  });
});

describe("Gemini Live post-toolCall usageMetadata settle wait", () => {
  it("awaits usageMetadata and trailing narration arriving after toolCall so spend-capped turns get complete usage", async () => {
    const screen = makeFakeJpeg(19);
    const { handle, sockets } = makeHarness({ usageSettleWaitMs: 250 });
    const ctrl = new AbortController();
    const p1 = handle.provider.nextTurn(
      {
        instructions: "Click once.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      ctrl.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));

    // Real Gemini Live wire order: toolCall arrives first, trailing speech + usageMetadata arrive ~35ms later.
    sock.serverJson({
      serverContent: { outputTranscription: { text: "Clicking save " } },
    });
    sock.serverJson({
      toolCall: { functionCalls: [{ id: "c-settle", name: "click", args: { x: 500, y: 500 } }] },
    });
    await new Promise((r) => setTimeout(r, 35));
    sock.serverJson({
      serverContent: { outputTranscription: { text: "now." }, turnComplete: true },
    });
    sock.serverJson({
      usageMetadata: {
        promptTokenCount: 200,
        responseTokenCount: 80,
        thoughtsTokenCount: 120,
        totalTokenCount: 400,
      },
    });
    const t1 = await p1;
    expect(t1.done).toBe(false);
    expect(t1.usage).toMatchObject({ input: 200, output: 200 });
    expect(t1.message).toBe("Clicking save now.");
    expect(handle.provider.interactionUsageIncomplete).toBe(false);
    await handle.provider.close?.();
  });

  it("marks silent chained tool calls as providerRequestPending until combined usageMetadata settles, and fails closed past the ceiling or on close", async () => {
    const screen = makeFakeJpeg(20);
    const { handle, sockets } = makeHarness({ usageSettleWaitMs: 25 });
    const ctrl = new AbortController();
    const obs = (sig: string) => ({
      instructions: "Chain tools.",
      observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: sig },
      previousExecution: { actions: [{ index: 0, status: "completed" as const }] },
    });

    // Turn 1: silent chained toolCall (no usageMetadata yet) -> providerRequestPending: true.
    const p1 = handle.provider.nextTurn(obs("s1"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sock.serverJson({
      toolCall: { functionCalls: [{ id: "c-chain-1", name: "click", args: { x: 200, y: 200 } }] },
    });
    const t1 = await p1;
    expect(t1.providerRequestPending).toBe(true);
    expect(t1.usage).toBeUndefined();
    expect(handle.provider.interactionUsageIncomplete).toBe(false);

    // Turn 2: server emits next toolCall + combined usageMetadata covering both turns -> settled.
    const p2 = handle.provider.nextTurn(obs("s2"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    sock.serverJson({
      toolCall: { functionCalls: [{ id: "c-chain-2", name: "type", args: { text: "ok" } }] },
    });
    sock.serverJson({
      usageMetadata: { promptTokenCount: 1500, responseTokenCount: 200, totalTokenCount: 1700 },
    });
    const t2 = await p2;
    expect(t2.providerRequestPending).toBeUndefined();
    expect(t2.usage).toMatchObject({ input: 1500, output: 200 });
    expect(handle.provider.interactionUsageIncomplete).toBe(false);

    // Turn 3..15 without any usageMetadata -> exceeds ceiling (12 pending turns) and fails closed.
    for (let i = 3; i <= 15; i += 1) {
      const pi = handle.provider.nextTurn(obs(`s${i}`), ctrl.signal);
      await new Promise((r) => setTimeout(r, 10));
      sock.serverJson({
        toolCall: {
          functionCalls: [{ id: `c-chain-${i}`, name: "click", args: { x: 100, y: 100 } }],
        },
      });
      const ti = await pi;
      if (i <= 14) {
        expect(ti.providerRequestPending).toBe(true);
      } else {
        expect(ti.providerRequestPending).toBeUndefined();
        expect(handle.provider.interactionUsageIncomplete).toBe(true);
      }
    }
    await handle.provider.close?.();

    // Closing while a continuing turn is still pending also marks interactionUsageIncomplete true.
    const hClose = makeHarness({ usageSettleWaitMs: 25 });
    const pc = hClose.handle.provider.nextTurn(obs("sc1"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    hClose.sockets[0]!.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    hClose.sockets[0]!.serverJson({
      toolCall: { functionCalls: [{ id: "c-open", name: "click", args: { x: 100, y: 100 } }] },
    });
    const tc = await pc;
    expect(tc.providerRequestPending).toBe(true);
    await hClose.handle.provider.close?.();
    expect(hClose.handle.provider.interactionUsageIncomplete).toBe(true);
  });
});

describe("Gemini Live settle silence bailout, cancellation bounds, and strict turn boundaries", () => {
  const obs = (screen: Buffer, sig: string) => ({
    instructions: "Act.",
    observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: sig },
    previousExecution: { actions: [{ index: 0, status: "completed" as const }] },
  });

  it("bails early on silence, re-arms silence on incoming audio/transcript, and settles silent finish during closing wait", async () => {
    const screen = makeFakeJpeg(21);
    const ctrl = new AbortController();

    // 1) Silence bailout (< waitMs) returns promptly without burning the full cap.
    const hSilent = makeHarness({ usageSettleWaitMs: 300, usageSettleSilenceMs: 25 });
    const ps = hSilent.handle.provider.nextTurn(obs(screen, "s1"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    hSilent.sockets[0]!.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    const t0 = Date.now();
    hSilent.sockets[0]!.serverJson({
      toolCall: { functionCalls: [{ id: "c-sil", name: "click", args: { x: 100, y: 100 } }] },
    });
    const ts = await ps;
    expect(ts.providerRequestPending).toBe(true);
    expect(Date.now() - t0).toBeLessThan(180);
    await hSilent.handle.provider.close?.();

    // 2) Activity re-arms silence window so delayed usageMetadata past silenceMs still lands.
    const hSpeak = makeHarness({ usageSettleWaitMs: 400, usageSettleSilenceMs: 40 });
    const pa = hSpeak.handle.provider.nextTurn(obs(screen, "s1"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    const sockA = hSpeak.sockets[0]!;
    sockA.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sockA.serverJson({
      toolCall: { functionCalls: [{ id: "c-spk", name: "click", args: { x: 100, y: 100 } }] },
    });
    await new Promise((r) => setTimeout(r, 20));
    sockA.serverJson({ serverContent: { outputTranscription: { text: "Still talking " } } });
    await new Promise((r) => setTimeout(r, 25));
    sockA.serverJson({
      serverContent: { outputTranscription: { text: "and done." }, turnComplete: true },
    });
    await new Promise((r) => setTimeout(r, 15));
    sockA.serverJson({
      usageMetadata: { promptTokenCount: 300, responseTokenCount: 100, totalTokenCount: 400 },
    });
    const ta = await pa;
    expect(ta.providerRequestPending).toBeUndefined();
    expect(ta.usage).toMatchObject({ input: 300, output: 100 });
    expect(ta.message).toBe("Still talking and done.");
    await hSpeak.handle.provider.close?.();

    // 3) Silent finish whose usage arrives during closingAudioWaitMs after finishAck settles cleanly.
    const hFin = makeHarness({
      closingAudioWaitMs: 200,
      usageSettleWaitMs: 20,
      usageSettleSilenceMs: 15,
    });
    const pf = hFin.handle.provider.nextTurn(obs(screen, "s1"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    const sockF = hFin.sockets[0]!;
    sockF.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sockF.serverJson({
      toolCall: { functionCalls: [{ id: "f-sil", name: "finish", args: { report: "Done." } }] },
    });
    await new Promise((r) => setTimeout(r, 45));
    sockF.serverJson({
      serverContent: { outputTranscription: { text: "All finished." }, turnComplete: true },
    });
    sockF.serverJson({
      usageMetadata: { promptTokenCount: 500, responseTokenCount: 90, totalTokenCount: 590 },
    });
    const tf = await pf;
    await hFin.handle.provider.close?.();
    expect(sockF.closed).toBe(true);
    expect(tf.done).toBe(true);
    expect(tf.usage).toMatchObject({ input: 500, output: 90 });
    expect(hFin.handle.provider.interactionUsageIncomplete).toBe(false);
  });
});

describe("Gemini Live strict unbilled-turn boundaries, cancellation ceiling, and spend-capped loop", () => {
  const obs = (screen: Buffer, sig: string) => ({
    instructions: "Act.",
    observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: sig },
    previousExecution: { actions: [{ index: 0, status: "completed" as const }] },
  });

  it("rejects completed unbilled turns, isolates late Turn A usage from silent Turn B, and bounds cancelled batches", async () => {
    const screen = makeFakeJpeg(22);
    const ctrl = new AbortController();

    // 1) Completed turn without usageMetadata must stay incomplete even if the next turn is billed.
    const hComp = makeHarness({ usageSettleWaitMs: 20 });
    const pc1 = hComp.handle.provider.nextTurn(obs(screen, "s1"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    const sockC = hComp.sockets[0]!;
    sockC.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sockC.serverJson({
      toolCall: { functionCalls: [{ id: "c-u1", name: "click", args: { x: 100, y: 100 } }] },
    });
    sockC.serverJson({ serverContent: { turnComplete: true } });
    const tc1 = await pc1;
    expect(tc1.providerRequestPending).toBeUndefined();
    expect(hComp.handle.provider.interactionUsageIncomplete).toBe(true);
    const pc2 = hComp.handle.provider.nextTurn(obs(screen, "s2"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    sockC.serverJson({
      toolCall: { functionCalls: [{ id: "c-u2", name: "finish", args: { report: "Done" } }] },
    });
    sockC.serverJson({
      usageMetadata: { promptTokenCount: 400, responseTokenCount: 50, totalTokenCount: 450 },
    });
    await pc2;
    expect(hComp.handle.provider.interactionUsageIncomplete).toBe(true);

    // 2) Late Turn A usage is drained immediately on Turn B for spend caps while Turn B stays pending.
    const hLate = makeHarness({ usageSettleWaitMs: 20 });
    const pl1 = hLate.handle.provider.nextTurn(obs(screen, "s1"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    const sockL = hLate.sockets[0]!;
    sockL.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sockL.serverJson({
      toolCall: { functionCalls: [{ id: "c-la", name: "click", args: { x: 100, y: 100 } }] },
    });
    const tl1 = await pl1;
    expect(tl1.providerRequestPending).toBe(true);
    // Turn A usage arrives while browser is executing Turn A.
    sockL.serverJson({
      usageMetadata: { promptTokenCount: 600, responseTokenCount: 100, totalTokenCount: 700 },
    });
    const pl2 = hLate.handle.provider.nextTurn(obs(screen, "s2"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    sockL.serverJson({
      toolCall: { functionCalls: [{ id: "c-lb", name: "type", args: { text: "hi" } }] },
    });
    const tl2 = await pl2;
    expect(tl2.providerRequestPending).toBe(true);
    expect(tl2.usage).toMatchObject({ input: 600, output: 100 });
    const pl3 = hLate.handle.provider.nextTurn(obs(screen, "s3"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    sockL.serverJson({
      toolCall: { functionCalls: [{ id: "c-lc", name: "finish", args: { report: "All good" } }] },
    });
    sockL.serverJson({
      usageMetadata: { promptTokenCount: 800, responseTokenCount: 120, totalTokenCount: 920 },
    });
    const tl3 = await pl3;
    await hLate.handle.provider.close?.();
    expect(sockL.closed).toBe(true);
    expect(tl3.usage).toMatchObject({ input: 800, output: 120 });
    expect(hLate.handle.provider.interactionUsageIncomplete).toBe(false);

    // 3) Fully cancelled billed turn resets flags so a silent regenerated action stays pending;
    // mid-settle cancel invalidates co-emitted finish; repeated cancelled batches throw.
    const hReset = makeHarness({ usageSettleWaitMs: 35 });
    const pReset = hReset.handle.provider.nextTurn(obs(screen, "s1"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    const sockR = hReset.sockets[0]!;
    sockR.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sockR.serverJson({
      toolCall: { functionCalls: [{ id: "c-drop", name: "click", args: { x: 40, y: 40 } }] },
    });
    await new Promise((r) => setTimeout(r, 8));
    sockR.serverJson({ toolCallCancellation: { ids: ["c-drop"] } });
    sockR.serverJson({
      serverContent: { turnComplete: true },
      usageMetadata: { promptTokenCount: 250, responseTokenCount: 50, totalTokenCount: 300 },
    });
    await new Promise((r) => setTimeout(r, 10));
    sockR.serverJson({
      toolCall: { functionCalls: [{ id: "c-regen", name: "click", args: { x: 80, y: 80 } }] },
    });
    const tReset = await pReset;
    expect(tReset.providerRequestPending).toBe(true);
    expect(tReset.usage).toMatchObject({ input: 250, output: 50 });
    await hReset.handle.provider.close?.();
    expect(sockR.closed).toBe(true);
    expect(hReset.handle.provider.interactionUsageIncomplete).toBe(true);

    const hInv = makeHarness({ usageSettleWaitMs: 80 });
    const pInv = hInv.handle.provider.nextTurn(obs(screen, "s1"), ctrl.signal);
    await new Promise((r) => setTimeout(r, 10));
    const sockInv = hInv.sockets[0]!;
    sockInv.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sockInv.serverJson({
      toolCall: {
        functionCalls: [
          { id: "c-pre", name: "click", args: { x: 50, y: 50 } },
          { id: "f-dep", name: "finish", args: { report: "Done too early" } },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    sockInv.serverJson({ toolCallCancellation: { ids: ["c-pre"] } });
    sockInv.serverJson({
      usageMetadata: { promptTokenCount: 200, responseTokenCount: 50, totalTokenCount: 250 },
    });
    await new Promise((r) => setTimeout(r, 25));
    sockInv.serverJson({
      toolCall: { functionCalls: [{ id: "f-ok", name: "finish", args: { report: "Real done" } }] },
    });
    sockInv.serverJson({
      usageMetadata: { promptTokenCount: 220, responseTokenCount: 60, totalTokenCount: 280 },
    });
    const tInv = await pInv;
    expect(tInv.done).toBe(true);
    expect(tInv.message).toBe("Real done");

    const hCan = makeHarness({ usageSettleWaitMs: 80 });
    const pCanError = hCan.handle.provider.nextTurn(obs(screen, "s1"), ctrl.signal).then(
      () => null,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    await new Promise((r) => setTimeout(r, 10));
    const sockCan = hCan.sockets[0]!;
    sockCan.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    for (let i = 1; i <= 3; i += 1) {
      sockCan.serverJson({
        toolCall: { functionCalls: [{ id: `cx-${i}`, name: "click", args: { x: 50, y: 50 } }] },
      });
      await new Promise((r) => setTimeout(r, 10));
      sockCan.serverJson({ toolCallCancellation: { ids: [`cx-${i}`] } });
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await pCanError).toMatch(/cancelled repeated tool-call batches/);
    await hCan.handle.provider.close?.();
  });
});

describe("Gemini Live spend-capped computer-use loop integration", () => {
  it("completes a spend-capped computer-use loop across a continuing pending turn and settled combined usage", async () => {
    const screen = makeFakeJpeg(23);
    const { handle, sockets } = makeHarness({ usageSettleWaitMs: 20 });
    let step = 0;
    const loopPromise = runComputerUseLoopWithTaps({
      instructions: "Click then finish.",
      provider: handle.provider,
      persona: { id: "synthetic", traitsApplied: [], promptDigest: "fixture" },
      redaction: defaultRedactionHooks,
      now: Date.now,
      maxUsd: 1,
      estimateTurnCostUsd: (usage) => estimateActorCost(usage, "gemini-live-1").estimatedCostUsd,
      executor: {
        async observe() {
          step += 1;
          return {
            screenshot: screen,
            url: "http://127.0.0.1:4123/",
            stateSignature: `st-${step}`,
          };
        },
        async execute() {},
      },
      timeoutMs: 10_000,
    });
    await new Promise((r) => setTimeout(r, 15));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 15));
    // Turn 1: silent chained action -> providerRequestPending: true (must not trip usage_unreported).
    sock.serverJson({
      toolCall: { functionCalls: [{ id: "loop-1", name: "click", args: { x: 200, y: 200 } }] },
    });
    const waitSentCount = async (target: number) => {
      for (let i = 0; i < 60 && sock.sent.filter((m) => "toolResponse" in m).length < target; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    await waitSentCount(1);
    // Turn 2: finish + combined usageMetadata covering both turns.
    sock.serverJson({
      toolCall: {
        functionCalls: [{ id: "loop-2", name: "finish", args: { report: "Saved cleanly." } }],
      },
    });
    sock.serverJson({
      usageMetadata: { promptTokenCount: 2000, responseTokenCount: 300, totalTokenCount: 2300 },
    });
    const res = await loopPromise;
    expect(res.status).toBe("passed");
    expect(res.trace.interactionUsageIncomplete).toBeUndefined();
    expect(res.trace.tokenUsage).toMatchObject({ input: 2000, output: 300, total: 2300 });
  });

  it("enforces maxUsd immediately on late Turn A usage even when Turn B is still pending", async () => {
    const screen = makeFakeJpeg(24);
    const { handle, sockets } = makeHarness({ usageSettleWaitMs: 20 });
    let step = 0;
    let execCount = 0;
    const loopPromise = runComputerUseLoopWithTaps({
      instructions: "Act under tight spend cap.",
      provider: handle.provider,
      persona: { id: "synthetic", traitsApplied: [], promptDigest: "fixture" },
      redaction: defaultRedactionHooks,
      now: Date.now,
      maxUsd: 0.001,
      estimateTurnCostUsd: (usage) => estimateActorCost(usage, "gemini-live-1").estimatedCostUsd,
      executor: {
        async observe() {
          step += 1;
          return {
            screenshot: screen,
            url: "http://127.0.0.1:4123/",
            stateSignature: `cap-${step}`,
          };
        },
        async execute() {
          execCount += 1;
          if (execCount === 1) {
            // Turn A's late usage exceeds maxUsd ($0.001) while Turn A executes.
            sockets[0]!.serverJson({
              usageMetadata: {
                promptTokenCount: 200_000,
                responseTokenCount: 50_000,
                totalTokenCount: 250_000,
              },
            });
          }
        },
      },
      timeoutMs: 10_000,
    });
    await new Promise((r) => setTimeout(r, 15));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 15));
    sock.serverJson({
      toolCall: { functionCalls: [{ id: "cap-1", name: "click", args: { x: 100, y: 100 } }] },
    });
    for (let i = 0; i < 60 && sock.sent.filter((m) => "toolResponse" in m).length < 1; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Turn B is silent (pending), but carries Turn A's late usage -> cap stops before Turn C.
    sock.serverJson({
      toolCall: { functionCalls: [{ id: "cap-2", name: "click", args: { x: 200, y: 200 } }] },
    });
    const res = await loopPromise;
    expect(res.trace.stopCause).toBe("spend_limit");
    expect(res.trace.interactionUsageIncomplete).toBe(true);
    expect(execCount).toBe(1);
    expect(sock.sent.filter((m) => "toolResponse" in m)).toHaveLength(1);
    await handle.provider.close?.();
    expect(handle.provider.interactionUsageIncomplete).toBe(true);
  });
});

describe("Gemini Live turnComplete silence re-arm and 12-turn pending spend ceiling", () => {
  it("re-arms the settle silence timer on turnComplete so trailing usageMetadata settles cleanly", async () => {
    const screen = makeFakeJpeg(24);
    const { handle, sockets } = makeHarness({
      usageSettleWaitMs: 300,
      usageSettleSilenceMs: 60,
    });
    const ctrl = new AbortController();
    const p1 = handle.provider.nextTurn(
      {
        instructions: "Wait for trailing usage after turnComplete.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "tc-1" },
      },
      ctrl.signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 10));
    sock.serverJson({
      toolCall: { functionCalls: [{ id: "tc-call-1", name: "click", args: { x: 120, y: 120 } }] },
    });
    // turnComplete arrives at 40 ms (re-arming the 60 ms silence window until 100 ms);
    // usageMetadata lands at 80 ms (past the initial 60 ms deadline, within the re-armed window).
    setTimeout(() => sock.serverJson({ serverContent: { turnComplete: true } }), 40);
    setTimeout(
      () =>
        sock.serverJson({
          usageMetadata: { promptTokenCount: 1200, responseTokenCount: 180, totalTokenCount: 1380 },
        }),
      80,
    );
    const t1 = await p1;
    expect(t1.usage).toMatchObject({ input: 1200, output: 180 });
    expect(t1.providerRequestPending).toBeUndefined();
    expect(handle.provider.interactionUsageIncomplete).toBe(false);
    await handle.provider.close?.();
  });

  it("stops fail-closed under maxUsd when a 13th consecutive pending turn arrives without usage", async () => {
    const screen = makeFakeJpeg(24);
    const { handle, sockets } = makeHarness({ usageSettleWaitMs: 15, usageSettleSilenceMs: 10 });
    let step = 0;
    let execCount = 0;
    const loopPromise = runComputerUseLoopWithTaps({
      instructions: "Test 12-turn pending ceiling under maxUsd.",
      provider: handle.provider,
      persona: { id: "synthetic", traitsApplied: [], promptDigest: "fixture" },
      redaction: defaultRedactionHooks,
      now: Date.now,
      maxUsd: 0.5,
      estimateTurnCostUsd: (usage) => estimateActorCost(usage, "gemini-live-1").estimatedCostUsd,
      executor: {
        async observe() {
          step += 1;
          return {
            screenshot: screen,
            url: "http://127.0.0.1:4123/",
            stateSignature: `ceil-${step}`,
          };
        },
        async execute() {
          execCount += 1;
        },
      },
      timeoutMs: 10_000,
    });
    await new Promise((r) => setTimeout(r, 15));
    const sock = sockets[0]!;
    sock.openAndSetup();
    await new Promise((r) => setTimeout(r, 15));
    for (let i = 1; i <= 13; i += 1) {
      sock.serverJson({
        toolCall: {
          functionCalls: [{ id: `ceil-${i}`, name: "click", args: { x: 100 + i, y: 100 } }],
        },
      });
      if (i < 13) {
        for (let w = 0; w < 80 && sock.sent.filter((m) => "toolResponse" in m).length < i; w++) {
          await new Promise((r) => setTimeout(r, 5));
        }
      }
    }
    const res = await loopPromise;
    expect(res.trace.stopCause).toBe("usage_unreported");
    expect(res.trace.interactionUsageIncomplete).toBe(true);
    expect(execCount).toBe(13);
    // No 13th toolResponse is dispatched after the 13th batch trips the pending ceiling.
    expect(sock.sent.filter((m) => "toolResponse" in m)).toHaveLength(12);
    await handle.provider.close?.();
  });
});
