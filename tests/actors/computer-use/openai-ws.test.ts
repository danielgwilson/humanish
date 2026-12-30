import { describe, expect, it, vi } from "vitest";
import { PNG } from "pngjs";

import { runCuaActorSession } from "../../../src/actors/computer-use/actor.js";
import { ComputerUseAdmissionLimitError } from "../../../src/actors/computer-use/admission-limit.js";
import type { CuaTurnRequest } from "../../../src/actors/computer-use/loop.js";
import { estimateTokens } from "../../../src/actors/computer-use/openai-context.js";
import { createOpenAiResponsesProvider } from "../../../src/actors/computer-use/openai-provider.js";
import type { OpenAiWsFactory, OpenAiWsLike } from "../../../src/actors/computer-use/openai-ws.js";
import {
  ComputerUseOutOfCreditsError,
  ComputerUsePromptRefusedError,
} from "../../../src/actors/computer-use/provider-error.js";
import type { FetchLike } from "../../../src/actors/computer-use/provider-http.js";
import { screenJpeg } from "../../../src/actors/computer-use/screen-jpeg.js";
import { estimateActorCost } from "../../../src/run/pricing.js";

function tinyPng(width = 8, height = 8, fill = 80): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(fill);
  return PNG.sync.write(png);
}

const FRAME = tinyPng();
const signal = new AbortController().signal;
const persona = { id: "synthetic", traitsApplied: [], promptDigest: "synthetic" };

const baseReq: CuaTurnRequest = {
  instructions: "Explore the synthetic app.",
  observation: { screenshot: FRAME, stateSignature: "s1" },
};

class FakeWs implements OpenAiWsLike {
  readyState = 0;
  closed = false;
  closeCalls = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: { data?: unknown }) => void>>();

  constructor(
    private readonly onSend?: (ws: FakeWs, raw: string) => void,
    private readonly options: { readonly ignoreClose?: boolean } = {},
  ) {}

  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data?: unknown }) => void): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: "open" | "close" | "error", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: { data?: unknown }) => void): void;
  removeEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event?: { data?: unknown }): void {
    for (const listener of Array.from(this.listeners.get(type) ?? [])) listener(event ?? {});
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  send(data: string): void {
    this.sent.push(data);
    this.onSend?.(this, data);
  }

  close(): void {
    this.closeCalls += 1;
    if (this.options.ignoreClose === true) {
      this.readyState = 2;
      return;
    }
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close");
  }
}

const completedClick = (id: string) => ({
  id,
  status: "completed",
  output: [
    { type: "computer_call", call_id: `call_${id}`, actions: [{ type: "click", x: 10, y: 20 }] },
  ],
  usage: { input_tokens: 100, output_tokens: 20 },
});

const completedDone = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  status: "completed",
  output: [{ type: "message", content: [{ type: "output_text", text: "Finished." }] }],
  usage: { input_tokens: 120, output_tokens: 15 },
  ...extra,
});

