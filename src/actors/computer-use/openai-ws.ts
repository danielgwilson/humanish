import { Socket } from "node:net";
import { Agent, WebSocket as UndiciWebSocket, buildConnector } from "undici";
import { isFiniteNumber, isRecord } from "../../run/type-guards.js";
import {
  ComputerUseAdmissionLimitError,
  isComputerUseAdmissionLimitError,
} from "./admission-limit.js";
import { retryAfterMs } from "./provider-http.js";

// Persistent WebSocket transport for the OpenAI Responses API (`wss://api.openai.com/v1/responses`).
// Keeps one connection open across a participant's turns to cut per-turn handshake latency, while
// distinguishing pre-dispatch handshake failures (safe to latch off and fall back to HTTP),
// pre-response retryable server rejections (retried with Retry-After without booking a lost paid
// request), terminal shutdowns (`close()`), and post-dispatch ambiguous transport losses.
//
// Public-safety invariants: `apiKey` only appears in the upgrade `Authorization` header and is
// never returned, logged or echoed in errors. Raw response bodies are never included in thrown
// error messages.

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
/** Recycle connections at 55 minutes, ahead of OpenAI's 60-minute WebSocket lifetime limit. */
const MAX_CONNECTION_AGE_MS = 55 * 60_000;
const CONNECTION_LIMIT_CODE = "websocket_connection_limit_reached";

/** Minimal WebSocket slice needed by `OpenAiResponsesWsClient`, injectable for unit tests. */
export interface OpenAiWsLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data?: unknown }) => void): void;
  removeEventListener(type: "open" | "close" | "error", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: { data?: unknown }) => void): void;
}

export type OpenAiWsFactory = (url: string, headers: Record<string, string>) => OpenAiWsLike;

/** Classified server error returned over the Responses WebSocket wire. */
export interface ClassifiedWsServerError {
  readonly error: Error;
  /** True when the error is terminal or a policy latch and must not fall back to HTTP. */
  readonly terminal: boolean;
}

export type OpenAiWsErrorClassifier = (status: number, bodyText: string) => ClassifiedWsServerError;

/**
 * Transport-level WebSocket failure, carrying whether the request frame had already been sent on
 * the wire (`dispatched`) so the caller can decide between silent HTTP fallback and spend-gated
 * retry.
 */
export class OpenAiWsError extends Error {
  constructor(
    message: string,
    readonly dispatched: boolean,
  ) {
    super(message);
    this.name = "OpenAiWsError";
  }
}

/** Terminal error raised when a request is attempted or cancelled after `close()`. */
export class OpenAiWsClosedError extends Error {
  constructor(message = "OpenAI Responses WebSocket client is closed") {
    super(message);
    this.name = "OpenAiWsClosedError";
  }
}

/**
 * Explicit pre-response retryable server rejection over WebSocket (such as 429, 503 or the
 * 60-minute connection limit) with no billed usage: safe to retry without booking a lost request.
 */
export class OpenAiWsRetryableError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
    readonly reconnect?: boolean,
  ) {
    super(message);
    this.name = "OpenAiWsRetryableError";
  }
}

export interface OpenAiResponsesWsOptions {
  readonly webSocketFactory?: OpenAiWsFactory;
  readonly connectTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly now?: () => number;
  readonly classifyError: OpenAiWsErrorClassifier;
}

interface ManagedSocket {
  readonly ws: OpenAiWsLike;
  /** True when the runtime's undici WebSocket drops connecting TCP without emitting a close event. */
  readonly connectingCloseIsImmediate: boolean;
  destroy(): Promise<void>;
}

function teardownAgent(agent: Agent, method: "close" | "destroy"): Promise<void> {
  // Under Bun, `undici` is Bun's built-in module, whose Agent exposes neither close() nor destroy().
  const fn = (agent as unknown as Record<string, unknown>)[method];
  if (typeof fn !== "function") return Promise.resolve();
  try {
    return Promise.resolve((fn as () => unknown).call(agent)).then(
      () => undefined,
      () => undefined,
    );
  } catch {
    return Promise.resolve();
  }
}

