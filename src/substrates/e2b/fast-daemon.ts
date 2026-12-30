// Host-side lifecycle and client for the in-sandbox E2B fast daemon.
// The daemon runs python3 stdlib + ctypes libX11/libXtst + synchronous shared-memory X11 capture inside
// the sandbox on an ephemeral OS-assigned port (confirmed via a private 0700 ready file before any
// bearer token is sent over the network).
//
// Trust boundary: E2B's ingress edge terminates HTTPS and forwards HTTP to `0.0.0.0:<port>` inside
// the sandbox. The per-session 256-bit hex bearer token is therefore the primary application-level
// access control on every HTTP and WebSocket route; it is registered in RunSecrets before sandbox
// I/O, staged in a 0600 file inside a 0700 directory, unlinked by the daemon on boot, and sent
// only over HTTPS for non-loopback hosts.
//
// Startup and every runtime call fail safe: if the daemon cannot start or later breaks, the
// executor marks it degraded, emits one scrubbed diagnostic note, and falls back to stock
// xdotool and desktop.screenshot() without double-dispatching mutating actions.

import { randomBytes } from "node:crypto";

import { screenshotEvidenceError } from "../../evidence/image.js";
import { toErrorMessage } from "../../evidence/redaction.js";
import type { X11Point } from "../x11/translator.js";
import { shellQuote } from "../shell.js";
import {
  assertFastDaemonOkJson,
  createFastDaemonRequester,
  E2BFastDaemonRequestError,
  E2BFastDaemonUnsupportedError,
  normalizeFastDaemonOrigin,
  scrubFastDaemonText,
  type FastDaemonHttpRequester,
} from "./fast-daemon-http.js";
import { FAST_DAEMON_SCRIPT } from "./fast-daemon-script.js";
import type { E2BDesktopSandbox } from "./sdk.js";

export { E2BFastDaemonRequestError, E2BFastDaemonUnsupportedError };

export const FAST_DAEMON_TYPE_DELAY_MS = 75;
export const FAST_DAEMON_TYPE_JITTER_MS = 15;

const DEFAULT_CAPTURE_FPS = 20;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 15_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const STARTUP_POLL_INTERVAL_MS = 200;
const SHUTDOWN_TIMEOUT_MS = 1_500;
const CANCEL_TIMEOUT_MS = 1_500;
const TYPE_CHUNK_CHARS = 80;
const MAX_JSON_RESPONSE_BYTES = 1024 * 1024;
const MAX_PNG_RESPONSE_BYTES = 32 * 1024 * 1024;
const DAEMON_DIR_PATTERN = /^\/tmp\/humanish-fast-daemon-[A-Za-z0-9]+$/;
const LAUNCH_OUTPUT_PATTERN = /^(\d+)\s+(\d+)$/;

interface E2BFastDaemonHealth {
  readonly ok: boolean;
  readonly seq: number;
  readonly captureReady: boolean;
  readonly captureError: string | undefined;
  readonly inputMode: string;
  readonly width: number;
  readonly height: number;
}

export interface E2BFastDaemonOptions {
  /** Bind port inside the sandbox; 0 (default) lets the OS pick a free ephemeral port. */
  readonly port?: number;
  readonly resolution?: readonly [number, number];
  readonly captureFps?: number;
  readonly requestTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly typeDelayMs?: number;
  readonly typeJitterMs?: number;
  /** Registers the freshly minted bearer token in RunSecrets before any sandbox I/O. */
  readonly registerSecrets?: (values: readonly string[]) => void;
  /** Receives at most one scrubbed non-fatal note if startup or a later request falls back. */
  readonly onDiagnostic?: (note: string) => void;
  /** Test override to point directly at a local http://127.0.0.1:<port> daemon. */
  readonly baseUrl?: string;
}

export interface E2BFastDaemonClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly requestTimeoutMs?: number;
  readonly typeDelayMs?: number;
  readonly typeJitterMs?: number;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly registerSecrets?: (values: readonly string[]) => void;
  readonly onDiagnostic?: (note: string) => void;
  readonly cleanupRemote?: () => Promise<void>;
}

interface FastDaemonPointerMotionOpts {
  readonly glide?: boolean;
  readonly stepMs?: number;
  readonly seed?: string;
  readonly signal?: AbortSignal;
}