describe("OpenAI Responses WebSocket transport and JPEG wire", () => {
  it("reuses one open WebSocket across turns, sends JPEG by default, and closes cleanly", async () => {
    const sockets: FakeWs[] = [];
    const authHeaders: string[] = [];
    const urls: string[] = [];
    let turnIndex = 0;
    const replies = [completedClick("r1"), completedDone("r2")];
    const webSocketFactory: OpenAiWsFactory = (url, headers) => {
      urls.push(url);
      authHeaders.push(headers.Authorization ?? "");
      const ws = new FakeWs((socket) => {
        const reply = replies[turnIndex++]!;
        queueMicrotask(() =>
          socket.emit("message", {
            data: JSON.stringify({ type: "response.completed", response: reply }),
          }),
        );
      });
      sockets.push(ws);
      queueMicrotask(() => ws.open());
      return ws;
    };

    const provider = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic-ws",
      webSocketFactory,
      env: {},
    });
    const t1 = await provider.nextTurn(baseReq, signal);
    const t2 = await provider.nextTurn(baseReq, signal);

    expect(sockets).toHaveLength(1);
    expect(urls).toEqual(["wss://api.openai.com/v1/responses"]);
    expect(authHeaders).toEqual(["Bearer sk-synthetic-ws"]);
    expect(t1.actions).toHaveLength(1);
    expect(t2.done).toBe(true);

    const firstPayload = JSON.parse(sockets[0]!.sent[0]!) as {
      type: string;
      input: Array<{ content: Array<{ image_url?: string }> }>;
    };
    expect(firstPayload.type).toBe("response.create");
    expect(firstPayload.input[0]!.content[1]!.image_url).toMatch(/^data:image\/jpeg;base64,/);

    await provider.close?.();
    await provider.close?.();
    expect(sockets[0]!.closed).toBe(true);
  });

  it("preserves PNG wire encoding, content-hashes JPEG cache, and estimates JPEG tokens", async () => {
    const sentBodies: string[] = [];
    const fetchFn: FetchLike = async (_url, init) => {
      sentBodies.push(init.body);
      const reply = completedClick(`r${sentBodies.length}`);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(reply),
        json: async () => reply,
      };
    };
    const pngProvider = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      imageFormat: "png",
      fetchFn,
      env: {},
    });
    await pngProvider.nextTurn(baseReq, signal);
    expect(sentBodies[0]).toContain(`data:image/png;base64,${FRAME.toString("base64")}`);

    // Mutating the same Buffer in place must not return a stale cached JPEG.
    const pngA = tinyPng(8, 8, 20);
    const pngB = tinyPng(8, 8, 220);
    const mutable = Buffer.from(pngA);
    const jpegBodies: string[] = [];
    const jpegProvider = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      fetchFn: async (_url, init) => {
        jpegBodies.push(init.body);
        const reply = completedClick(`j${jpegBodies.length}`);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(reply),
          json: async () => reply,
        };
      },
      env: {},
    });
    await jpegProvider.nextTurn(
      { instructions: "Explore.", observation: { screenshot: mutable, stateSignature: "a" } },
      signal,
    );
    pngB.copy(mutable);
    await jpegProvider.nextTurn(
      { instructions: "Explore.", observation: { screenshot: mutable, stateSignature: "b" } },
      signal,
    );
    expect(jpegBodies[0]).not.toEqual(jpegBodies[1]);

    const png = tinyPng(64, 64);
    const jpeg = await screenJpeg(png);
    const item = (mime: string, buf: Buffer) => [
      {
        type: "computer_call_output",
        output: {
          type: "computer_screenshot",
          image_url: `data:${mime};base64,${buf.toString("base64")}`,
        },
      },
    ];
    expect(estimateTokens(item("image/jpeg", jpeg))).toBe(estimateTokens(item("image/png", png)));
  });
});

