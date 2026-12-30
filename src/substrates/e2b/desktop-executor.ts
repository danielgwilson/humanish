import { shellQuote } from "../shell.js";
import { perceptualSignature } from "../../evidence/frame-signature.js";
import { commandFailureInfo } from "../command-failure.js";
import { toErrorMessage } from "../../evidence/redaction.js";

import type {
  CuaAction,
  CuaActionResult,
  CuaExecutor,
  CuaObservation,
} from "../../actors/computer-use/loop.js";
import { ComputerUseExecutorError } from "../../actors/computer-use/executor-error.js";
import type { ExternalHandoff } from "../../actors/computer-use/external-handoff.js";
import {
  executeX11Action,
  glideX11Pointer,
  parseMouseLocation,
  type X11TextChannel,
  type X11Transport,
} from "../x11/desktop.js";
import {
  HOSTED_X11_DIALECT,
  planX11Action,
  planX11Glide,
  type X11Dialect,
  type X11Plan,
  type X11Point,
} from "../x11/translator.js";
import { xdotoolChord } from "../x11/keys.js";
import {
  E2BFastDaemonRequestError,
  E2BFastDaemonUnsupportedError,
  type E2BFastDaemon,
} from "./fast-daemon.js";

// The desktop side of the computer-use loop for a hosted sandbox: a CuaExecutor over any sandbox
// shaped like @e2b/desktop's (an E2B sandbox, or a Modal sandbox's handle in
// src/substrates/modal/sandbox.ts). Actions are translated once, for every X11 desktop, in
// src/substrates/x11/translator.ts; this module is the hosted transport that runs the xdotool
// commands through the sandbox's command channel, types through a private file, and captures with
// the sandbox's screenshot.
//
// Pointer commands run with the channel's default options, as @e2b/desktop's own input methods ran
// them; a synchronized move can wait about 15 s, which a shorter timeout would turn into a failure.
// Key commands run with a 15 s timeout and check xdotool's stderr, since xdotool skips a key name
// it cannot resolve with a warning and still exits 0.
//
// Public-safety: observe() returns the raw screenshot bytes in CuaObservation.screenshot. The
// loop decides what to persist (raw frames, or blurred ones when redactScreenshots is set), so
// this module never redacts and never logs screenshots or actions. The stateSignature is a
// coarse, non-reversible perceptual hash.

/**
 * The slice of the @e2b/desktop Sandbox the executor depends on, a structural subset of the SDK
 * class (checked against 2.5.0), so a Sandbox or a Modal sandbox handle satisfies it with no
 * adapter. screenshot and wait may return synchronously so a plain fake satisfies the port.
 */
export interface E2BDesktopLike {
  /** The sandbox's command channel: every xdotool command runs here. */
  commands: {
    run(
      command: string,
      options?: { requestTimeoutMs?: number; timeoutMs?: number },
    ): Promise<{
      exitCode?: number;
      stderr?: string;
      stdout?: string;
    }>;
  };
  /** The file channel, for handing typed text to xdotool without shell-quoting it. */
  files: {
    write(
      path: string,
      data: string | ArrayBuffer,
      options?: { requestTimeoutMs?: number; useOctetStream?: boolean },
    ): Promise<unknown>;
  };
  /** Capture the current desktop frame as PNG bytes (default/'bytes' overload). */
  screenshot(): Promise<Uint8Array | Buffer> | Uint8Array | Buffer;
  /** Wait for the given number of milliseconds: E2B sleeps in the sandbox, Modal on the host. */
  wait(ms: number): Promise<void> | void;
}

