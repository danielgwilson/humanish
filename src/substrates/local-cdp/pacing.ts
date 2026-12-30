// Paced human input primitives for local CDP sessions: abortable timers, deterministic
// per-character keystroke cadence, character-by-character CDP Input.dispatchKeyEvent typing,
// and monotonic Fitts's-law pointer glides over CDP Input.dispatchMouseEvent.

import type { CDPSession } from "playwright-core";
import {
  POINTER_GLIDE_STEP_MS,
  planPointerGlide,
} from "../../actors/computer-use/pointer-motion.js";

export interface PointerPosition {
  x: number;
  y: number;
}

/** Sleep for `ms`, settling early with the signal's abort reason and clearing the timer. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError"),
    );
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Deterministic per-character typing cadence in ms so typing feels human without randomness. */
export function pacedCharDelayMs(char: string, index: number): number {
  const base = char === " " ? 46 : char === "\n" ? 54 : 36;
  const jitter = ((char.charCodeAt(0) * 13 + index * 7) % 19) - 6;
  return Math.max(24, Math.min(68, base + jitter));
}

/** Normalize model-supplied key names to Playwright / W3C KeyboardEvent key names. */
export function normalizePlaywrightKey(raw: string): string {
  const key = raw.trim();
  const map: Record<string, string> = {
    ctrl: "Control",
    control: "Control",
    control_l: "Control",
    control_r: "Control",
    cmd: "Meta",
    command: "Meta",
    meta: "Meta",
    super: "Meta",
    alt: "Alt",
    option: "Alt",
    shift: "Shift",
    enter: "Enter",
    return: "Enter",
    esc: "Escape",
    escape: "Escape",
    tab: "Tab",
    backspace: "Backspace",
    del: "Delete",
    delete: "Delete",
    space: "Space",
    " ": "Space",
    up: "ArrowUp",
    arrowup: "ArrowUp",
    down: "ArrowDown",
    arrowdown: "ArrowDown",
    left: "ArrowLeft",
    arrowleft: "ArrowLeft",
    right: "ArrowRight",
    arrowright: "ArrowRight",
    page_up: "PageUp",
    pageup: "PageUp",
    page_down: "PageDown",
    pagedown: "PageDown",
    home: "Home",
    end: "End",
  };
  return map[key.toLowerCase()] ?? key;
}

/** Convert held key names into Chrome DevTools Protocol modifier bit flags. */
export function cdpModifiers(heldKeys: readonly string[] | undefined): number {
  if (!heldKeys || heldKeys.length === 0) return 0;
  let mask = 0;
  for (const raw of heldKeys) {
    const key = normalizePlaywrightKey(raw);
    if (key === "Alt") mask |= 1;
    else if (key === "Control") mask |= 2;
    else if (key === "Meta") mask |= 4;
    else if (key === "Shift") mask |= 8;
  }
  return mask;
}

/** Map a mouse button name to its W3C/CDP `buttons` bitmask flag. */
export function mouseButtonMask(button: "left" | "right" | "middle" | undefined): number {
  if (button === "right") return 2;
  if (button === "middle") return 4;
  return 1;
}

interface AsciiKeyDescriptor {
  readonly key: string;
  readonly code?: string;
  readonly windowsVirtualKeyCode: number;
  readonly modifiers: number;
}

const SHIFTED_SYMBOLS: Readonly<Record<string, { code: string; vk: number }>> = {
  "!": { code: "Digit1", vk: 49 },
  "@": { code: "Digit2", vk: 50 },
  "#": { code: "Digit3", vk: 51 },
  $: { code: "Digit4", vk: 52 },
  "%": { code: "Digit5", vk: 53 },
  "^": { code: "Digit6", vk: 54 },
  "&": { code: "Digit7", vk: 55 },
  "*": { code: "Digit8", vk: 56 },
  "(": { code: "Digit9", vk: 57 },
  ")": { code: "Digit0", vk: 48 },
  _: { code: "Minus", vk: 189 },
  "+": { code: "Equal", vk: 187 },
  "{": { code: "BracketLeft", vk: 219 },
  "}": { code: "BracketRight", vk: 221 },
  "|": { code: "Backslash", vk: 220 },
  ":": { code: "Semicolon", vk: 186 },
  '"': { code: "Quote", vk: 222 },
  "<": { code: "Comma", vk: 188 },
  ">": { code: "Period", vk: 190 },
  "?": { code: "Slash", vk: 191 },
  "~": { code: "Backquote", vk: 192 },
};

