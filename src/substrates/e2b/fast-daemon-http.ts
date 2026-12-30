// HTTP/1.1 keep-alive transport and JSON/error framing for the in-sandbox E2B fast daemon.
// Every request carries `Authorization: Bearer <token>`, enforces HTTPS for non-loopback hosts,
// bounds response sizes, scrubs the bearer token from transport errors, retries idempotent GETs
// once on a stale keep-alive socket reset, and tracks whether a request could have reached the
// server so callers never double-dispatch mutating actions.

import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";

import { redactText, toErrorMessage } from "../../evidence/redaction.js";

const REUSED_SOCKET_RESET_CODES = new Set(["ECONNRESET", "EPIPE", "ERR_SOCKET_CLOSED"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const NOT_DISPATCHED_HEADER = "x-fast-daemon-not-dispatched";
const IDLE_SOCKET_TTL_MS = 4_000;

function destroyIdleSocket(this: Socket): void {
  this.destroy();
}

/** The daemon rejected an input before executing any event (for example non-ASCII text). */
export class E2BFastDaemonUnsupportedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`fast daemon cannot map input directly (${reason})`);
    this.name = "E2BFastDaemonUnsupportedError";
    this.reason = reason;
  }
}

/** A transport, protocol or daemon error; `dispatched` is false only when no request reached the server. */
export class E2BFastDaemonRequestError extends Error {
  readonly dispatched: boolean;
  readonly statusCode?: number;

  constructor(message: string, dispatched: boolean, statusCode?: number) {
    super(message);
    this.name = "E2BFastDaemonRequestError";
    this.dispatched = dispatched;
    if (statusCode !== undefined) this.statusCode = statusCode;
  }
}

export interface FastDaemonRawResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

interface FastDaemonHttpRequest {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: Buffer;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
  readonly onAbortAfterDispatch?: () => void;
}

export interface FastDaemonHttpRequester {
  request(options: FastDaemonHttpRequest): Promise<FastDaemonRawResponse>;
  destroy(): void;
}

export function scrubFastDaemonText(text: string, token: string): string {
  return redactText(token.length > 0 ? text.replaceAll(token, "[REDACTED_SECRET]") : text);
}

/**
 * Normalize a daemon host or origin URL. Plain HTTP is allowed only for loopback addresses so
 * the per-session bearer token never travels in cleartext over a network.
 */
export function normalizeFastDaemonOrigin(rawHostOrUrl: string): URL {
  const trimmed = rawHostOrUrl.trim();
  const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    throw new Error("fast daemon host URL must be a plain origin without credentials or path");
  }
  if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("fast daemon requires HTTPS for non-loopback hosts");
  }
  return new URL(parsed.origin);
}