describe("OpenAI Responses WebSocket spend accounting and tier safety", () => {
  it("preserves reported usage on response.failed and stops without HTTP fallback", async () => {
    const httpSpy = vi.fn();
    const webSocketFactory: OpenAiWsFactory = () => {
      const ws = new FakeWs((socket) => {
        queueMicrotask(() =>
          socket.emit("message", {
            data: JSON.stringify({
              type: "response.failed",
              response: {
                id: "r_failed",
                status: "failed",
                usage: { input_tokens: 100_000, output_tokens: 10 },
                error: { code: "server_error", message: "failed after billing" },
              },
            }),
          }),
        );
      });
      queueMicrotask(() => ws.open());
      return ws;
    };
    const provider = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      model: "gpt-6.1-terra",
      transport: "websocket",
      webSocketFactory,
      fetchFn: httpSpy as unknown as FetchLike,
      delayFn: async () => undefined,
      env: {},
    });
    const result = await runCuaActorSession({
      instructions: "Test.",
      persona,
      timeoutMs: 10_000,
      provider,
      maxUsd: 0.05,
      estimateTurnCostUsd: (usage) => estimateActorCost(usage, "gpt-6.1-terra").estimatedCostUsd,
      executor: {
        observe: async () => ({ screenshot: FRAME, stateSignature: "s1" }),
        execute: async () => undefined,
      },
    });
    expect(httpSpy).not.toHaveBeenCalled();
    expect(result.trace.tokenUsage?.input).toBe(100_000);
    expect(result.trace.tokenUsage?.output).toBe(10);
    expect(result.trace.stopCause).toBe("provider_status");
    await provider.close?.();
  });

  it("bills missing service_tier conservatively, honors default downgrades, and flags unknown tiers", async () => {
    const replies = [
      completedClick("r1"), // omitted service_tier on ultrafast request -> billed ultrafast
      completedDone("r2", { service_tier: "default" }), // explicit downgrade -> billed standard
    ];
    let idx = 0;
    const provider = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      model: "gpt-6.2-sol",
      serviceTier: "ultrafast",
      fetchFn: async () => {
        const reply = replies[idx++]!;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(reply),
          json: async () => reply,
        };
      },
      env: {},
    });
    const t1 = await provider.nextTurn(baseReq, signal);
    const t2 = await provider.nextTurn(baseReq, signal);
    expect(t1.usage?.serviceTier).toBe("ultrafast");
    expect(t2.usage?.serviceTier).toBe("default");
    expect(provider.interactionUsageIncomplete).toBe(false);

    const unknownTier = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      model: "gpt-6.2-sol",
      serviceTier: "ultrafast",
      fetchFn: async () => {
        const reply = completedDone("r3", { service_tier: "scale" });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(reply),
          json: async () => reply,
        };
      },
      env: {},
    });
    const t3 = await unknownTier.nextTurn(baseReq, signal);
    expect(unknownTier.interactionUsageIncomplete).toBe(true);
    expect(t3.notices?.[0]?.title).toBe("participant usage outside the rate table");

    // Default sessions with no requested serviceTier tolerate org-assigned flex/scale replies.
    const defaultOrg = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      model: "gpt-6.2-sol",
      fetchFn: async () => {
        const reply = completedDone("r_flex", { service_tier: "scale" });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(reply),
          json: async () => reply,
        };
      },
      env: {},
    });
    await defaultOrg.nextTurn(baseReq, signal);
    expect(defaultOrg.interactionUsageIncomplete).toBe(false);
  });
});

describe("OpenAI Responses WebSocket retryable rejections", () => {
  it("retries WebSocket 429 with retry_after without booking lost spend, and reconnects on 60m expiry", async () => {
    const delays: number[] = [];
    const beforeResend = vi.fn();
    let socketsOpened = 0;
    let sendCount = 0;
    const webSocketFactory: OpenAiWsFactory = () => {
      socketsOpened += 1;
      const ws = new FakeWs((socket) => {
        sendCount += 1;
        if (sendCount === 1) {
          queueMicrotask(() =>
            socket.emit("message", {
              data: JSON.stringify({
                type: "error",
                status: 429,
                retry_after: 3,
                error: { code: "rate_limit_exceeded" },
              }),
            }),
          );
        } else if (sendCount === 2) {
          queueMicrotask(() =>
            socket.emit("message", {
              data: JSON.stringify({
                type: "error",
                status: 400,
                error: { code: "websocket_connection_limit_reached" },
              }),
            }),
          );
        } else {
          queueMicrotask(() =>
            socket.emit("message", {
              data: JSON.stringify({ type: "response.completed", response: completedDone("r_ok") }),
            }),
          );
        }
      });
      queueMicrotask(() => ws.open());
      return ws;
    };
    const provider = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      webSocketFactory,
      delayFn: async (ms) => {
        delays.push(ms);
      },
      env: {},
    });
    const turn = await provider.nextTurn(baseReq, signal, { beforeResend });
    expect(turn.done).toBe(true);
    expect(socketsOpened).toBe(2);
    expect(delays).toEqual([3000, 0]);
    expect(beforeResend).not.toHaveBeenCalled();
    expect(provider.interactionUsageIncomplete).toBe(false);
    await provider.close?.();

    // response.failed without usage (even carrying ZDR text) is spend-gated, never a free policy retry.
    const failedGate = vi.fn();
    let failedAttempts = 0;
    const failedProvider = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      singleDispatch: true,
      webSocketFactory: () => {
        failedAttempts += 1;
        const ws = new FakeWs((socket) =>
          queueMicrotask(() =>
            socket.emit("message", {
              data: JSON.stringify({
                type: "response.failed",
                response: {
                  status: "failed",
                  error: { message: "Organization has zero data retention enabled." },
                },
              }),
            }),
          ),
        );
        queueMicrotask(() => ws.open());
        return ws;
      },
      delayFn: async () => undefined,
      env: {},
    });
    await expect(
      failedProvider.nextTurn(baseReq, signal, { beforeResend: failedGate }),
    ).rejects.toThrow(/response failed/);
    expect(failedAttempts).toBe(1);
    expect(failedGate).not.toHaveBeenCalled();

    // singleDispatch reconnect followed by handshake failure falls back to HTTP cleanly (retries >= 0).
    let reconnectFallbackOpens = 0;
    let fallbackHttpCalls = 0;
    const reconnectThenHttp = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      singleDispatch: true,
      delayFn: async () => undefined,
      webSocketFactory: () => {
        reconnectFallbackOpens += 1;
        const ws = new FakeWs((socket) =>
          queueMicrotask(() =>
            socket.emit("message", {
              data: JSON.stringify({
                type: "error",
                error: { code: "websocket_connection_limit_reached" },
              }),
            }),
          ),
        );
        if (reconnectFallbackOpens === 1) queueMicrotask(() => ws.open());
        else queueMicrotask(() => ws.emit("error"));
        return ws;
      },
      fetchFn: async () => {
        fallbackHttpCalls += 1;
        const reply = completedDone("r_http_fallback");
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(reply),
          json: async () => reply,
        };
      },
      env: {},
    });
    const fbTurn = await reconnectThenHttp.nextTurn(baseReq, signal);
    expect(fbTurn.done).toBe(true);
    expect(fallbackHttpCalls).toBe(1);
  });
});