const UNSHIFTED_SYMBOLS: Readonly<Record<string, { code: string; vk: number }>> = {
  " ": { code: "Space", vk: 32 },
  "-": { code: "Minus", vk: 189 },
  "=": { code: "Equal", vk: 187 },
  "[": { code: "BracketLeft", vk: 219 },
  "]": { code: "BracketRight", vk: 221 },
  "\\": { code: "Backslash", vk: 220 },
  ";": { code: "Semicolon", vk: 186 },
  "'": { code: "Quote", vk: 222 },
  ",": { code: "Comma", vk: 188 },
  ".": { code: "Period", vk: 190 },
  "/": { code: "Slash", vk: 191 },
  "`": { code: "Backquote", vk: 192 },
};

function describeAsciiKey(ch: string): AsciiKeyDescriptor {
  const codePoint = ch.charCodeAt(0);
  if (codePoint >= 97 && codePoint <= 122) {
    const upper = ch.toUpperCase();
    return {
      key: ch,
      code: `Key${upper}`,
      windowsVirtualKeyCode: upper.charCodeAt(0),
      modifiers: 0,
    };
  }
  if (codePoint >= 65 && codePoint <= 90) {
    return { key: ch, code: `Key${ch}`, windowsVirtualKeyCode: codePoint, modifiers: 8 };
  }
  if (codePoint >= 48 && codePoint <= 57) {
    return { key: ch, code: `Digit${ch}`, windowsVirtualKeyCode: codePoint, modifiers: 0 };
  }
  const shifted = SHIFTED_SYMBOLS[ch];
  if (shifted) {
    return { key: ch, code: shifted.code, windowsVirtualKeyCode: shifted.vk, modifiers: 8 };
  }
  const unshifted = UNSHIFTED_SYMBOLS[ch];
  if (unshifted) {
    return { key: ch, code: unshifted.code, windowsVirtualKeyCode: unshifted.vk, modifiers: 0 };
  }
  return { key: ch, windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0), modifiers: 0 };
}

/**
 * Move the pointer from `current` to `(tx, ty)`. In glide mode with pacing enabled, follows a
 * Fitts's-law curve scheduled against monotonic deadlines so CDP dispatch latency does not
 * compound on top of planned duration. Preserves any held `buttons` mask across moves.
 */
export async function movePointerTo(args: {
  readonly cdp: Pick<CDPSession, "send">;
  readonly current: PointerPosition;
  readonly target: PointerPosition;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly modifiers: number;
  readonly buttons?: number | undefined;
  readonly glide: boolean;
  readonly seed: string;
  readonly signal?: AbortSignal | undefined;
  readonly onGlideMove: () => void;
}): Promise<PointerPosition> {
  const { cdp, current, target, viewport, modifiers, buttons, glide, seed, signal, onGlideMove } =
    args;
  const tx = Math.max(0, Math.min(viewport.width - 1, Math.round(target.x)));
  const ty = Math.max(0, Math.min(viewport.height - 1, Math.round(target.y)));
  const distance = Math.hypot(tx - current.x, ty - current.y);
  const buttonField = buttons && buttons > 0 ? { buttons } : {};
  if (!glide || distance < 18) {
    signal?.throwIfAborted();
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: tx,
      y: ty,
      modifiers,
      ...buttonField,
    });
    return { x: tx, y: ty };
  }

  const curve = planPointerGlide(current, { x: tx, y: ty }, seed);
  const steps = Math.max(3, Math.round(curve.durationMs / POINTER_GLIDE_STEP_MS));
  const stepIntervalMs = curve.durationMs / steps;
  const startedAt = performance.now();
  let pos = current;
  for (let step = 1; step <= steps; step += 1) {
    signal?.throwIfAborted();
    const pt = curve.position(step / steps);
    const nx = Math.max(0, Math.min(viewport.width - 1, Math.round(pt.x)));
    const ny = Math.max(0, Math.min(viewport.height - 1, Math.round(pt.y)));
    pos = { x: nx, y: ny };
    onGlideMove();
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: nx,
      y: ny,
      modifiers,
      ...buttonField,
    });
    if (step < steps) {
      const remaining = Math.round(startedAt + step * stepIntervalMs - performance.now());
      if (remaining > 0) await abortableSleep(remaining, signal);
    }
  }
  return pos;
}

