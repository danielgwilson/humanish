import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_GEMINI_LIVE_MODEL,
  createGeminiLiveProvider,
  type GeminiLiveProviderOptions,
  type GeminiLiveSocket,
} from "../../../src/actors/computer-use/gemini-live-provider.js";
import {
  FrameDiffGate,
  countChangedBlocks,
  decodeJpegToLumaGrid,
  rgbaToLumaGrid,
} from "../../../src/actors/computer-use/gemini-live-diff-gate.js";
import {
  INITIAL_FRAME_SETTLE_MS,
  computeModalityCostUsd,
  geminiLiveThinkingLevel,
  mapLiveCallsToActions,
  scrubToolArgs,
} from "../../../src/actors/computer-use/gemini-live-wire.js";
import { screenJpeg } from "../../../src/actors/computer-use/screen-jpeg.js";
import { PARTICIPANT_VENDORS } from "../../../src/actors/computer-use/providers.js";
import type { CuaTurnRequest } from "../../../src/actors/computer-use/loop.js";
import { estimateActorCost, MODEL_RATES } from "../../../src/run/pricing.js";
import { RunSecrets } from "../../../src/run/secrets.js";
import { SyncPcmRecorder } from "../../../src/substrates/local-cdp/media.js";

type WireMessage = Record<string, unknown>;

async function makeScreenJpeg(
  width: number,
  height: number,
  fill: number,
  patch?: { x: number; y: number; w: number; h: number; value: number },
): Promise<Buffer> {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const inPatch =
        patch && x >= patch.x && x < patch.x + patch.w && y >= patch.y && y < patch.y + patch.h;
      const v = inPatch ? patch.value : fill;
      png.data[idx] = v;
      png.data[idx + 1] = v;
      png.data[idx + 2] = v;
      png.data[idx + 3] = 255;
    }
  }
  return screenJpeg(PNG.sync.write(png));
}

class FakeLiveSocket implements GeminiLiveSocket {
  readyState = 0;
  readonly sent: WireMessage[] = [];
  closed = false;
  closeCount = 0;
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as WireMessage);
  }

  close(): void {
    this.closed = true;
    this.closeCount += 1;
    this.readyState = 3;
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(type: "close", listener: (event: { code?: number }) => void): void;
  addEventListener(type: string, listener: (...args: never[]) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener as (ev: unknown) => void);
    this.listeners.set(type, list);
  }

  emit(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  openAndSetup(): void {
    this.readyState = 1;
    this.emit("open", {});
    this.emit("message", { data: JSON.stringify({ setupComplete: {} }) });
  }

  receiveServer(payload: WireMessage): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }
}