function createManagedSocket(url: string, headers: Record<string, string>): ManagedSocket {
  const rawSockets = new Set<Socket>();
  let destroyed = false;
  const defaultConnect = buildConnector({});
  const trackRawSocket = (sock: Socket): void => {
    if (destroyed) {
      sock.destroy();
      return;
    }
    rawSockets.add(sock);
    sock.once("close", () => rawSockets.delete(sock));
  };
  const agent = new Agent({
    connect(opts, cb) {
      if (destroyed) {
        cb(new OpenAiWsClosedError(), null);
        return;
      }
      const connecting: unknown = defaultConnect(opts, (err, sock) => {
        if (err !== null) {
          cb(err, null);
          return;
        }
        if (destroyed) {
          sock.destroy();
          cb(new OpenAiWsClosedError(), null);
          return;
        }
        trackRawSocket(sock);
        cb(null, sock);
      });
      if (connecting instanceof Socket) trackRawSocket(connecting);
    },
  });
  const ws = new UndiciWebSocket(url, { headers, dispatcher: agent }) as unknown as OpenAiWsLike;
  ws.addEventListener("close", () => {
    void teardownAgent(agent, "close");
  });
  const hasAgentDestroy =
    typeof (agent as unknown as Record<string, unknown>).destroy === "function";
  return {
    ws,
    connectingCloseIsImmediate: !hasAgentDestroy,
    destroy: async () => {
      destroyed = true;
      for (const sock of rawSockets) sock.destroy();
      rawSockets.clear();
      await teardownAgent(agent, "destroy");
    },
  };
}

function safeClose(ws: OpenAiWsLike | undefined): void {
  if (ws === undefined) return;
  try {
    ws.close();
  } catch {
    // Closing an already-closed or failed socket is a no-op.
  }
}

function confirmSocketClose(ws: OpenAiWsLike, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WS_CLOSED) {
      resolve();
      return;
    }
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.removeEventListener("close", onClose);
      ws.removeEventListener("error", onError);
      if (err === undefined) resolve();
      else reject(err);
    };
    const onClose = () => finish();
    const onError = () => {
      if (ws.readyState === WS_CLOSED) finish();
    };
    const timer = setTimeout(() => {
      if (ws.readyState === WS_CLOSED) finish();
      else finish(new Error("OpenAI Responses WebSocket close timed out without confirmation"));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);
    safeClose(ws);
    if (ws.readyState === WS_CLOSED) finish();
  });
}

/** Wait `ms` via `delayFn`, rejecting immediately if `shutdown` or `signal` aborts. */
export async function delayUntilClosed(
  ms: number,
  delayFn: (ms: number) => Promise<void>,
  shutdown: AbortSignal,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (shutdown.aborted) throw new OpenAiWsClosedError();
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onStop = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(shutdown.aborted ? new OpenAiWsClosedError() : abortReason(signal));
    };
    const cleanup = () => {
      shutdown.removeEventListener("abort", onStop);
      signal?.removeEventListener("abort", onStop);
    };
    shutdown.addEventListener("abort", onStop, { once: true });
    signal?.addEventListener("abort", onStop, { once: true });
    delayFn(ms).then(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
  if (shutdown.aborted) throw new OpenAiWsClosedError();
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException("Aborted", "AbortError");
}

function messageDataText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return "";
}

function hasReportedUsage(resp: Record<string, unknown>): boolean {
  const usage = isRecord(resp.usage) ? resp.usage : undefined;
  return (
    usage !== undefined &&
    (isFiniteNumber(usage.input_tokens) || isFiniteNumber(usage.output_tokens))
  );
}

function extractRetryAfterMs(
  msg: Record<string, unknown>,
  errObj: Record<string, unknown>,
): number | undefined {
  for (const rawMs of [msg.retry_after_ms, errObj.retry_after_ms]) {
    if (isFiniteNumber(rawMs) && rawMs >= 0) return Math.round(rawMs);
  }
  if (isRecord(msg.headers)) {
    for (const [key, val] of Object.entries(msg.headers)) {
      if (key.toLowerCase() === "retry-after" && typeof val === "string") {
        return retryAfterMs(val, Date.now());
      }
    }
  }
  for (const raw of [msg.retry_after, errObj.retry_after, msg.retryAfter, errObj.retryAfter]) {
    if (isFiniteNumber(raw) && raw >= 0) return Math.round(raw * 1000);
    if (typeof raw === "string") return retryAfterMs(raw, Date.now());
  }
  return undefined;
}

const CODE_STATUS_MAP: Readonly<Record<string, number>> = {
  rate_limit_exceeded: 429,
  slow_down: 429,
  insufficient_quota: 429,
  credit_balance_exhausted: 429,
  server_is_overloaded: 503,
  invalid_prompt: 400,
  previous_response_not_found: 400,
  misalignment_policy_violation: 403,
};