export interface E2BFastDaemon {
  readonly baseUrl: string;
  readonly degraded: boolean;
  readonly typeDelayMs: number;
  readonly typeJitterMs: number;
  markDegraded(reason?: string): void;
  health(signal?: AbortSignal, timeoutMs?: number): Promise<E2BFastDaemonHealth>;
  readPointer(signal?: AbortSignal): Promise<X11Point>;
  capturePng(options?: { fresh?: boolean; signal?: AbortSignal }): Promise<Buffer>;
  move(x: number, y: number, options?: FastDaemonPointerMotionOpts): Promise<void>;
  glide(points: readonly X11Point[], stepMs: number, signal?: AbortSignal): Promise<void>;
  click(
    options: FastDaemonPointerMotionOpts & {
      readonly x?: number;
      readonly y?: number;
      readonly button?: 1 | 2 | 3;
      readonly count?: 1 | 2 | 3;
      readonly delayMs?: number;
    },
  ): Promise<void>;
  button(
    options: FastDaemonPointerMotionOpts & {
      readonly action: "down" | "up";
      readonly button?: 1 | 2 | 3;
      readonly x?: number;
      readonly y?: number;
    },
  ): Promise<void>;
  scroll(
    options: FastDaemonPointerMotionOpts & {
      readonly x?: number;
      readonly y?: number;
      readonly button: 4 | 5 | 6 | 7;
      readonly repeat?: number;
      readonly delayMs?: number;
    },
  ): Promise<void>;
  drag(
    options: Omit<FastDaemonPointerMotionOpts, "glide"> & {
      readonly points: readonly X11Point[];
      readonly button?: 1 | 2 | 3;
      readonly approachGlide?: boolean;
      readonly dragGlide?: boolean;
    },
  ): Promise<void>;
  typeText(
    text: string,
    options?: { delayMs?: number; jitterMs?: number; signal?: AbortSignal },
  ): Promise<void>;
  key(options: {
    chord: string;
    mode?: "press" | "down" | "up";
    clearModifiers?: boolean;
    signal?: AbortSignal;
  }): Promise<void>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

/** Generate a fresh 256-bit (64 hex char) per-session bearer token. */
export function generateFastDaemonToken(): string {
  return randomBytes(32).toString("hex");
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function extractCommandStdout(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const obj = error as { stdout?: unknown; result?: { stdout?: unknown } };
  if (typeof obj.stdout === "string") return obj.stdout;
  if (typeof obj.result?.stdout === "string") return obj.result.stdout;
  return undefined;
}

function motionPayload(
  opts: FastDaemonPointerMotionOpts,
  defaultGlide: boolean,
): Record<string, unknown> {
  return {
    glide: defaultGlide ? opts.glide !== false : opts.glide === true,
    ...(opts.stepMs === undefined ? {} : { step_ms: opts.stepMs }),
    ...(opts.seed === undefined ? {} : { seed: opts.seed }),
  };
}

/** Split text into bounded chunks by code points so a long type cannot exceed edge proxy timeouts. */
function chunkCodePoints(text: string, chunkSize: number): string[] {
  const units = [...text];
  if (units.length <= chunkSize) return [text];
  const chunks: string[] = [];
  for (let i = 0; i < units.length; i += chunkSize) {
    chunks.push(units.slice(i, i + chunkSize).join(""));
  }
  return chunks;
}

class FastDaemonClient implements E2BFastDaemon {
  readonly baseUrl: string;
  readonly typeDelayMs: number;
  readonly typeJitterMs: number;
  readonly #token: string;
  readonly #requestTimeoutMs: number;
  readonly #requester: FastDaemonHttpRequester;
  readonly #onDiagnostic: ((note: string) => void) | undefined;
  readonly #cleanupRemote: (() => Promise<void>) | undefined;
  #degraded = false;
  #diagnosticSent = false;
  #closed = false;
  #opSeq = 0;

  constructor(options: E2BFastDaemonClientOptions) {
    const origin = normalizeFastDaemonOrigin(options.baseUrl);
    if (options.token.length < 32)
      throw new Error("fast daemon bearer token must be at least 32 characters");
    options.registerSecrets?.([options.token]);
    this.baseUrl = origin.origin;
    this.#token = options.token;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.typeDelayMs = options.typeDelayMs ?? FAST_DAEMON_TYPE_DELAY_MS;
    this.typeJitterMs = options.typeJitterMs ?? FAST_DAEMON_TYPE_JITTER_MS;
    this.#requester = createFastDaemonRequester(origin, options.token, options.extraHeaders);
    this.#onDiagnostic = options.onDiagnostic;
    this.#cleanupRemote = options.cleanupRemote;
  }

  get degraded(): boolean {
    return this.#degraded;
  }

  markDegraded(reason?: string): void {
    this.#degraded = true;
    if (this.#diagnosticSent) return;
    this.#diagnosticSent = true;
    const detail =
      reason === undefined || reason.trim() === ""
        ? ""
        : ` (${scrubFastDaemonText(reason.trim(), this.#token)})`;
    this.#onDiagnostic?.(
      `E2B fast desktop daemon degraded${detail}; falling back to stock xdotool and screenshot commands.`,
    );
  }

  #sendCancelBestEffort(opId?: string): void {
    if (this.#closed) return;
    void this.#requester
      .request({
        method: "POST",
        path: "/cancel",
        body: Buffer.from(JSON.stringify(opId === undefined ? {} : { op_id: opId }), "utf8"),
        timeoutMs: CANCEL_TIMEOUT_MS,
        maxBytes: MAX_JSON_RESPONSE_BYTES,
      })
      .catch(() => undefined);
  }

  async cancel(): Promise<void> {
    if (this.#closed) return;
    await this.#requester
      .request({
        method: "POST",
        path: "/cancel",
        body: Buffer.from("{}", "utf8"),
        timeoutMs: CANCEL_TIMEOUT_MS,
        maxBytes: MAX_JSON_RESPONSE_BYTES,
      })
      .catch(() => undefined);
  }

  async #postJson(
    endpoint: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
    cancelOnAbort = false,
  ): Promise<Record<string, unknown>> {
    if (this.#closed || this.#degraded)
      throw new E2BFastDaemonRequestError("fast daemon is unavailable", false);
    const opId = cancelOnAbort ? `op-${++this.#opSeq}` : undefined;
    const bodyPayload = opId === undefined ? payload : { ...payload, op_id: opId };
    const response = await this.#requester.request({
      method: "POST",
      path: endpoint,
      body: Buffer.from(JSON.stringify(bodyPayload), "utf8"),
      timeoutMs,
      maxBytes: MAX_JSON_RESPONSE_BYTES,
      ...(signal === undefined ? {} : { signal }),
      ...(opId === undefined
        ? {}
        : { onAbortAfterDispatch: () => this.#sendCancelBestEffort(opId) }),
    });
    return assertFastDaemonOkJson(response);
  }

  async #getJson(
    endpoint: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.#closed || this.#degraded)
      throw new E2BFastDaemonRequestError("fast daemon is unavailable", false);
    const response = await this.#requester.request({
      method: "GET",
      path: endpoint,
      timeoutMs,
      maxBytes: MAX_JSON_RESPONSE_BYTES,
      ...(signal === undefined ? {} : { signal }),
    });
    return assertFastDaemonOkJson(response);
  }