function makeHarness(overrides: Partial<GeminiLiveProviderOptions> = {}) {
  const sockets: FakeLiveSocket[] = [];
  const delays: number[] = [];
  let clock = 10_000;
  const handle = createGeminiLiveProvider({
    apiKey: "test-gemini-key",
    viewportWidth: 1280,
    viewportHeight: 800,
    closingAudioWaitMs: 0,
    idlePollMs: 60_000,
    now: () => clock,
    delayFn: async (ms) => {
      delays.push(ms);
      clock += ms;
    },
    createWebSocket: (url, init) => {
      const ws = new FakeLiveSocket(url, init.headers);
      sockets.push(ws);
      queueMicrotask(() => ws.openAndSetup());
      return ws;
    },
    ...overrides,
  });
  return {
    handle,
    sockets,
    delays,
    getClock: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("gemini-live-1 wire, pricing and thinking-level guardrails", () => {
  it("defaults thinking level to low and refuses minimal", () => {
    expect(geminiLiveThinkingLevel(undefined)).toBe("LOW");
    expect(geminiLiveThinkingLevel("low")).toBe("LOW");
    expect(geminiLiveThinkingLevel("medium")).toBe("MEDIUM");
    expect(geminiLiveThinkingLevel("high")).toBe("HIGH");
    expect(() => geminiLiveThinkingLevel("minimal")).toThrow(
      /does not accept reasoningEffort "minimal"/,
    );
  });

  it("maps 0-1000 normalized tool coordinates and finish calls accurately", () => {
    const mapped = mapLiveCallsToActions(
      [
        { id: "c1", name: "click", args: { x: 500, y: 250 } },
        { id: "c2", name: "double_click", args: { x: 1000, y: 0 } },
        { id: "c3", name: "scroll", args: { dx: 0, dy: 320 } },
        { id: "c4", name: "type", args: { text: "hello" } },
        { id: "c5", name: "keypress", args: { key: "Enter" } },
        { id: "c6", name: "wait_ms", args: { ms: 250 } },
      ],
      1280,
      800,
    );
    expect(mapped.finishReport).toBeNull();
    expect(mapped.actions).toEqual([
      { kind: "click", x: 640, y: 200 },
      { kind: "double_click", x: 1279, y: 0 },
      { kind: "scroll", x: 640, y: 400, dx: 0, dy: 320 },
      { kind: "type", text: "hello" },
      { kind: "keypress", keys: ["Enter"] },
      { kind: "wait", ms: 250 },
    ]);

    const finished = mapLiveCallsToActions(
      [{ id: "c7", name: "finish", args: { report: "Done checking the form." } }],
      1280,
      800,
    );
    expect(finished.finishReport).toBe("Done checking the form.");
    expect(finished.actions).toEqual([]);
  });

  it("registers gemini-live-1 in pricing and participant vendor dispatch", () => {
    expect(MODEL_RATES[DEFAULT_GEMINI_LIVE_MODEL]?.placeholder).toBeUndefined();
    const est = estimateActorCost(
      { input: 100_000, cachedInput: 80_000, output: 10_000 },
      DEFAULT_GEMINI_LIVE_MODEL,
    );
    expect(est.estimatedCostUsd).toBeGreaterThan(0);
    const provider = PARTICIPANT_VENDORS.google.create({
      apiKey: "synthetic-gemini-key",
      model: DEFAULT_GEMINI_LIVE_MODEL,
      reasoningEffort: "low",
    });
    expect(provider.id).toBe("google-gemini-live");
    expect(provider.version).toBe(DEFAULT_GEMINI_LIVE_MODEL);
    expect(provider.modelSettings).toEqual({ reasoningEffort: "low" });
  });

  it("computes modality-split live cost estimates accurately", () => {
    const summary = computeModalityCostUsd(
      [
        {
          promptTokenCount: 10_000,
          cachedContentTokenCount: 7_000,
          responseTokenCount: 2_000,
          thoughtsTokenCount: 500,
          promptTokensDetails: [
            { modality: "TEXT", tokenCount: 2_000 },
            { modality: "IMAGE", tokenCount: 8_000 },
          ],
          responseTokensDetails: [{ modality: "AUDIO", tokenCount: 2_000 }],
        },
      ],
      20,
    );
    expect(summary.inputTokens).toBe(10_000);
    expect(summary.cachedInputTokens).toBe(7_000);
    expect(summary.outputTokens).toBe(2_500);
    expect(summary.cacheHitRatio).toBeCloseTo(0.7, 5);
    expect(summary.estimatedCostUsd).toBeGreaterThan(0);

    // Unattributed output tokens without modality details still bill at audio output rate ($12/1M).
    const unattributed = computeModalityCostUsd(
      [{ promptTokenCount: 0, responseTokenCount: 1_000 }],
      5,
    );
    expect(unattributed.estimatedCostUsd).toBeCloseTo(0.012, 5);

    // Malformed tool arguments are rejected without emitting bogus clicks, zoom stays in bounds,
    // and nested argument strings are scrubbed.
    const invalid = mapLiveCallsToActions(
      [
        { id: "bad-click", name: "click", args: {} },
        { id: "edge-zoom", name: "zoom_crop", args: { x: 1000, y: 1000, w: 100, h: 100 } },
      ],
      1280,
      800,
    );
    expect(invalid.invalidCalls.has("bad-click")).toBe(true);
    expect(invalid.actions).toEqual([
      { kind: "zoom", region: { x: 1200, y: 720, width: 80, height: 80 } },
    ]);
    expect(
      scrubToolArgs({ nested: { secret: "tok-1", list: ["tok-1"] } }, (s) =>
        s.replace("tok-1", "[redacted]"),
      ),
    ).toEqual({ nested: { secret: "[redacted]", list: ["[redacted]"] } });
  });
});

describe("FrameDiffGate perceptual idle throttling and duplicate suppression", () => {
  it("decodes real JPEGs into 32x18 luma grids and detects pixel changes", async () => {
    const blank = await makeScreenJpeg(320, 180, 220);
    const shifted = await makeScreenJpeg(320, 180, 220, {
      x: 40,
      y: 30,
      w: 120,
      h: 80,
      value: 20,
    });
    const gridA = await decodeJpegToLumaGrid(blank);
    const gridB = await decodeJpegToLumaGrid(shifted);
    expect(gridA).not.toBeNull();
    expect(gridB).not.toBeNull();
    expect(countChangedBlocks(gridA!, gridA!, 10)).toBe(0);
    expect(countChangedBlocks(gridA!, gridB!, 10)).toBeGreaterThan(20);
    const synthGrid = rgbaToLumaGrid(new Uint8Array(64 * 36 * 4).fill(128), 64, 36);
    expect(synthGrid.length).toBe(32 * 18);
  });

  it("throttles unchanged idle screens to <= 0.33 frames/s and forwards changed screens immediately", async () => {
    const screenA = (await makeScreenJpeg(320, 180, 200)).toString("base64");
    const screenB = (
      await makeScreenJpeg(320, 180, 200, { x: 20, y: 20, w: 160, h: 90, value: 15 })
    ).toString("base64");

    const gate = new FrameDiffGate({ idleHeartbeatMs: 3_500 });
    await gate.recordDirectFrame(screenA, 1_000);

    // 1s, 2s, 3s idle ticks on unchanged screen are skipped by the diff-gate.
    expect((await gate.evaluateIdleFrame(screenA, 2_000)).send).toBe(false);
    expect((await gate.evaluateIdleFrame(screenA, 3_000)).send).toBe(false);
    expect((await gate.evaluateIdleFrame(screenA, 4_000)).send).toBe(false);

    // After >= 3500 ms idle, a single heartbeat passes (<= 0.33 frames per second).
    const hb = await gate.evaluateIdleFrame(screenA, 4_600);
    expect(hb).toMatchObject({ send: true, reason: "heartbeat" });

    // A genuine screen change sends on the next tick once minActiveIntervalMs passes.
    const changed = await gate.evaluateIdleFrame(screenB, 5_600);
    expect(changed.send).toBe(true);
    expect(changed.reason).toBe("changed");
    expect(changed.changedBlocks).toBeGreaterThanOrEqual(2);

    const metrics = gate.snapshot();
    expect(metrics.framesSent).toBe(3);
    expect(metrics.framesSkippedDiffGate).toBe(3);
    expect(metrics.heartbeatsSent).toBe(1);

    // Default gate (idleHeartbeatMs=0) never sends unchanged idle frames even after 10s.
    const defaultGate = new FrameDiffGate();
    await defaultGate.recordDirectFrame(screenA, 1_000);
    expect((await defaultGate.evaluateIdleFrame(screenA, 12_000)).send).toBe(false);
    expect(defaultGate.snapshot().heartbeatsSent).toBe(0);
    expect((await defaultGate.evaluateIdleFrame(screenB, 13_000)).send).toBe(true);
  });

  it("suppresses double-sending the identical post-action JPEG after tool response", async () => {
    const postAction = (await makeScreenJpeg(320, 180, 140)).toString("base64");
    const gate = new FrameDiffGate({ idleHeartbeatMs: 3_500 });
    await gate.recordToolResponseFrame(postAction, 10_000);

    expect(gate.isDuplicateOfLastSent(postAction)).toBe(true);
    const idleCheck = await gate.evaluateIdleFrame(postAction, 11_500);
    expect(idleCheck).toMatchObject({ send: false, reason: "diff_gate" });
    expect(gate.snapshot().toolResponseFramesSent).toBe(1);
    expect(gate.snapshot().framesSkippedDiffGate).toBe(1);
  });
});

describe("createGeminiLiveProvider lifecycle, header auth, diff-gate and scrubbing", () => {
  it("authenticates via x-goog-api-key header, settles Frame 0 for 1.1s, avoids post-action double-send, records audio and scrubs secrets", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "humanish-live-test-"));
    tempDirs.push(dir);
    const screen1 = await makeScreenJpeg(320, 180, 210);
    const screen2 = await makeScreenJpeg(320, 180, 210, {
      x: 40,
      y: 20,
      w: 140,
      h: 90,
      value: 30,
    });
    const recorder = new SyncPcmRecorder(24_000, 10_000);
    const secrets = new RunSecrets(["top-secret-token-xyz"]);
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const { handle, sockets, delays, advance } = makeHarness({
      recorder,
      secrets,
      getLatestFrameB64: () => screen2.toString("base64"),
      onToolCall: (name, args) => toolCalls.push({ name, args }),
    });

    const controller = new AbortController();
    const req1: CuaTurnRequest = {
      instructions: "Test the synthetic page.",
      observation: {
        screenshot: screen1,
        url: "http://127.0.0.1:4123/login?token=secret123#frag",
        stateSignature: "s1",
      },
    };
    const turn1Promise = handle.provider.nextTurn(req1, controller.signal);
    await new Promise((r) => setTimeout(r, 20));
    const ws = sockets[0]!;

    // API key is sent strictly via header, never in the WebSocket URL.
    expect(ws.url).not.toContain("test-gemini-key");
    expect(ws.headers["x-goog-api-key"]).toBe("test-gemini-key");

    // Setup message uses `LOW` thinking level and declares `AUDIO` modality.
    expect(ws.sent[0]).toMatchObject({
      setup: {
        model: `models/${DEFAULT_GEMINI_LIVE_MODEL}`,
        generationConfig: {
          responseModalities: ["AUDIO"],
          thinkingConfig: { thinkingLevel: "LOW" },
        },
      },
    });
    // Frame 0 sent, then 1100 ms settle, then opening clientContent.
    expect(delays[0]).toBe(INITIAL_FRAME_SETTLE_MS);
    expect(ws.sent[1]).toHaveProperty("realtimeInput.video.data", screen1.toString("base64"));
    expect(ws.sent[2]).toHaveProperty("clientContent.turnComplete", true);

    // Server emits audio PCM, transcription containing a secret, usage, and a click tool call.
    advance(500);
    ws.receiveServer({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: { mimeType: "audio/pcm", data: Buffer.alloc(4800, 1).toString("base64") },
            },
          ],
        },
        outputTranscription: { text: "Clicking with top-secret-token-xyz now." },
        turnComplete: true,
      },
      usageMetadata: {
        promptTokenCount: 2_000,
        cachedContentTokenCount: 1_500,
        responseTokenCount: 300,
      },
      toolCall: {
        functionCalls: [{ id: "fc-1", name: "click", args: { x: 500, y: 500 } }],
      },
    });

    const turn1 = await turn1Promise;
    expect(turn1.done).toBe(false);
    expect(turn1.actions).toEqual([{ kind: "click", x: 640, y: 400 }]);
    expect(turn1.message).not.toContain("top-secret-token-xyz");
    expect(toolCalls).toEqual([{ name: "click", args: { x: 500, y: 500 } }]);

    // Turn 2 sends post-action screen strictly in FunctionResponse.parts, not also via realtimeInput.
    const realtimeBeforeTurn2 = ws.sent.filter((m) => "realtimeInput" in m).length;
    advance(1_500);
    const turn2Promise = handle.provider.nextTurn(
      {
        instructions: "Test the synthetic page.",
        observation: {
          screenshot: screen2,
          url: "http://127.0.0.1:4123/next?api_key=leak",
          stateSignature: "s2",
        },
        previousExecution: { actions: [{ index: 0, status: "completed" }] },
      },
      controller.signal,
    );
    await new Promise((r) => setTimeout(r, 20));
    const realtimeAfterTurn2 = ws.sent.filter((m) => "realtimeInput" in m).length;
    expect(realtimeAfterTurn2).toBe(realtimeBeforeTurn2);

    const toolRespMsg = ws.sent.find((m) => "toolResponse" in m) as {
      toolResponse: { functionResponses: Array<{ response: { url: string }; parts: unknown[] }> };
    };
    expect(toolRespMsg).toBeDefined();
    expect(toolRespMsg.toolResponse.functionResponses[0]!.response.url).toBe(
      "http://127.0.0.1:4123/next",
    );
    expect(toolRespMsg.toolResponse.functionResponses[0]!.parts).toEqual([
      { inlineData: { mimeType: "image/jpeg", data: screen2.toString("base64") } },
    ]);

    // Finish the session and verify metrics, trace notice, WAV capture and idempotent close.
    ws.receiveServer({
      usageMetadata: {
        promptTokenCount: 3_000,
        cachedContentTokenCount: 2_400,
        responseTokenCount: 400,
      },
      toolCall: {
        functionCalls: [
          {
            id: "fc-2",
            name: "finish",
            args: { report: "Saw key test-gemini-key." },
          },
        ],
      },
    });
    const turn2 = await turn2Promise;
    expect(turn2.done).toBe(true);
    expect(turn2.message).not.toContain("test-gemini-key");
    expect(turn2.notices?.[0]?.text).toContain("cacheHitRatio=");

    const metrics = handle.getMetrics();
    expect(metrics.framesSent).toBe(2);
    expect(metrics.inputTokens).toBe(5_000);
    expect(metrics.cachedInputTokens).toBe(3_900);
    expect(metrics.cacheHitRatio).toBeCloseTo(0.78, 5);
    expect(handle.estimateModalityCostUsd(15).estimatedCostUsd).toBeGreaterThan(0);

    const wavOut = path.join(dir, "think-aloud.wav");
    const wav = recorder.finalizeWav(wavOut, 2_000);
    expect(wav.speechDurationSec).toBeGreaterThan(0);
    expect((await readFile(wavOut)).subarray(0, 4).toString("ascii")).toBe("RIFF");

    await handle.provider.close?.();
    await handle.provider.close?.();
    expect(ws.closeCount).toBe(1);
  });
});

