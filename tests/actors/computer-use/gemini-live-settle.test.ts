import { describe, expect, it, vi } from "vitest";

import {
  createGeminiLiveProvider,
  type GeminiLiveProviderOptions,
} from "../../../src/actors/computer-use/gemini-live-provider.js";
import type { GeminiLiveSocket } from "../../../src/actors/computer-use/gemini-live-types.js";
import { runComputerUseLoopWithTaps } from "../../../src/actors/computer-use/loop.js";
import { defaultRedactionHooks } from "../../../src/evidence/redaction.js";
import { estimateActorCost } from "../../../src/run/pricing.js";

class FakeSettleSocket {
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

function makeSettleHarness(overrides: Partial<GeminiLiveProviderOptions> = {}) {
  const sockets: FakeSettleSocket[] = [];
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
      const sock = new FakeSettleSocket();
      sockets.push(sock);
      return sock as unknown as GeminiLiveSocket;
    },
    ...overrides,
  });
  return { handle, sockets };
}

describe("Gemini Live turnComplete silence re-arm and 12-turn pending spend ceiling", () => {
  it("re-arms the settle silence timer on turnComplete so trailing usageMetadata settles cleanly", async () => {
    vi.useFakeTimers();
    try {
      const screen = makeFakeJpeg(24);
      const { handle, sockets } = makeSettleHarness({
        usageSettleWaitMs: 300,
        usageSettleSilenceMs: 60,
      });
      const ctrl = new AbortController();
      const p1 = handle.provider.nextTurn(
        {
          instructions: "Wait for trailing usage after turnComplete.",
          observation: {
            screenshot: screen,
            url: "http://127.0.0.1:4123/",
            stateSignature: "tc-1",
          },
        },
        ctrl.signal,
      );
      await vi.advanceTimersByTimeAsync(0);
      const sock = sockets[0]!;
      sock.openAndSetup();
      await vi.advanceTimersByTimeAsync(0);
      sock.serverJson({
        toolCall: {
          functionCalls: [{ id: "tc-call-1", name: "click", args: { x: 120, y: 120 } }],
        },
      });
      // Advance 40 ms, then emit turnComplete to re-arm the 60 ms silence window until t=100 ms.
      await vi.advanceTimersByTimeAsync(40);
      sock.serverJson({ serverContent: { turnComplete: true } });
      // Advance another 40 ms (t=80 ms, past the initial 60 ms deadline) and emit usageMetadata.
      await vi.advanceTimersByTimeAsync(40);
      sock.serverJson({
        usageMetadata: { promptTokenCount: 1200, responseTokenCount: 180, totalTokenCount: 1380 },
      });
      const t1 = await p1;
      expect(t1.usage).toMatchObject({ input: 1200, output: 180 });
      expect(t1.providerRequestPending).toBeUndefined();
      expect(handle.provider.interactionUsageIncomplete).toBe(false);
      await handle.provider.close?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops fail-closed under maxUsd when a 13th consecutive pending turn arrives without usage", async () => {
    const screen = makeFakeJpeg(24);
    const { handle, sockets } = makeSettleHarness({
      usageSettleWaitMs: 15,
      usageSettleSilenceMs: 10,
    });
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
    expect(sock.sent.filter((m) => "toolResponse" in m)).toHaveLength(12);
    await handle.provider.close?.();
  });
});