  async health(signal?: AbortSignal, timeoutMs?: number): Promise<E2BFastDaemonHealth> {
    const budgetMs = Math.min(this.#requestTimeoutMs, timeoutMs ?? 5_000);
    const data = await this.#getJson("/health", Math.max(1, budgetMs), signal);
    return {
      ok: data.ok === true,
      seq: typeof data.seq === "number" ? data.seq : 0,
      captureReady: data.capture_ready === true,
      captureError: typeof data.capture_error === "string" ? data.capture_error : undefined,
      inputMode: typeof data.input_mode === "string" ? data.input_mode : "unavailable",
      width: typeof data.width === "number" ? data.width : 0,
      height: typeof data.height === "number" ? data.height : 0,
    };
  }

  async readPointer(signal?: AbortSignal): Promise<X11Point> {
    const data = await this.#getJson("/pointer", Math.min(this.#requestTimeoutMs, 5_000), signal);
    if (
      typeof data.x !== "number" ||
      typeof data.y !== "number" ||
      !Number.isSafeInteger(data.x) ||
      !Number.isSafeInteger(data.y)
    ) {
      throw new E2BFastDaemonRequestError("fast daemon returned invalid pointer coordinates", true);
    }
    return { x: data.x, y: data.y };
  }

  async capturePng(captureOpts: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<Buffer> {
    if (this.#closed || this.#degraded)
      throw new E2BFastDaemonRequestError("fast daemon is unavailable", false);
    const fresh = captureOpts.fresh !== false ? "1" : "0";
    // Bound daemon capture well below the 60 s observation deadline so a stalled /frame leaves
    // ample budget for stock desktop.screenshot() fallback.
    const response = await this.#requester.request({
      method: "GET",
      path: `/frame?fresh=${fresh}&format=png`,
      timeoutMs: Math.min(this.#requestTimeoutMs, DEFAULT_CAPTURE_TIMEOUT_MS),
      maxBytes: MAX_PNG_RESPONSE_BYTES,
      ...(captureOpts.signal === undefined ? {} : { signal: captureOpts.signal }),
    });
    if (response.status < 200 || response.status >= 300) {
      throw new E2BFastDaemonRequestError(
        `fast daemon capture returned HTTP ${response.status}`,
        true,
        response.status,
      );
    }
    // Validate full PNG structure, CRCs and zlib rows so a truncated/corrupt frame falls back to scrot.
    const pngError = await screenshotEvidenceError("frame.png", response.body);
    if (pngError !== null) {
      throw new E2BFastDaemonRequestError(
        `fast daemon capture returned invalid PNG (${pngError})`,
        true,
        response.status,
      );
    }
    return response.body;
  }

  async move(x: number, y: number, opts: FastDaemonPointerMotionOpts = {}): Promise<void> {
    await this.#postJson(
      "/move",
      { x, y, ...motionPayload(opts, false) },
      this.#requestTimeoutMs,
      opts.signal,
      true,
    );
  }

  async glide(points: readonly X11Point[], stepMs: number, signal?: AbortSignal): Promise<void> {
    const budgetMs = this.#requestTimeoutMs + points.length * Math.max(0, stepMs);
    await this.#postJson(
      "/glide",
      { points: points.map((p) => ({ x: p.x, y: p.y })), step_ms: stepMs },
      budgetMs,
      signal,
      true,
    );
  }