describe("createGeminiLiveProvider idle diff-gate background loop", () => {
  it("skips idle duplicate frames on background ticks while waiting for model actions", async () => {
    const screen = await makeScreenJpeg(320, 180, 190);
    const { handle, sockets, advance } = makeHarness({
      idlePollMs: 15,
      idleHeartbeatMs: 3_500,
      getLatestFrameB64: () => screen.toString("base64"),
    });

    const controller = new AbortController();
    const turnPromise = handle.provider.nextTurn(
      {
        instructions: "Observe the screen.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      controller.signal,
    );

    // Advance virtual clock across two idle polls inside the 3500 ms heartbeat window:
    // Frame 0 at t=10000, settle +1100 -> t=11100; +1000 -> t=12100; +1000 -> t=13100 (< 13500).
    await new Promise((r) => setTimeout(r, 25));
    advance(1_000);
    await new Promise((r) => setTimeout(r, 25));
    advance(1_000);
    await new Promise((r) => setTimeout(r, 25));
    expect(sockets[0]!.sent.filter((m) => "realtimeInput" in m).length).toBe(1);
    expect(handle.getMetrics().framesSkippedDiffGate).toBeGreaterThan(0);

    // Crossing the 3500 ms heartbeat threshold emits one heartbeat frame (<= 0.33 frames per second idle).
    advance(600);
    await new Promise((r) => setTimeout(r, 25));

    sockets[0]!.receiveServer({
      toolCall: {
        functionCalls: [{ id: "fc-end", name: "finish", args: { report: "All clear." } }],
      },
    });
    const turn = await turnPromise;
    expect(turn.done).toBe(true);
    expect(handle.getMetrics().heartbeatsSent).toBe(1);
    expect(sockets[0]!.sent.filter((m) => "realtimeInput" in m).length).toBe(2);
  });
});

describe("createGeminiLiveProvider cancellation, batching and failure isolation", () => {
  it("defers finish when batched with browser actions and honors toolCallCancellation", async () => {
    const screen = await makeScreenJpeg(320, 180, 180);
    const { handle, sockets } = makeHarness();
    const controller = new AbortController();

    const turn1Promise = handle.provider.nextTurn(
      {
        instructions: "Click then finish.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      controller.signal,
    );
    await new Promise((r) => setTimeout(r, 20));
    sockets[0]!.receiveServer({
      toolCall: {
        functionCalls: [
          { id: "fc-click", name: "click", args: { x: 500, y: 500 } },
          { id: "fc-done", name: "finish", args: { report: "Clicked and done." } },
        ],
      },
    });
    const turn1 = await turn1Promise;
    expect(turn1.done).toBe(false);
    expect(turn1.actions).toEqual([{ kind: "click", x: 640, y: 400 }]);

    // Next turn sends the click toolResponse, then completes deferred finish.
    const turn2 = await handle.provider.nextTurn(
      {
        instructions: "Click then finish.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s2" },
        previousExecution: { actions: [{ index: 0, status: "completed" }] },
      },
      controller.signal,
    );
    expect(turn2.done).toBe(true);
    expect(turn2.message).toBe("Clicked and done.");
  });

  it("rejects between-turn socket closures and already-aborted turns cleanly", async () => {
    const screen = await makeScreenJpeg(320, 180, 180);
    const { handle, sockets } = makeHarness();
    const controller = new AbortController();

    const turn1Promise = handle.provider.nextTurn(
      {
        instructions: "Observe.",
        observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
      },
      controller.signal,
    );
    await new Promise((r) => setTimeout(r, 20));
    sockets[0]!.receiveServer({
      toolCall: { functionCalls: [{ id: "fc-1", name: "click", args: { x: 250, y: 250 } }] },
    });
    await turn1Promise;

    // Socket closes between turns -> nextTurn must fail immediately rather than hang.
    sockets[0]!.emit("close", { code: 1011 });
    await expect(
      handle.provider.nextTurn(
        {
          instructions: "Observe.",
          observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s2" },
        },
        controller.signal,
      ),
    ).rejects.toThrow(/WebSocket closed \(1011\)/);

    // Already-aborted turn closes stream and rejects before touching queued calls.
    const aborted = new AbortController();
    aborted.abort();
    const { handle: handle2 } = makeHarness();
    await expect(
      handle2.provider.nextTurn(
        {
          instructions: "Observe.",
          observation: { screenshot: screen, url: "http://127.0.0.1:4123/", stateSignature: "s1" },
        },
        aborted.signal,
      ),
    ).rejects.toThrow(/aborted/);
  });
});