function inferredStatus(
  msg: Record<string, unknown>,
  errObj: Record<string, unknown>,
): number | undefined {
  if (typeof msg.status === "number") return msg.status;
  if (typeof errObj.status === "number") return errObj.status;
  const code =
    typeof errObj.code === "string"
      ? errObj.code
      : typeof errObj.type === "string"
        ? errObj.type
        : undefined;
  return code === undefined ? undefined : CODE_STATUS_MAP[code];
}

/** Persistent WebSocket transport for OpenAI Responses (`wss://api.openai.com/v1/responses`). */
export class OpenAiResponsesWsClient {
  private ws: OpenAiWsLike | undefined;
  private connecting: OpenAiWsLike | undefined;
  private openedAt = 0;
  private detachIdle: (() => void) | undefined;
  private cancelConnect: (() => void) | undefined;
  private cancelInFlight: (() => void) | undefined;
  private inFlight = false;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  /** Every socket whose close handshake was started; `close()` awaits all of them. */
  private readonly pendingClosures = new Set<Promise<void>>();
  /** Managed undici teardowns keyed by socket so connecting and active TCP sockets always die on close. */
  private readonly managedSockets = new Map<OpenAiWsLike, ManagedSocket>();
  private unconfirmedCloseError: Error | undefined;
  private readonly wsUrl: string;
  private readonly customFactory: OpenAiWsFactory | undefined;
  private readonly connectTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly now: () => number;
  private readonly classifyError: OpenAiWsErrorClassifier;

  constructor(
    httpEndpoint: string,
    private readonly apiKey: string,
    options: OpenAiResponsesWsOptions,
  ) {
    this.wsUrl = httpEndpoint.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
    this.customFactory = options.webSocketFactory;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.classifyError = options.classifyError;
  }

  private openSocket(): OpenAiWsLike {
    const headers = { Authorization: `Bearer ${this.apiKey}` };
    if (this.customFactory !== undefined) return this.customFactory(this.wsUrl, headers);
    const managed = createManagedSocket(this.wsUrl, headers);
    this.managedSockets.set(managed.ws, managed);
    return managed.ws;
  }

  private async destroyManaged(ws: OpenAiWsLike | undefined): Promise<void> {
    if (ws === undefined) return;
    const managed = this.managedSockets.get(ws);
    if (managed === undefined) return;
    this.managedSockets.delete(ws);
    await managed.destroy();
  }

  private async closeSocketConfirmed(ws: OpenAiWsLike, timeoutMs: number): Promise<void> {
    if (ws.readyState === WS_CLOSED) return;
    const managed = this.managedSockets.get(ws);
    if (managed?.connectingCloseIsImmediate === true && ws.readyState === WS_CONNECTING) {
      safeClose(ws);
      return;
    }
    await confirmSocketClose(ws, timeoutMs);
  }

  private trackClose(ws: OpenAiWsLike | undefined): void {
    if (ws === undefined) return;
    if (ws.readyState === WS_CLOSED) {
      const cleanup = this.destroyManaged(ws).finally(() => this.pendingClosures.delete(cleanup));
      this.pendingClosures.add(cleanup);
      return;
    }
    const closing = this.closeSocketConfirmed(ws, this.closeTimeoutMs)
      .catch((error) => {
        // Record unconfirmed graceful close even when forcing TCP teardown so close() surfaces
        // providerCleanupError while the managed destroy still prevents any socket leak.
        if (this.unconfirmedCloseError === undefined) {
          this.unconfirmedCloseError = error instanceof Error ? error : new Error(String(error));
        }
      })
      .then(() => this.destroyManaged(ws))
      .finally(() => {
        this.pendingClosures.delete(closing);
      });
    this.pendingClosures.add(closing);
  }

  private attachIdleHandlers(ws: OpenAiWsLike): void {
    const clear = () => {
      if (this.ws !== ws) return;
      this.detachIdle?.();
      this.detachIdle = undefined;
      this.ws = undefined;
    };
    ws.addEventListener("close", clear);
    ws.addEventListener("error", clear);
    this.detachIdle = () => {
      ws.removeEventListener("close", clear);
      ws.removeEventListener("error", clear);
    };
  }