  async click(opts: Parameters<E2BFastDaemon["click"]>[0]): Promise<void> {
    const count = opts.count ?? 1;
    await this.#postJson(
      "/click",
      {
        ...(opts.x === undefined ? {} : { x: opts.x }),
        ...(opts.y === undefined ? {} : { y: opts.y }),
        button: opts.button ?? 1,
        count,
        ...(opts.delayMs === undefined ? {} : { delay_ms: opts.delayMs }),
        ...motionPayload(opts, false),
      },
      this.#requestTimeoutMs,
      opts.signal,
      opts.glide === true || count > 1,
    );
  }

  async button(opts: Parameters<E2BFastDaemon["button"]>[0]): Promise<void> {
    await this.#postJson(
      "/button",
      {
        action: opts.action,
        button: opts.button ?? 1,
        ...(opts.x === undefined ? {} : { x: opts.x }),
        ...(opts.y === undefined ? {} : { y: opts.y }),
        ...motionPayload(opts, false),
      },
      this.#requestTimeoutMs,
      opts.signal,
      opts.glide === true,
    );
  }

  async scroll(opts: Parameters<E2BFastDaemon["scroll"]>[0]): Promise<void> {
    await this.#postJson(
      "/scroll",
      {
        ...(opts.x === undefined ? {} : { x: opts.x }),
        ...(opts.y === undefined ? {} : { y: opts.y }),
        button: opts.button,
        repeat: opts.repeat ?? 1,
        ...(opts.delayMs === undefined ? {} : { delay_ms: opts.delayMs }),
        ...motionPayload(opts, false),
      },
      this.#requestTimeoutMs,
      opts.signal,
      true,
    );
  }

  async drag(opts: Parameters<E2BFastDaemon["drag"]>[0]): Promise<void> {
    const stepMs = Math.max(4, opts.stepMs ?? 16);
    const segmentBudgetMs =
      opts.points.length > 8 ? opts.points.length * stepMs : opts.points.length * 400;
    const budgetMs = this.#requestTimeoutMs + segmentBudgetMs;
    await this.#postJson(
      "/drag",
      {
        points: opts.points.map((p) => ({ x: p.x, y: p.y })),
        button: opts.button ?? 1,
        approach_glide: opts.approachGlide === true,
        drag_glide: opts.dragGlide !== false,
        ...(opts.stepMs === undefined ? {} : { step_ms: opts.stepMs }),
        ...(opts.seed === undefined ? {} : { seed: opts.seed }),
      },
      budgetMs,
      opts.signal,
      true,
    );
  }

  async typeText(
    text: string,
    opts: { delayMs?: number; jitterMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    const delayMs = opts.delayMs ?? this.typeDelayMs;
    const jitterMs = opts.jitterMs ?? this.typeJitterMs;
    const chunks = chunkCodePoints(text, TYPE_CHUNK_CHARS);
    // Preflight keyboard state and live X11 keymap mappability for the entire text before typing
    // chunk 0 so Caps Lock/Ctrl still delegate with --clearmodifiers and later chunks never fail
    // partway through. A dry_run never types, so transport errors stay pre-dispatch.
    if (chunks.length > 1) {
      try {
        await this.#postJson("/type", { text, dry_run: true }, this.#requestTimeoutMs, opts.signal);
      } catch (error) {
        if (error instanceof E2BFastDaemonRequestError && error.dispatched) {
          throw new E2BFastDaemonRequestError(error.message, false, error.statusCode);
        }
        throw error;
      }
    }
    let anyDispatched = false;
    for (const chunk of chunks) {
      const budgetMs = this.#requestTimeoutMs + [...chunk].length * Math.max(0, delayMs + jitterMs);
      try {
        await this.#postJson(
          "/type",
          { text: chunk, delay_ms: delayMs, jitter_ms: jitterMs },
          budgetMs,
          opts.signal,
          true,
        );
        anyDispatched = true;
      } catch (error) {
        if (anyDispatched && error instanceof E2BFastDaemonUnsupportedError) {
          throw new E2BFastDaemonRequestError(error.message, true, 422);
        }
        if (anyDispatched && error instanceof E2BFastDaemonRequestError && !error.dispatched) {
          throw new E2BFastDaemonRequestError(error.message, true, error.statusCode);
        }
        throw error;
      }
    }
  }

  async key(opts: Parameters<E2BFastDaemon["key"]>[0]): Promise<void> {
    await this.#postJson(
      "/key",
      {
        chord: opts.chord,
        mode: opts.mode ?? "press",
        clear_modifiers: opts.clearModifiers === true,
      },
      this.#requestTimeoutMs,
      opts.signal,
    );
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#degraded = true;
    try {
      await this.#requester.request({
        method: "POST",
        path: "/shutdown",
        body: Buffer.from("{}", "utf8"),
        timeoutMs: SHUTDOWN_TIMEOUT_MS,
        maxBytes: MAX_JSON_RESPONSE_BYTES,
      });
    } catch {
      // Teardown stays best-effort; sandbox release reclaims any leftover process.
    } finally {
      this.#requester.destroy();
    }
    await this.#cleanupRemote?.().catch(() => undefined);
  }
}