describe("OpenAI Responses WebSocket flat error and connection-limit recycling", () => {
  it("handles flat WebSocket errors and recycles after 55 minutes under singleDispatch", async () => {
    // Flat error without status does not invent an HTTP 400 status code.
    const flatErr = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      webSocketFactory: () => {
        const ws = new FakeWs((socket) =>
          queueMicrotask(() =>
            socket.emit("message", {
              data: JSON.stringify({ type: "error", error: { message: "opaque error" } }),
            }),
          ),
        );
        queueMicrotask(() => ws.open());
        return ws;
      },
      env: {},
    });
    await expect(flatErr.nextTurn(baseReq, signal)).rejects.toThrow(
      /^OpenAI Responses WebSocket error$/,
    );

    // singleDispatch still reconnects cleanly on websocket_connection_limit_reached and recycles after 55m.
    let clockMs = 1_700_000_000_000;
    let strictOpens = 0;
    const strictReconnect = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      singleDispatch: true,
      now: () => clockMs,
      delayFn: async () => undefined,
      webSocketFactory: () => {
        strictOpens += 1;
        const openedIndex = strictOpens;
        const ws = new FakeWs((socket) => {
          queueMicrotask(() => {
            if (openedIndex === 1) {
              socket.emit("message", {
                data: JSON.stringify({
                  type: "error",
                  error: { code: "websocket_connection_limit_reached" },
                }),
              });
            } else {
              socket.emit("message", {
                data: JSON.stringify({
                  type: "response.completed",
                  response: completedClick(`sr_${openedIndex}`),
                }),
              });
            }
          });
        });
        queueMicrotask(() => ws.open());
        return ws;
      },
      env: {},
    });
    await strictReconnect.nextTurn(baseReq, signal);
    expect(strictOpens).toBe(2);
    clockMs += 56 * 60_000;
    await strictReconnect.nextTurn(baseReq, signal);
    expect(strictOpens).toBe(3);
    await strictReconnect.close?.();
  });
});