export interface E2BDesktopExecutorOptions {
  /**
   * Pixels of CuaAction scroll dy per wheel step. The executor sends abs(dy) / scrollAmountPerTick
   * steps, rounded and at least 1 for any nonzero scroll. Default 100.
   */
  scrollAmountPerTick?: number;
  /**
   * Optional runtime-only browser state probe. Used for deterministic stopWhen guards. The loop
   * never persists raw URL/title/text; it only uses them in memory to decide whether to stop.
   */
  observeBrowserState?: () => Promise<Pick<CuaObservation, "url" | "title" | "text" | "scrollY">>;
  /**
   * Optional read of the links the browser handed to another app since the last read
   * (desktop-handoff.ts). It runs beside the browser probe and the screenshot; a read that fails
   * leaves its links for the next one.
   */
  readExternalHandoffs?: () => Promise<readonly ExternalHandoff[]>;
  /**
   * Optional in-sandbox fast daemon handle. When present and healthy, input and capture run over
   * HTTP/1.1 keep-alive to the daemon and fall back automatically to stock xdotool and screenshot
   * commands if the daemon cannot handle an input or degrades mid-session.
   */
  fastDaemon?: E2BFastDaemon;
  /**
   * Pointer motion setting (`execution.pointer`). Approach glides run through `executor.glide()`
   * as one daemon `/glide` call; this setting controls whether in-sandbox drags pace smoothly
   * along their polyline (`glide`, default) or jump straight to waypoints (`jump`).
   */
  pointerMotion?: "glide" | "jump";
}

const TYPE_COMMAND_TIMEOUT_MS = 15_000;
const KEY_COMMAND_TIMEOUT_MS = 15_000;
/** The xdotool commands that press or release keys, which the key-command checks apply to. */
const KEY_COMMANDS: ReadonlySet<string> = new Set(["key", "keydown", "keyup"]);
/** An xdotool word that is safe unquoted in a shell command. */
const XDOTOOL_WORD = /^[\w.+-]+$/;

/** Coerce screenshot bytes (Uint8Array or Buffer) to a Node Buffer without copying when possible. */
function toBuffer(bytes: Uint8Array | Buffer): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
}

/** The stage of a `type` action that failed. */
export type CuaTypePhase = "text-tempfile" | "text-command";

/**
 * A `type` action that failed. Typed text can be a credential (a login step typing a subject-env
 * password), so the message names the phase and, for xdotool, its exit code only: no text, no
 * temp-file path, no substrate output. The loop records `.name` + `.message` into the actor trace.
 */
export class ComputerUseTypeError extends Error {
  readonly phase: CuaTypePhase;
  readonly exitCode?: number;

  constructor(phase: CuaTypePhase, exitCode?: number) {
    super(`type failed at ${phase}${exitCode === undefined ? "" : ` (exit ${exitCode})`}`);
    this.name = "ComputerUseTypeError";
    this.phase = phase;
    if (exitCode !== undefined) this.exitCode = exitCode;
  }
}

/**
 * A key command xdotool did not complete. The loop reads `exitCode` and `stderr` the way it reads
 * the SDK's CommandExitError, so it records the action as a failed desktop command and skips it.
 */
class ComputerUseKeyError extends Error {
  readonly exitCode: number;
  readonly stderr: string;