/** Dispatch a precomputed glide path against monotonic deadlines, preserving pressed buttons. */
export async function dispatchGlidePath(args: {
  readonly cdp: Pick<CDPSession, "send">;
  readonly pathPoints: readonly PointerPosition[];
  readonly stepMs: number;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly buttons?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onGlideMove: (pos: PointerPosition) => void;
}): Promise<void> {
  const { cdp, pathPoints, stepMs, viewport, buttons, signal, onGlideMove } = args;
  const delay = Math.max(10, stepMs);
  const buttonField = buttons && buttons > 0 ? { buttons } : {};
  const startedAt = performance.now();
  for (let index = 0; index < pathPoints.length; index += 1) {
    signal?.throwIfAborted();
    const pt = pathPoints[index]!;
    const x = Math.max(0, Math.min(viewport.width - 1, Math.round(pt.x)));
    const y = Math.max(0, Math.min(viewport.height - 1, Math.round(pt.y)));
    onGlideMove({ x, y });
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      ...buttonField,
    });
    if (index < pathPoints.length - 1) {
      const remaining = Math.round(startedAt + (index + 1) * delay - performance.now());
      if (remaining > 0) await abortableSleep(remaining, signal);
    }
  }
}

/**
 * Type text into the active element. Normalizes `\r\n` and `\r` line endings to single newlines so
 * Windows text never triggers duplicate Enter submissions. Paced mode (default) dispatches real
 * character-by-character `rawKeyDown`, `char` and `keyUp` CDP key events; instant mode uses one
 * `Input.insertText` call.
 */
export async function dispatchPacedText(args: {
  readonly cdp: Pick<CDPSession, "send">;
  readonly text: string;
  readonly paced: boolean;
  readonly signal?: AbortSignal | undefined;
  readonly onKeystroke: () => void;
}): Promise<void> {
  const { cdp, text, paced, signal, onKeystroke } = args;
  signal?.throwIfAborted();
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!paced) {
    await cdp.send("Input.insertText", { text: normalized });
    return;
  }
  const chars = Array.from(normalized);
  for (let index = 0; index < chars.length; index += 1) {
    signal?.throwIfAborted();
    const ch = chars[index]!;
    if (ch === "\n") {
      await cdp.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      });
      await cdp.send("Input.dispatchKeyEvent", {
        type: "char",
        key: "Enter",
        code: "Enter",
        text: "\r",
        unmodifiedText: "\r",
        windowsVirtualKeyCode: 13,
      });
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      });
    } else if (ch.length === 1 && ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) <= 126) {
      const desc = describeAsciiKey(ch);
      await cdp.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: desc.key,
        ...(desc.code === undefined ? {} : { code: desc.code }),
        windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
        modifiers: desc.modifiers,
      });
      await cdp.send("Input.dispatchKeyEvent", {
        type: "char",
        key: desc.key,
        ...(desc.code === undefined ? {} : { code: desc.code }),
        text: ch,
        unmodifiedText: ch,
        windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
        modifiers: desc.modifiers,
      });
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: desc.key,
        ...(desc.code === undefined ? {} : { code: desc.code }),
        windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
        modifiers: desc.modifiers,
      });
    } else {
      await cdp.send("Input.insertText", { text: ch });
    }
    onKeystroke();
    if (index < chars.length - 1) {
      await abortableSleep(pacedCharDelayMs(ch, index), signal);
    }
  }
}