async function waitForFastDaemonReady(
  client: E2BFastDaemon,
  startupTimeoutMs: number,
  expectedResolution?: readonly [number, number],
): Promise<{ ready: true } | { ready: false; aborted: boolean; reason: string }> {
  const deadline = Date.now() + startupTimeoutMs;
  let lastHealthError = "health check did not become ready";
  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    try {
      const health = await client.health(undefined, Math.min(5_000, remainingMs));
      if (health.ok && health.captureReady && health.inputMode !== "unavailable") {
        if (
          expectedResolution !== undefined &&
          (health.width !== expectedResolution[0] || health.height !== expectedResolution[1])
        ) {
          return {
            ready: false,
            aborted: false,
            reason: `capture geometry ${health.width}x${health.height} did not match verified ${expectedResolution[0]}x${expectedResolution[1]}`,
          };
        }
        return { ready: true };
      }
      if (health.captureError !== undefined && health.captureError.length > 0)
        return { ready: false, aborted: false, reason: `capture failed (${health.captureError})` };
      if (health.inputMode === "unavailable")
        return { ready: false, aborted: false, reason: "xtest input unavailable" };
      lastHealthError = `input=${health.inputMode}, capture_ready=${String(health.captureReady)}`;
    } catch (error) {
      if (isAbortError(error)) return { ready: false, aborted: true, reason: "aborted" };
      lastHealthError = toErrorMessage(error);
    }
    const sleepMs = Math.min(STARTUP_POLL_INTERVAL_MS, deadline - Date.now());
    if (sleepMs <= 0) break;
    await new Promise<void>((resolve) => setTimeout(resolve, sleepMs));
  }
  return { ready: false, aborted: false, reason: lastHealthError };
}