describe("OpenAI Responses WebSocket fallback, admission and lifecycle", () => {
  it("latches HTTP fallback on pre-dispatch failure and honors spend gate on mid-turn drop", async () => {
    let wsAttempts = 0;
    const httpCalls: string[] = [];
    const okFetch: FetchLike = async (_url, init) => {
      httpCalls.push(init.body);
      const reply = httpCalls.length === 1 ? completedClick("r1") : completedDone("r2");
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(reply),
        json: async () => reply,
      };
    };
    const preDispatch = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      singleDispatch: true,
      webSocketFactory: () => {
        wsAttempts += 1;
        const ws = new FakeWs();
        queueMicrotask(() => ws.emit("error"));
        return ws;
      },
      fetchFn: okFetch,
      delayFn: async () => undefined,
      env: {},
    });
    await preDispatch.nextTurn(baseReq, signal);
    await preDispatch.nextTurn(baseReq, signal);
    expect(wsAttempts).toBe(1);
    expect(httpCalls).toHaveLength(2);
    expect(preDispatch.interactionUsageIncomplete).toBe(false);

    const dropFactory = (): OpenAiWsFactory => () => {
      const ws = new FakeWs((socket) => queueMicrotask(() => socket.emit("close")));
      queueMicrotask(() => ws.open());
      return ws;
    };
    const beforeResend = vi.fn();
    const gated = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      webSocketFactory: dropFactory(),
      fetchFn: okFetch,
      delayFn: async () => undefined,
      env: {},
    });
    await gated.nextTurn(baseReq, signal, { beforeResend });
    expect(beforeResend).toHaveBeenCalledTimes(1);

    const httpSpy = vi.fn(okFetch);
    const single = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      singleDispatch: true,
      webSocketFactory: dropFactory(),
      fetchFn: httpSpy,
      delayFn: async () => undefined,
      env: {},
    });
    await expect(single.nextTurn(baseReq, signal)).rejects.toThrow(/WebSocket closed mid-turn/);
    expect(httpSpy).not.toHaveBeenCalled();
  });
});

describe("OpenAI Responses WebSocket admission and terminal errors", () => {
  it("preserves ComputerUseAdmissionLimitError and terminal WebSocket errors without HTTP fallback", async () => {
    const httpSpy = vi.fn();
    const factoryRefused = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      singleDispatch: true,
      webSocketFactory: () => {
        throw new ComputerUseAdmissionLimitError();
      },
      fetchFn: httpSpy as unknown as FetchLike,
      env: {},
    });
    await expect(factoryRefused.nextTurn(baseReq, signal)).rejects.toBeInstanceOf(
      ComputerUseAdmissionLimitError,
    );

    const sendRefused = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      webSocketFactory: () => {
        const ws = new FakeWs(() => {
          throw new ComputerUseAdmissionLimitError();
        });
        queueMicrotask(() => ws.open());
        return ws;
      },
      fetchFn: httpSpy as unknown as FetchLike,
      env: {},
    });
    await expect(sendRefused.nextTurn(baseReq, signal)).rejects.toBeInstanceOf(
      ComputerUseAdmissionLimitError,
    );

    const makeErrorWs =
      (event: Record<string, unknown>): OpenAiWsFactory =>
      () => {
        const ws = new FakeWs((socket) =>
          queueMicrotask(() => socket.emit("message", { data: JSON.stringify(event) })),
        );
        queueMicrotask(() => ws.open());
        return ws;
      };
    const credits = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      webSocketFactory: makeErrorWs({
        type: "error",
        status: 429,
        error: { type: "insufficient_quota", code: null },
      }),
      fetchFn: httpSpy as unknown as FetchLike,
      env: {},
    });
    await expect(credits.nextTurn(baseReq, signal)).rejects.toBeInstanceOf(
      ComputerUseOutOfCreditsError,
    );
    const refused = createOpenAiResponsesProvider({
      apiKey: "sk-synthetic",
      transport: "websocket",
      webSocketFactory: makeErrorWs({
        type: "response.failed",
        response: { error: { code: "invalid_prompt" } },
      }),
      fetchFn: httpSpy as unknown as FetchLike,
      env: {},
    });
    await expect(refused.nextTurn(baseReq, signal)).rejects.toBeInstanceOf(
      ComputerUsePromptRefusedError,
    );
    expect(httpSpy).not.toHaveBeenCalled();
  });
});