  constructor(exitCode: number, stderr: string) {
    super(`key command failed (exit ${exitCode})`);
    this.name = "ComputerUseKeyError";
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/** The pace @e2b/desktop's write typed at, kept so typing keeps it. */
const XDOTOOL_TYPE_DELAY_MS = 75;

const TYPE_DIRECTORY = /^\/tmp\/humanish-type-[A-Za-z0-9]+$/;

/**
 * Stage `text` in a 0600 file in a directory `mktemp -d` makes, for one xdotool command in the
 * UTF-8 locale that reads it by path (never through the shell).
 *
 * The stock desktop runs commands in the C locale, where xdotool types the characters before the
 * first non-ASCII one and then fails; the SDK write split text into 25-unit chunks and failed the
 * same way partway through. Either would leave a prefix typed, so there is one attempt and no
 * retry. close removes the directory and never fails.
 */
async function prepareTypedText(
  desktop: E2BDesktopLike,
  text: string,
  options: { clearModifiers?: boolean } = {},
): Promise<X11TextChannel> {
  const { commands, files } = desktop;
  const quick = { requestTimeoutMs: TYPE_COMMAND_TIMEOUT_MS, timeoutMs: TYPE_COMMAND_TIMEOUT_MS };
  let directory: string | undefined;
  try {
    const made = await commands.run(
      'umask 077 && d=$(mktemp -d /tmp/humanish-type-XXXXXXXX) && : > "$d/text" && printf \'%s\' "$d"',
      quick,
    );
    directory = made.stdout?.trim();
  } catch {
    throw new ComputerUseTypeError("text-tempfile");
  }
  if (directory === undefined || !TYPE_DIRECTORY.test(directory))
    throw new ComputerUseTypeError("text-tempfile");
  const remove = shellQuote(directory);
  const close = async (): Promise<void> => {
    await commands.run(`rm -rf -- ${remove}`, quick).catch(() => undefined);
  };
  const file = `${directory}/text`;
  try {
    await files.write(file, text, { requestTimeoutMs: TYPE_COMMAND_TIMEOUT_MS });
  } catch {
    await close();
    throw new ComputerUseTypeError("text-tempfile");
  }
  const modifierFlag = options.clearModifiers === true ? "--clearmodifiers " : "";
  return {
    async paste() {
      // xdotool waits the delay after every character, so a long text needs a longer budget.
      const timeoutMs = TYPE_COMMAND_TIMEOUT_MS + [...text].length * XDOTOOL_TYPE_DELAY_MS;
      let result: { exitCode?: number } | undefined;
      try {
        result = await commands.run(
          `DISPLAY="\${DISPLAY:-:0}" LC_ALL=C.UTF-8 xdotool type ${modifierFlag}--delay ${XDOTOOL_TYPE_DELAY_MS} --file ${shellQuote(file)}`,
          { requestTimeoutMs: timeoutMs, timeoutMs },
        );
      } catch (error) {
        // The SDK throws on a non-zero exit; only its exit code is kept.
        throw new ComputerUseTypeError("text-command", commandFailureInfo(error).exitCode);
      }
      // A structural fake may return a non-zero exit instead of throwing, as the SDK does.
      if (result?.exitCode !== undefined && result.exitCode !== 0)
        throw new ComputerUseTypeError("text-command", result.exitCode);
    },
    close,
  };
}

/** The X11 transport over a hosted sandbox's command, file and screenshot channels. */
function sandboxTransport(desktop: E2BDesktopLike): X11Transport {
  return {
    async input(args) {
      if (!args.every((word) => XDOTOOL_WORD.test(word)))
        throw new ComputerUseExecutorError("action_rejected", "not_dispatched");
      const command = `xdotool ${args.join(" ")}`;
      if (!KEY_COMMANDS.has(args[0] ?? "")) {
        await desktop.commands.run(command);
        return;
      }
      const result = await desktop.commands.run(command, {
        requestTimeoutMs: KEY_COMMAND_TIMEOUT_MS,
        timeoutMs: KEY_COMMAND_TIMEOUT_MS,
      });
      const exitCode = result.exitCode ?? 0;
      const stderr = result.stderr ?? "";
      if (exitCode !== 0 || stderr.includes("No such key name"))
        throw new ComputerUseKeyError(exitCode, stderr);
    },
    prepareText: (text) => prepareTypedText(desktop, text),
    async wait(ms) {
      await desktop.wait(ms);
    },
    async capture() {
      return toBuffer(await desktop.screenshot());
    },
    async readPointer() {
      const result = await desktop.commands.run("xdotool getmouselocation");
      return parseMouseLocation(result.stdout ?? "");
    },
  };
}

const BUTTON_NUMBERS = { left: 1, middle: 2, right: 3 } as const;
// Only pure read actions are safe to replay after an ambiguous failure; pointer motion (`move` /
// `glide`) can still be running inside the daemon and race with a subsequent mouse_down.
const READ_ONLY_ACTIONS: ReadonlySet<CuaAction["kind"]> = new Set([
  "read_pointer",
  "screenshot",
  "zoom",
]);

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function assertSafePlanWords(plan: X11Plan): void {
  for (const step of plan.steps) {
    if (step.kind === "xdotool" && !step.args.every((word) => XDOTOOL_WORD.test(word))) {
      throw new ComputerUseExecutorError("action_rejected", "not_dispatched");
    }
  }
}

function assertFinitePoint(x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new ComputerUseExecutorError("action_rejected", "not_dispatched");
  }
}

function assertFiniteActionCoords(action: CuaAction): void {
  switch (action.kind) {
    case "move":
    case "click":
    case "double_click":
    case "triple_click":
      assertFinitePoint(action.x, action.y);
      break;
    case "scroll":
      assertFinitePoint(action.x, action.y);
      if (!Number.isFinite(action.dx) || !Number.isFinite(action.dy)) {
        throw new ComputerUseExecutorError("action_rejected", "not_dispatched");
      }
      break;
    case "mouse_down":
    case "mouse_up":
      if (action.x !== undefined || action.y !== undefined) {
        if (action.x === undefined || action.y === undefined)
          throw new ComputerUseExecutorError("action_rejected", "not_dispatched");
        assertFinitePoint(action.x, action.y);
      }
      break;
    case "drag":
      for (const point of action.path) assertFinitePoint(point.x, point.y);
      break;
    default:
      break;
  }
}

function captureWithFallback(
  fastDaemon: E2BFastDaemon | undefined,
  transport: X11Transport,
  signal: AbortSignal,
): Promise<Buffer> {
  if (fastDaemon === undefined || fastDaemon.degraded) return transport.capture(signal);
  return fastDaemon.capturePng({ fresh: true, signal }).catch((error: unknown) => {
    if (isAbortError(error) || signal.aborted) throw error;
    fastDaemon.markDegraded(toErrorMessage(error));
    return transport.capture(signal);
  });
}

async function runDirectFastAction(args: {
  action: CuaAction;
  fastDaemon: E2BFastDaemon;
  scrollAmountPerTick: number;
  pointerMotion: "glide" | "jump";
  signal: AbortSignal;
}): Promise<{ handled: true; result: CuaActionResult | undefined } | { handled: false }> {
  const { action, fastDaemon, scrollAmountPerTick, pointerMotion, signal } = args;
  // Approach glides are planned and recorded by the actor loop via executor.glide() (so trace
  // pointerApproach matches actual motion on every turn); direct action endpoints move straight
  // to the destination, while drag paces smoothly along its requested polyline under glide mode.
  switch (action.kind) {
    case "move":
      await fastDaemon.move(action.x, action.y, { glide: false, signal });
      return { handled: true, result: undefined };
    case "click":
      await fastDaemon.click({
        x: action.x,
        y: action.y,
        button: BUTTON_NUMBERS[action.button ?? "left"],
        count: 1,
        glide: false,
        signal,
      });
      return { handled: true, result: undefined };
    case "double_click":
      await fastDaemon.click({
        x: action.x,
        y: action.y,
        button: 1,
        count: 2,
        delayMs: 100,
        glide: false,
        signal,
      });
      return { handled: true, result: undefined };
    case "triple_click":
      await fastDaemon.click({
        x: action.x,
        y: action.y,
        button: 1,
        count: 3,
        delayMs: 100,
        glide: false,
        signal,
      });
      return { handled: true, result: undefined };
    case "mouse_down":
    case "mouse_up":
      await fastDaemon.button({
        action: action.kind === "mouse_down" ? "down" : "up",
        button: BUTTON_NUMBERS[action.button ?? "left"],
        ...(action.x === undefined ? {} : { x: action.x }),
        ...(action.y === undefined ? {} : { y: action.y }),
        glide: false,
        signal,
      });
      return { handled: true, result: undefined };
    case "scroll": {
      if (action.dy === 0) return { handled: true, result: undefined };
      const steps = Math.max(1, Math.round(Math.abs(action.dy) / scrollAmountPerTick));
      await fastDaemon.scroll({
        x: action.x,
        y: action.y,
        button: action.dy > 0 ? 5 : 4,
        repeat: steps,
        glide: false,
        signal,
      });
      return { handled: true, result: undefined };
    }
    case "drag": {
      if (action.path.length < 2) return { handled: true, result: undefined };
      await fastDaemon.drag({
        points: action.path,
        approachGlide: false,
        dragGlide: pointerMotion === "glide",
        signal,
      });
      return { handled: true, result: undefined };
    }
    case "type":
      await fastDaemon.typeText(action.text, { signal });
      return { handled: true, result: undefined };
    case "keypress":
      await fastDaemon.key({
        chord: xdotoolChord(action.keys),
        mode: "press",
        clearModifiers: true,
        signal,
      });
      return { handled: true, result: undefined };
    case "read_pointer": {
      const point = await fastDaemon.readPointer(signal);
      if (
        !Number.isSafeInteger(point.x) ||
        !Number.isSafeInteger(point.y) ||
        point.x < 0 ||
        point.y < 0
      )
        throw new ComputerUseExecutorError("invalid_response", "not_dispatched");
      return { handled: true, result: { kind: "pointer", x: point.x, y: point.y } };
    }
    case "screenshot": {
      const screenshot = await fastDaemon.capturePng({ fresh: true, signal });
      return { handled: true, result: { kind: "frame", screenshot } };
    }
    case "zoom":
    case "wait":
    case "hold_keys":
    case "speak":
      return { handled: false };
  }
}

/**
 * Create a CuaExecutor backed by a hosted desktop sandbox (or any structural E2BDesktopLike,
 * e.g. a CI fake). observe() captures a frame and computes its perceptual signature; execute()
 * runs one CuaAction through the shared X11 translator (or the optional in-sandbox fast daemon
 * with automatic fallback). No screenshot or action is ever logged.
 */
export function createE2BDesktopExecutor(
  desktop: E2BDesktopLike,
  options: E2BDesktopExecutorOptions = {},
): CuaExecutor {
  const transport = sandboxTransport(desktop);
  const { fastDaemon } = options;
  const pointerMotion = options.pointerMotion ?? "glide";
  const scrollAmountPerTick = options.scrollAmountPerTick ?? 100;
  const dialect: X11Dialect =
    options.scrollAmountPerTick === undefined
      ? HOSTED_X11_DIALECT
      : {
          ...HOSTED_X11_DIALECT,
          scroll: { kind: "vertical-repeat", pixelsPerStep: options.scrollAmountPerTick },
        };
  const captureTransport: X11Transport =
    fastDaemon === undefined
      ? transport
      : {
          ...transport,
          capture: (signal) => captureWithFallback(fastDaemon, transport, signal),
        };

  return {
    async observe(): Promise<CuaObservation> {
      // Probe browser state before the screenshot so a deterministic stopWhen match
      // and its persisted frame describe the same settled surface as closely as the
      // desktop substrate allows.
      const handoffs = options.readExternalHandoffs?.().catch(() => []);
      const browserState = await options.observeBrowserState?.().catch(() => undefined);
      const screenshot = await captureWithFallback(fastDaemon, transport, NEVER_ABORTED);
      const externalHandoffs = (await handoffs) ?? [];
      return {
        ...(externalHandoffs.length === 0 ? {} : { externalHandoffs }),
        screenshot,
        stateSignature: perceptualSignature(screenshot),
        ...(browserState?.url === undefined ? {} : { url: browserState.url }),
        ...(browserState?.title === undefined ? {} : { title: browserState.title }),
        ...(browserState?.text === undefined ? {} : { text: browserState.text }),
        ...(browserState?.scrollY === undefined ? {} : { scrollY: browserState.scrollY }),
      };
    },
    async execute(action, signal): Promise<CuaActionResult | undefined> {
      const effectiveSignal = signal ?? NEVER_ABORTED;
      effectiveSignal.throwIfAborted();
      assertFiniteActionCoords(action);
      if (fastDaemon === undefined || fastDaemon.degraded) {
        return executeX11Action(action, { transport, dialect }, effectiveSignal);
      }
      const plan = planX11Action(action, dialect);
      assertSafePlanWords(plan);
      if (plan.steps.length === 0) return undefined;
      if (plan.held !== undefined) {
        return executeX11Action(action, { transport: captureTransport, dialect }, effectiveSignal);
      }
      const isReadOnly = READ_ONLY_ACTIONS.has(action.kind);
      let direct: { handled: true; result: CuaActionResult | undefined } | { handled: false };
      try {
        direct = await runDirectFastAction({
          action,
          fastDaemon,
          scrollAmountPerTick,
          pointerMotion,
          signal: effectiveSignal,
        });
      } catch (error) {
        if (isAbortError(error) || effectiveSignal.aborted) throw error;
        if (error instanceof ComputerUseExecutorError) throw error;
        if (error instanceof E2BFastDaemonUnsupportedError) {
          // Daemon declined before sending any event (for example non-ASCII text, active Caps
          // Lock or a parameter outside daemon bounds); keep the daemon active and delegate only
          // this action to stock xdotool (clearing modifiers when keyboard state caused rejection).
          const delegatedTransport: X11Transport =
            action.kind === "type" && error.reason === "non_default_keyboard_state"
              ? {
                  ...transport,
                  prepareText: (text) => prepareTypedText(desktop, text, { clearModifiers: true }),
                }
              : transport;
          return executeX11Action(
            action,
            { transport: delegatedTransport, dialect },
            effectiveSignal,
          );
        }
        const preDispatch = error instanceof E2BFastDaemonRequestError && !error.dispatched;
        if (isReadOnly || preDispatch) {
          fastDaemon.markDegraded(
            action.kind === "type" ? "type request failed" : toErrorMessage(error),
          );
          return executeX11Action(action, { transport, dialect }, effectiveSignal);
        }
        void fastDaemon.cancel();
        fastDaemon.markDegraded(
          action.kind === "type" ? "type request failed" : toErrorMessage(error),
        );
        // Post-dispatch failure on any mutating or motion action: never replay it and never report
        // it as skipped so the loop stops dependent actions and in-flight motion cannot race them.
        throw new ComputerUseExecutorError("execution_failed", "outcome_uncertain");
      }
      if (direct.handled) return direct.result;
      // Actions not handled directly by the daemon (wait, speak, zoom) run outside the daemon
      // catch block so stock-path errors are never blamed on or retried by the daemon.
      return executeX11Action(action, { transport: captureTransport, dialect }, effectiveSignal);
    },
    async glide(path: readonly X11Point[], stepMs: number, signal?: AbortSignal): Promise<void> {
      const effectiveSignal = signal ?? NEVER_ABORTED;
      effectiveSignal.throwIfAborted();
      if (fastDaemon === undefined || fastDaemon.degraded) {
        await glideX11Pointer(path, stepMs, { transport, dialect }, effectiveSignal);
        return;
      }
      // Validate path and stepMs through the shared translator, and clamp coordinates identically
      // so curves bowing slightly past the top/left screen edge never fail daemon bounds checks.
      planX11Glide(path, stepMs, dialect);
      const clampedPath = path.map((point) => ({
        x: Math.max(0, Math.round(point.x)),
        y: Math.max(0, Math.round(point.y)),
      }));
      try {
        await fastDaemon.glide(clampedPath, stepMs, effectiveSignal);
      } catch (error) {
        if (isAbortError(error) || effectiveSignal.aborted) throw error;
        if (error instanceof E2BFastDaemonUnsupportedError) {
          await glideX11Pointer(path, stepMs, { transport, dialect }, effectiveSignal);
          return;
        }
        const preDispatch = error instanceof E2BFastDaemonRequestError && !error.dispatched;
        if (preDispatch) {
          fastDaemon.markDegraded(toErrorMessage(error));
          await glideX11Pointer(path, stepMs, { transport, dialect }, effectiveSignal);
          return;
        }
        // Post-dispatch glide failure: cancel best-effort and report outcome_uncertain so the
        // actor loop never dispatches a subsequent click or drag while the daemon is still moving.
        void fastDaemon.cancel();
        fastDaemon.markDegraded(toErrorMessage(error));
        throw new ComputerUseExecutorError("execution_failed", "outcome_uncertain");
      }
    },
  };
}

/** The signal for a call that was given none. */
const NEVER_ABORTED = new AbortController().signal;