/** Build an HTTP/1.1 keep-alive client for an already-started fast daemon. */
export function createE2BFastDaemonClient(options: E2BFastDaemonClientOptions): E2BFastDaemon {
  return new FastDaemonClient(options);
}

/**
 * Upload and start the fast daemon inside an E2B desktop sandbox. Binds an ephemeral port (or
 * explicit `options.port`) and confirms ownership through the mode-0700 ready file before ever
 * sending the bearer token over the network. Returns undefined on failure (never throws) with one
 * scrubbed diagnostic note so stock xdotool and screenshot commands take over cleanly.
 */
export async function startE2BFastDaemon(
  desktop: E2BDesktopSandbox,
  options: E2BFastDaemonOptions = {},
): Promise<E2BFastDaemon | undefined> {
  if (options.baseUrl === undefined && typeof desktop.getHost !== "function") return undefined;
  const port = options.port ?? 0;
  const width = options.resolution?.[0] ?? 1440;
  const height = options.resolution?.[1] ?? 900;
  const captureFps = options.captureFps ?? DEFAULT_CAPTURE_FPS;
  if (
    !Number.isSafeInteger(port) ||
    port < 0 ||
    port > 65535 ||
    !Number.isSafeInteger(width) ||
    width < 1 ||
    !Number.isSafeInteger(height) ||
    height < 1 ||
    !Number.isSafeInteger(captureFps) ||
    captureFps < 1 ||
    captureFps > 60
  ) {
    options.onDiagnostic?.(
      "E2B fast desktop daemon skipped due to invalid port, resolution or capture frame rate; using stock desktop commands.",
    );
    return undefined;
  }

  const token = generateFastDaemonToken();
  options.registerSecrets?.([token]);
  const quick = {
    requestTimeoutMs: Math.min(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 15_000),
    timeoutMs: Math.min(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 15_000),
  };

  let remoteDir: string | undefined;
  let scriptPath: string | undefined;
  let pidPath: string | undefined;
  let daemonPid: number | undefined;
  let remoteCleaned = false;
  const cleanupRemote = async (): Promise<void> => {
    if (remoteCleaned || remoteDir === undefined) return;
    // Recover PID either from launch stdout or from the private pid file persisted inside the
    // sandbox before readiness, then verify /proc/<pid>/cmdline matches our script path.
    const pidSeed =
      daemonPid !== undefined && Number.isSafeInteger(daemonPid) && daemonPid > 1
        ? String(daemonPid)
        : "";
    const pidKill =
      scriptPath !== undefined && pidPath !== undefined
        ? `p=${shellQuote(pidSeed)}; [ -n "$p" ] || p=$(cat ${shellQuote(pidPath)} 2>/dev/null || true); ` +
          `if [ -n "$p" ] && [ -r "/proc/$p/cmdline" ] && tr '\\0' ' ' < "/proc/$p/cmdline" | grep -Fq ${shellQuote(scriptPath)}; then kill "$p" 2>/dev/null || true; fi; `
        : "";
    const result = await desktop.commands
      .run(`${pidKill}rm -rf -- ${shellQuote(remoteDir)}`, quick)
      .catch(() => undefined);
    if (result !== undefined && (result.exitCode ?? 0) === 0) remoteCleaned = true;
  };

  const failStartup = async (reason: string): Promise<undefined> => {
    await cleanupRemote();
    options.onDiagnostic?.(
      `E2B fast desktop daemon did not start (${scrubFastDaemonText(reason, token)}); falling back to stock xdotool and screenshot commands.`,
    );
    return undefined;
  };

  try {
    const made = await desktop.commands.run(
      'umask 077 && d=$(mktemp -d /tmp/humanish-fast-daemon-XXXXXXXX) && : > "$d/token" && chmod 600 "$d/token" && printf \'%s\' "$d"',
      quick,
    );
    const trimmed = (made.stdout ?? "").trim();
    // Stubbed unit-test sandboxes answer unknown commands with exit 0 and empty stdout.
    if ((made.exitCode ?? 0) === 0 && trimmed === "") return undefined;
    if ((made.exitCode ?? 0) !== 0 || !DAEMON_DIR_PATTERN.test(trimmed))
      return failStartup("private temp directory creation failed");
    remoteDir = trimmed;

    scriptPath = `${remoteDir}/daemon.py`;
    pidPath = `${remoteDir}/pid`;
    const tokenPath = `${remoteDir}/token`;
    const readyPath = `${remoteDir}/ready`;
    const logPath = `${remoteDir}/daemon.log`;
    await desktop.files.write(scriptPath, FAST_DAEMON_SCRIPT, {
      requestTimeoutMs: quick.requestTimeoutMs,
    });
    await desktop.files.write(tokenPath, token, { requestTimeoutMs: quick.requestTimeoutMs });

    // Launch, pin `X11_DISPLAY` to `DISPLAY` so an inherited env var cannot capture another screen,
    // persist PID in the private 0700 directory so even a lost launch reply cleans up the daemon,
    // and wait up to 4 s for readyPath before transmitting the bearer token over HTTPS.
    const launchCmd =
      `DISPLAY="\${DISPLAY:-:0}" X11_DISPLAY="\${DISPLAY:-:0}" SCREEN_WIDTH=${width} SCREEN_HEIGHT=${height} CAPTURE_FPS=${captureFps} ` +
      `DAEMON_PORT=${port} DAEMON_TOKEN_FILE=${shellQuote(tokenPath)} DAEMON_READY_FILE=${shellQuote(readyPath)} ` +
      `nohup python3 ${shellQuote(scriptPath)} </dev/null >${shellQuote(logPath)} 2>&1 & pid=$!; ` +
      `printf '%s\\n' "$pid" > ${shellQuote(pidPath)}; ` +
      `i=0; while [ "$i" -lt 40 ]; do ` +
      `if [ -s ${shellQuote(readyPath)} ]; then printf '%s %s' "$pid" "$(cat ${shellQuote(readyPath)})"; exit 0; fi; ` +
      `if ! kill -0 "$pid" 2>/dev/null; then printf '%s 0' "$pid"; exit 1; fi; ` +
      `sleep 0.1; i=$((i + 1)); done; kill "$pid" 2>/dev/null || true; printf '%s 0' "$pid"; exit 1`;

    let launched: { exitCode?: number; stdout?: string };
    try {
      launched = await desktop.commands.run(launchCmd, quick);
    } catch (error) {
      // Recover PID from E2B CommandExitError stdout when the SDK throws on non-zero exit.
      const errOut = extractCommandStdout(error);
      const pidMatch = errOut === undefined ? null : LAUNCH_OUTPUT_PATTERN.exec(errOut.trim());
      const recoveredPid = pidMatch === null ? Number.NaN : Number(pidMatch[1]);
      if (Number.isSafeInteger(recoveredPid) && recoveredPid > 1) daemonPid = recoveredPid;
      return failStartup(toErrorMessage(error));
    }
    const match = LAUNCH_OUTPUT_PATTERN.exec((launched.stdout ?? "").trim());
    if (match === null) {
      return failStartup(
        `daemon launch returned unexpected output (exit ${launched.exitCode ?? 1})`,
      );
    }
    const parsedPid = Number(match[1]);
    const boundPort = Number(match[2]);
    if (Number.isSafeInteger(parsedPid) && parsedPid > 1) daemonPid = parsedPid;
    if (
      (launched.exitCode ?? 0) !== 0 ||
      daemonPid === undefined ||
      !Number.isSafeInteger(boundPort) ||
      boundPort < 1 ||
      boundPort > 65535
    ) {
      return failStartup(`daemon failed to bind a port (exit ${launched.exitCode ?? 1})`);
    }

    const baseUrl = options.baseUrl ?? desktop.getHost!(boundPort);
    const client = createE2BFastDaemonClient({
      baseUrl,
      token,
      ...(options.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: options.requestTimeoutMs }),
      ...(options.typeDelayMs === undefined ? {} : { typeDelayMs: options.typeDelayMs }),
      ...(options.typeJitterMs === undefined ? {} : { typeJitterMs: options.typeJitterMs }),
      ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
      cleanupRemote,
    });

    const outcome = await waitForFastDaemonReady(
      client,
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      options.resolution,
    );
    if (outcome.ready) return client;
    await client.close();
    return outcome.aborted ? undefined : failStartup(outcome.reason);
  } catch (error) {
    return failStartup(toErrorMessage(error));
  }
}