  private async ensureOpen(signal: AbortSignal | undefined): Promise<OpenAiWsLike> {
    if (this.closed) throw new OpenAiWsClosedError();
    if (
      this.ws !== undefined &&
      this.ws.readyState === WS_OPEN &&
      this.now() - this.openedAt < MAX_CONNECTION_AGE_MS
    ) {
      return this.ws;
    }
    this.closeNow();
    signal?.throwIfAborted();
    let ws: OpenAiWsLike;
    try {
      ws = this.openSocket();
    } catch (error) {
      if (isComputerUseAdmissionLimitError(error)) throw new ComputerUseAdmissionLimitError();
      throw new OpenAiWsError("OpenAI Responses WebSocket connect error", false);
    }
    this.connecting = ws;
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        if (this.connecting === ws) this.connecting = undefined;
        this.cancelConnect = undefined;
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onFailure);
        ws.removeEventListener("close", onFailure);
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        this.trackClose(ws);
        reject(new OpenAiWsError("OpenAI Responses WebSocket connect timeout", false));
      }, this.connectTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.trackClose(ws);
        reject(abortReason(signal));
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.closed) {
          this.trackClose(ws);
          reject(new OpenAiWsClosedError());
          return;
        }
        this.ws = ws;
        this.openedAt = this.now();
        this.attachIdleHandlers(ws);
        resolve(ws);
      };
      const onFailure = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.trackClose(ws);
        reject(new OpenAiWsError("OpenAI Responses WebSocket connect error", false));
      };
      this.cancelConnect = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new OpenAiWsClosedError());
      };

      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onFailure);
      ws.addEventListener("close", onFailure);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (ws.readyState === WS_OPEN) onOpen();
    });
  }

  private rejectWsErrorEvent(
    msg: Record<string, unknown>,
    errObj: Record<string, unknown>,
    reject: (reason: Error) => void,
  ): void {
    const retryMs = extractRetryAfterMs(msg, errObj);
    if (errObj.code === CONNECTION_LIMIT_CODE) {
      this.closeNow();
      const status = typeof msg.status === "number" ? msg.status : 400;
      reject(
        new OpenAiWsRetryableError(
          `OpenAI Responses ${status} ${CONNECTION_LIMIT_CODE}`,
          status,
          retryMs,
          true,
        ),
      );
      return;
    }
    const status = inferredStatus(msg, errObj);
    if (status === undefined) {
      // Check policy/ZDR/summary latches even on flat error events with no numeric status.
      const bodyText = JSON.stringify({ error: errObj });
      const probe = this.classifyError(400, bodyText);
      if (probe.error.name !== "Error") {
        reject(probe.error);
        return;
      }
      reject(new Error("OpenAI Responses WebSocket error"));
      return;
    }
    const classified = this.classifyError(status, JSON.stringify({ error: errObj }));
    if (classified.terminal) {
      reject(classified.error);
      return;
    }
    reject(new OpenAiWsRetryableError(classified.error.message, status, retryMs, false));
  }

  private rejectResponseFailed(
    msg: Record<string, unknown>,
    resp: Record<string, unknown>,
    reject: (reason: Error) => void,
  ): void {
    const errObj = isRecord(resp.error) ? resp.error : {};
    const status = inferredStatus(msg, errObj);
    const bodyText = JSON.stringify({ error: errObj });
    const classified = this.classifyError(status ?? 500, bodyText);
    const isPolicyLatch =
      classified.error.name === "ZdrError" || classified.error.name === "SummaryRejectionError";
    if (classified.terminal && !isPolicyLatch) {
      reject(classified.error);
      return;
    }
    // A `response.failed` without usage arrived after request execution started, so tokens may
    // already have been billed. Treat non-terminal and policy-latch failures as post-dispatch
    // ambiguous failures so retries remain spend-gated.
    this.closeNow();
    reject(
      new OpenAiWsError(
        status === undefined
          ? "OpenAI Responses WebSocket response failed"
          : classified.error.message,
        true,
      ),
    );
  }

  private sendOnSocket(
    ws: OpenAiWsLike,
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onDispatched?: () => void,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        this.cancelInFlight = undefined;
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("close", onClose);
        ws.removeEventListener("error", onError);
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onAbort = () => {
        finish(() => {
          this.closeNow();
          reject(abortReason(signal));
        });
      };
      const onMessage = (event: { data?: unknown }) => {
        let msg: Record<string, unknown>;
        try {
          const parsed = JSON.parse(messageDataText(event.data)) as unknown;
          if (!isRecord(parsed)) return;
          msg = parsed;
        } catch {
          return;
        }
        const type = typeof msg.type === "string" ? msg.type : "";
        if (type === "response.completed" || type === "response.incomplete") {
          finish(() => {
            if (!isRecord(msg.response)) {
              this.closeNow();
              reject(
                new OpenAiWsError("OpenAI Responses WebSocket missing response payload", true),
              );
              return;
            }
            resolve(msg.response);
          });
        } else if (type === "response.failed") {
          finish(() => {
            const resp = isRecord(msg.response) ? msg.response : {};
            if (hasReportedUsage(resp)) {
              resolve({
                ...resp,
                status: typeof resp.status === "string" ? resp.status : "failed",
              });
              return;
            }
            this.rejectResponseFailed(msg, resp, reject);
          });
        } else if (type === "error") {
          finish(() => {
            const errObj = isRecord(msg.error) ? msg.error : msg;
            this.rejectWsErrorEvent(msg, errObj, reject);
          });
        }
      };
      const onClose = () => {
        finish(() => {
          this.closeNow();
          reject(new OpenAiWsError("OpenAI Responses WebSocket closed mid-turn", true));
        });
      };
      const onError = () => {
        finish(() => {
          this.closeNow();
          reject(new OpenAiWsError("OpenAI Responses WebSocket transport error", true));
        });
      };
      this.cancelInFlight = () => {
        finish(() => reject(new OpenAiWsClosedError()));
      };

      ws.addEventListener("message", onMessage);
      ws.addEventListener("close", onClose);
      ws.addEventListener("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        onDispatched?.();
        ws.send(JSON.stringify({ type: "response.create", ...body }));
      } catch (error) {
        finish(() => {
          this.closeNow();
          if (isComputerUseAdmissionLimitError(error)) {
            reject(new ComputerUseAdmissionLimitError());
            return;
          }
          reject(new OpenAiWsError("OpenAI Responses WebSocket send error", true));
        });
      }
    });
  }

  /**
   * Send one `response.create` event over the WebSocket and resolve with the completed,
   * incomplete, or usage-bearing failed response payload.
   */
  async send(
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onDispatched?: () => void,
  ): Promise<unknown> {
    if (this.closed) throw new OpenAiWsClosedError();
    if (this.inFlight) {
      throw new Error("OpenAI Responses WebSocket already has a request in flight");
    }
    this.inFlight = true;
    try {
      const ws = await this.ensureOpen(signal);
      if (this.closed) throw new OpenAiWsClosedError();
      signal?.throwIfAborted();
      if (ws.readyState !== WS_OPEN) {
        this.closeNow();
        throw new OpenAiWsError("OpenAI Responses WebSocket closed before send", false);
      }
      return await this.sendOnSocket(ws, body, signal, onDispatched);
    } finally {
      this.inFlight = false;
    }
  }

  /** Close the current socket and track its confirmation so `close()` never misses an orphan. */
  closeNow(): void {
    this.detachIdle?.();
    this.detachIdle = undefined;
    const active = this.ws;
    const pending = this.connecting;
    this.ws = undefined;
    this.connecting = undefined;
    this.trackClose(active);
    if (pending !== undefined && pending !== active) this.trackClose(pending);
  }

  /**
   * Permanently shut down the client, cancelling any connecting or in-flight request, awaiting
   * every socket closure up to `timeoutMs`, and tearing down managed transport sockets. Rejects
   * when any socket closure was not confirmed in time.
   */
  async close(timeoutMs = this.closeTimeoutMs): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closed = true;
    const socket = this.connecting ?? this.ws;
    this.detachIdle?.();
    this.detachIdle = undefined;
    this.ws = undefined;
    this.connecting = undefined;
    const cancelConnect = this.cancelConnect;
    const cancelInFlight = this.cancelInFlight;
    this.cancelConnect = undefined;
    this.cancelInFlight = undefined;
    cancelConnect?.();
    cancelInFlight?.();

    const finishClose = async (): Promise<void> => {
      let currentErr: Error | undefined;
      try {
        if (socket !== undefined) {
          await this.closeSocketConfirmed(socket, timeoutMs);
        }
      } catch (error) {
        currentErr = error instanceof Error ? error : new Error(String(error));
      } finally {
        await Promise.all(Array.from(this.pendingClosures));
        const managedList = Array.from(this.managedSockets.values());
        this.managedSockets.clear();
        await Promise.all(managedList.map((managed) => managed.destroy()));
      }
      const unconfirmed = currentErr ?? this.unconfirmedCloseError;
      if (unconfirmed !== undefined) throw unconfirmed;
    };
    this.closePromise = finishClose();
    return this.closePromise;
  }
}