function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function buildRequestHeaders(
  token: string,
  extraHeaders: Readonly<Record<string, string>> | undefined,
  body: Buffer | undefined,
): Record<string, string | number> {
  const headers: Record<string, string | number> = {
    ...extraHeaders,
    Authorization: `Bearer ${token}`,
    Connection: "keep-alive",
  };
  if (body !== undefined) {
    headers["Content-Length"] = body.byteLength;
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

function isSocketEstablished(
  socket: Socket,
  secure: boolean,
  reusedSocket: boolean,
  establishedSockets: WeakSet<Socket>,
): boolean {
  if (reusedSocket) return true;
  if (!secure) return !socket.connecting;
  return establishedSockets.has(socket) || Boolean((socket as TLSSocket).getCipher?.());
}

function sendOnce(
  origin: URL,
  agent: http.Agent | https.Agent,
  establishedSockets: WeakSet<Socket>,
  token: string,
  extraHeaders: Readonly<Record<string, string>> | undefined,
  options: FastDaemonHttpRequest,
): Promise<{ response?: FastDaemonRawResponse; retryReused?: true }> {
  const secure = origin.protocol === "https:";
  const transport = secure ? https : http;
  if (options.signal?.aborted) return Promise.reject(abortError());

  return new Promise((resolve, reject) => {
    let settled = false;
    let dispatched = false;
    let responseStarted = false;
    let boundSocket: Socket | undefined;
    const headers = buildRequestHeaders(token, extraHeaders, options.body);
    const connectEvent = secure ? "secureConnect" : "connect";
    const onConnect = (): void => {
      if (boundSocket !== undefined) establishedSockets.add(boundSocket);
      dispatched = true;
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      boundSocket?.off(connectEvent, onConnect);
    };
    const finishReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const finishResolve = (result: {
      response?: FastDaemonRawResponse;
      retryReused?: true;
    }): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const req = transport.request(
      {
        hostname: origin.hostname.replace(/^\[|\]$/g, ""),
        port: origin.port === "" ? (secure ? 443 : 80) : Number(origin.port),
        path: options.path,
        method: options.method,
        headers,
        agent,
      },
      (res) => {
        dispatched = true;
        responseStarted = true;
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > options.maxBytes) {
            req.destroy();
            finishReject(
              new E2BFastDaemonRequestError(
                `fast daemon response exceeded ${options.maxBytes} byte limit`,
                true,
                res.statusCode,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (error) => {
          finishReject(
            new E2BFastDaemonRequestError(
              scrubFastDaemonText(toErrorMessage(error), token),
              true,
              res.statusCode,
            ),
          );
        });
        res.on("end", () => {
          finishResolve({
            response: {
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks, totalBytes),
            },
          });
        });
      },
    );

    req.on("socket", (socket) => {
      boundSocket = socket;
      // Clear any idle pool timer while this socket carries an active request (which may be a
      // multi-second paced type or glide).
      socket.off("timeout", destroyIdleSocket);
      socket.setTimeout(0);
      // Detect already-established TLS sessions even on queued sockets (`reusedSocket === false`).
      if (isSocketEstablished(socket, secure, req.reusedSocket, establishedSockets)) {
        establishedSockets.add(socket);
        dispatched = true;
      } else {
        socket.once(connectEvent, onConnect);
      }
    });
    const timer = setTimeout(() => {
      if (settled) return;
      if (dispatched) options.onAbortAfterDispatch?.();
      finishReject(
        new E2BFastDaemonRequestError(
          `fast daemon request timed out after ${options.timeoutMs} ms`,
          dispatched,
        ),
      );
      req.destroy();
    }, options.timeoutMs);
    const onAbort = (): void => {
      if (settled) return;
      if (dispatched) options.onAbortAfterDispatch?.();
      finishReject(abortError());
      req.destroy();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (settled) return;
      if (options.signal?.aborted) {
        finishReject(abortError());
        return;
      }
      const code = typeof error.code === "string" ? error.code : "";
      // A pooled keep-alive socket closed by the server/proxy while idle fails before any response
      // arrives; retry idempotent GETs once on a fresh socket instead of degrading permanently.
      if (
        options.method === "GET" &&
        req.reusedSocket &&
        !responseStarted &&
        (REUSED_SOCKET_RESET_CODES.has(code) || error.message.includes("socket hang up"))
      ) {
        finishResolve({ retryReused: true });
        return;
      }
      // If TCP connect (HTTP) or TLS secureConnect (HTTPS) never completed, zero HTTP bytes left
      // the client; otherwise treat the request as dispatched and signal cooperative cancellation.
      const preDispatch = !dispatched && !responseStarted;
      if (!preDispatch) options.onAbortAfterDispatch?.();
      finishReject(
        new E2BFastDaemonRequestError(
          scrubFastDaemonText(toErrorMessage(error), token),
          !preDispatch,
        ),
      );
    });
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

export function createFastDaemonRequester(
  origin: URL,
  token: string,
  extraHeaders: Readonly<Record<string, string>> | undefined,
  tlsCa?: string | Buffer,
): FastDaemonHttpRequester {
  const secure = origin.protocol === "https:";
  const agent = secure
    ? new https.Agent({
        keepAlive: true,
        maxSockets: 4,
        ...(tlsCa === undefined ? {} : { ca: tlsCa }),
      })
    : new http.Agent({ keepAlive: true, maxSockets: 4 });
  // Retire idle pooled sockets proactively so an edge proxy idle close does not interrupt a POST.
  agent.on("free", (socket: Socket) => {
    socket.off("timeout", destroyIdleSocket);
    socket.setTimeout(IDLE_SOCKET_TTL_MS, destroyIdleSocket);
  });

  const establishedSockets = new WeakSet<Socket>();
  return {
    async request(options: FastDaemonHttpRequest): Promise<FastDaemonRawResponse> {
      const deadline = Date.now() + options.timeoutMs;
      const first = await sendOnce(origin, agent, establishedSockets, token, extraHeaders, options);
      if (first.response !== undefined) return first.response;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new E2BFastDaemonRequestError(
          `fast daemon request timed out after ${options.timeoutMs} ms`,
          false,
        );
      }
      const second = await sendOnce(origin, agent, establishedSockets, token, extraHeaders, {
        ...options,
        timeoutMs: remainingMs,
      });
      if (second.response !== undefined) return second.response;
      throw new E2BFastDaemonRequestError("fast daemon connection closed before response", false);
    },
    destroy: () => agent.destroy(),
  };
}

function parseJsonBody(body: Buffer, status: number): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // Handled below as a protocol error.
  }
  throw new E2BFastDaemonRequestError(
    `fast daemon returned non-JSON response (HTTP ${status})`,
    true,
    status,
  );
}

export function assertFastDaemonOkJson(response: FastDaemonRawResponse): Record<string, unknown> {
  const markedNotDispatched = response.headers[NOT_DISPATCHED_HEADER] === "1";
  if (response.status === 422) {
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = parseJsonBody(response.body, response.status);
    } catch {
      parsed = undefined;
    }
    if (
      markedNotDispatched &&
      parsed !== undefined &&
      parsed.ok === false &&
      parsed.unsupported === true &&
      typeof parsed.reason === "string" &&
      parsed.reason.length > 0
    ) {
      throw new E2BFastDaemonUnsupportedError(parsed.reason);
    }
    throw new E2BFastDaemonRequestError(
      "fast daemon returned unmarked or malformed HTTP 422",
      true,
      422,
    );
  }
  // Pre-dispatch parameter/size rejections from the daemon itself (marked by header) execute
  // nothing and delegate cleanly to stock xdotool without degrading the daemon.
  if ((response.status === 400 || response.status === 413) && markedNotDispatched) {
    let reason = `http_${response.status}`;
    try {
      const parsed = parseJsonBody(response.body, response.status);
      if (typeof parsed.reason === "string" && parsed.reason.length > 0) reason = parsed.reason;
      else if (typeof parsed.error === "string" && parsed.error.length > 0) reason = parsed.error;
    } catch {
      // Keep default reason.
    }
    throw new E2BFastDaemonUnsupportedError(reason);
  }
  if (response.status === 503 && markedNotDispatched) {
    throw new E2BFastDaemonRequestError(
      "fast daemon rejected connection at capacity before dispatch",
      false,
      503,
    );
  }
  if (response.status < 200 || response.status >= 300) {
    // Any other 4xx/5xx HTTP response (including 502/503/504) may follow partial or full
    // execution; never classify it as pre-dispatch.
    throw new E2BFastDaemonRequestError(
      `fast daemon returned HTTP ${response.status}`,
      true,
      response.status,
    );
  }
  const parsed = parseJsonBody(response.body, response.status);
  if (parsed.ok !== true) {
    throw new E2BFastDaemonRequestError(
      "fast daemon response did not confirm ok: true",
      true,
      response.status,
    );
  }
  return parsed;
}
