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

async function dispatchPointerStep(args: {
  readonly cdp: Pick<CDPSession, "send">;
  readonly x: number;
  readonly y: number;
  readonly modifiers: number;
  readonly buttons: number | undefined;
  readonly touchContact: boolean;
}): Promise<void> {
  const { cdp, x, y, modifiers, buttons, touchContact } = args;
  if (touchContact) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y }],
      modifiers,
    });
    return;
  }
  const buttonField = buttons && buttons > 0 ? { buttons } : {};
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    modifiers,
    ...buttonField,
  });
}

/**
 * Expand sparse drag paths into intermediate Fitts samples along any segment spanning 36 px or
 * more (and any two-point drag spanning 18 px or more) when pacing is enabled so drags move
 * smoothly rather than jumping across wide gaps.
 */
export function expandDragPath(
  pathPoints: readonly PointerPosition[],
  seed: string,
  paced: boolean,
): readonly PointerPosition[] {
  if (!paced || pathPoints.length < 2) return pathPoints;
  const minSegmentDistance = pathPoints.length === 2 ? 18 : 36;
  const expanded: PointerPosition[] = [pathPoints[0]!];
  for (let seg = 0; seg < pathPoints.length - 1; seg += 1) {
    const start = pathPoints[seg]!;
    const end = pathPoints[seg + 1]!;
    const dist = Math.hypot(end.x - start.x, end.y - start.y);
    if (dist < minSegmentDistance) {
      expanded.push(end);
      continue;
    }
    const curve = planPointerGlide(start, end, `${seed}-${seg}`);
    const steps = Math.max(3, Math.round(curve.durationMs / POINTER_GLIDE_STEP_MS));
    for (let step = 1; step <= steps; step += 1) {
      const pt = curve.position(step / steps);
      expanded.push({ x: pt.x, y: pt.y });
    }
  }
  return expanded;
}

/**
 * Move the pointer from `current` to `(tx, ty)`. In glide mode with pacing enabled, follows a
 * Fitts's-law curve scheduling each sample at its planned deadline before dispatch so endpoint
 * arrival matches the planned duration without compounding CDP round-trip latency. Preserves
 * held mouse buttons or continues an active touch contact with `touchMove` events.
 */
export async function movePointerTo(args: {
  readonly cdp: Pick<CDPSession, "send">;
  readonly current: PointerPosition;
  readonly target: PointerPosition;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly modifiers: number;
  readonly buttons?: number | undefined;
  readonly touchContact?: boolean | undefined;
  readonly glide: boolean;
  readonly seed: string;
  readonly signal?: AbortSignal | undefined;
  readonly onGlideMove: () => void;
}): Promise<PointerPosition> {
  const {
    cdp,
    current,
    target,
    viewport,
    modifiers,
    buttons,
    touchContact = false,
    glide,
    seed,
    signal,
    onGlideMove,
  } = args;
  const tx = Math.max(0, Math.min(viewport.width - 1, Math.round(target.x)));
  const ty = Math.max(0, Math.min(viewport.height - 1, Math.round(target.y)));
  const distance = Math.hypot(tx - current.x, ty - current.y);
  if (!glide || distance < 18) {
    signal?.throwIfAborted();
    await dispatchPointerStep({ cdp, x: tx, y: ty, modifiers, buttons, touchContact });
    return { x: tx, y: ty };
  }

  const curve = planPointerGlide(current, { x: tx, y: ty }, seed);
  const steps = Math.max(3, Math.round(curve.durationMs / POINTER_GLIDE_STEP_MS));
  const stepIntervalMs = curve.durationMs / steps;
  const startedAt = performance.now();
  let pos = current;
  for (let step = 1; step <= steps; step += 1) {
    signal?.throwIfAborted();
    const waitMs = Math.round(startedAt + step * stepIntervalMs - performance.now());
    if (waitMs > 0) await abortableSleep(waitMs, signal);
    signal?.throwIfAborted();
    const pt = curve.position(step / steps);
    const nx = Math.max(0, Math.min(viewport.width - 1, Math.round(pt.x)));
    const ny = Math.max(0, Math.min(viewport.height - 1, Math.round(pt.y)));
    pos = { x: nx, y: ny };
    onGlideMove();
    await dispatchPointerStep({ cdp, x: nx, y: ny, modifiers, buttons, touchContact });
  }
  return pos;
}

/** Dispatch a precomputed glide path against monotonic deadlines, preserving active contacts. */
export async function dispatchGlidePath(args: {
  readonly cdp: Pick<CDPSession, "send">;
  readonly pathPoints: readonly PointerPosition[];
  readonly stepMs: number;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly buttons?: number | undefined;
  readonly touchContact?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onGlideMove: (pos: PointerPosition) => void;
}): Promise<void> {
  const {
    cdp,
    pathPoints,
    stepMs,
    viewport,
    buttons,
    touchContact = false,
    signal,
    onGlideMove,
  } = args;
  const delay = Math.max(10, stepMs);
  const startedAt = performance.now();
  for (let index = 0; index < pathPoints.length; index += 1) {
    signal?.throwIfAborted();
    if (index > 0) {
      const waitMs = Math.round(startedAt + index * delay - performance.now());
      if (waitMs > 0) await abortableSleep(waitMs, signal);
      signal?.throwIfAborted();
    }
    const pt = pathPoints[index]!;
    const x = Math.max(0, Math.min(viewport.width - 1, Math.round(pt.x)));
    const y = Math.max(0, Math.min(viewport.height - 1, Math.round(pt.y)));
    onGlideMove({ x, y });
    await dispatchPointerStep({ cdp, x, y, modifiers: 0, buttons, touchContact });
  }
}

/**
 * Run `body` followed by `release`. Always runs `release`, preserves any primary error from
 * `body`, and propagates a `release` failure when `body` succeeded so stuck input never hides.
 */
export async function runWithRelease(
  body: () => Promise<void>,
  release: () => Promise<void>,
): Promise<void> {
  let primaryError: unknown;
  let hasPrimary = false;
  try {
    await body();
  } catch (error) {
    primaryError = error;
    hasPrimary = true;
  }
  try {
    await release();
  } catch (releaseError) {
    if (!hasPrimary) throw releaseError;
  }
  if (hasPrimary) throw primaryError;
}

function pacedKeyHoldMs(char: string, index: number): number {
  return 10 + ((char.charCodeAt(0) * 5 + index * 3) % 9);
}

async function dispatchPacedCharacter(
  cdp: Pick<CDPSession, "send">,
  ch: string,
  holdMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (ch === "\n" || ch === "\t") {
    const isEnter = ch === "\n";
    const key = isEnter ? "Enter" : "Tab";
    const vk = isEnter ? 13 : 9;
    await cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key,
      code: key,
      windowsVirtualKeyCode: vk,
    });
    await runWithRelease(
      async () => {
        if (isEnter) {
          await cdp.send("Input.dispatchKeyEvent", {
            type: "char",
            key,
            code: key,
            text: "\r",
            unmodifiedText: "\r",
            windowsVirtualKeyCode: vk,
          });
        }
        await abortableSleep(holdMs, signal);
      },
      async () => {
        await cdp.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key,
          code: key,
          windowsVirtualKeyCode: vk,
        });
      },
    );
    return;
  }

  if (ch.length === 1 && ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) <= 126) {
    const desc = describeAsciiKey(ch);
    const shifted = (desc.modifiers & 8) !== 0;
    const pressChar = async () => {
      await cdp.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: desc.key,
        ...(desc.code === undefined ? {} : { code: desc.code }),
        windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
        modifiers: desc.modifiers,
      });
      await runWithRelease(
        async () => {
          await cdp.send("Input.dispatchKeyEvent", {
            type: "char",
            key: desc.key,
            ...(desc.code === undefined ? {} : { code: desc.code }),
            text: ch,
            unmodifiedText: ch,
            windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
            modifiers: desc.modifiers,
          });
          await abortableSleep(holdMs, signal);
        },
        async () => {
          await cdp.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: desc.key,
            ...(desc.code === undefined ? {} : { code: desc.code }),
            windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
            modifiers: desc.modifiers,
          });
        },
      );
    };
    if (!shifted) {
      await pressChar();
      return;
    }
    await cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Shift",
      code: "ShiftLeft",
      windowsVirtualKeyCode: 16,
      modifiers: 8,
    });
    await runWithRelease(pressChar, async () => {
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Shift",
        code: "ShiftLeft",
        windowsVirtualKeyCode: 16,
        modifiers: 0,
      });
    });
    return;
  }

  await cdp.send("Input.insertText", { text: ch });
}

export interface TouchScrollSwipe {
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
}

const MIN_TOUCH_SCROLL_DELTA_PX = 18;
const MIN_ANCHOR_HEADROOM_PX = 96;
const SHIFT_TOUCH_SWIPE_ROOM_PX = 280;
const PREFERRED_TOUCH_SWIPE_LIMIT = 12;
const MAX_TOUCH_SWIPES = 64;

function chooseTouchSwipeStart(
  requested: number,
  delta: number,
  minEdge: number,
  maxEdge: number,
): number {
  const anchor = Math.max(minEdge, Math.min(maxEdge, Math.round(requested)));
  const absDelta = Math.abs(delta);
  if (absDelta === 0) return anchor;
  const usable = Math.max(0, maxEdge - minEdge);
  const roomAtAnchor = delta > 0 ? anchor - minEdge : maxEdge - anchor;
  if (absDelta <= roomAtAnchor) return anchor;
  const minHeadroom = Math.min(
    absDelta,
    usable,
    Math.max(MIN_ANCHOR_HEADROOM_PX, Math.ceil(absDelta / MAX_TOUCH_SWIPES)),
  );
  if (roomAtAnchor >= minHeadroom) return anchor;
  const targetRoom = Math.min(
    absDelta,
    usable,
    Math.max(SHIFT_TOUCH_SWIPE_ROOM_PX, Math.ceil(absDelta / PREFERRED_TOUCH_SWIPE_LIMIT)),
  );
  return delta > 0
    ? Math.min(maxEdge, minEdge + targetRoom)
    : Math.max(minEdge, maxEdge - targetRoom);
}

/**
 * Plan safe in-bounds touch swipes for a mobile scroll delta. Keeps the caller's `(x, y)` anchor
 * whenever the requested scroll fits or has clean multi-swipe headroom (so nested scrollers under
 * `(x, y)` receive the gesture), shifts inward only when near the destination edge, splits evenly
 * so cumulative distance matches `(dx, dy)`, and skips sub-18px deltas.
 */
export function planTouchScrollSwipes(args: {
  readonly x: number;
  readonly y: number;
  readonly dx: number;
  readonly dy: number;
  readonly width: number;
  readonly height: number;
}): TouchScrollSwipe[] {
  const { x, y, dx, dy, width, height } = args;
  if (Math.hypot(dx, dy) < MIN_TOUCH_SCROLL_DELTA_PX) return [];
  const marginX = Math.min(40, Math.floor(width / 6));
  const marginY = Math.min(48, Math.floor(height / 6));
  const minX = marginX;
  const maxX = Math.max(marginX, width - marginX);
  const minY = marginY;
  const maxY = Math.max(marginY, height - marginY);
  const startX = chooseTouchSwipeStart(x, dx, minX, maxX);
  const startY = chooseTouchSwipeStart(y, dy, minY, maxY);
  const availX = dx >= 0 ? startX - minX : maxX - startX;
  const availY = dy >= 0 ? startY - minY : maxY - startY;
  const swipesX = Math.abs(dx) > 0 && availX > 0 ? Math.ceil(Math.abs(dx) / availX) : 1;
  const swipesY = Math.abs(dy) > 0 && availY > 0 ? Math.ceil(Math.abs(dy) / availY) : 1;
  const swipes = Math.max(1, swipesX, swipesY);
  if (swipes > MAX_TOUCH_SWIPES) {
    throw new RangeError(
      `Touch scroll delta (${dx}, ${dy}) exceeds the ${MAX_TOUCH_SWIPES}-swipe limit for a ${width}x${height} viewport.`,
    );
  }

  const planned: TouchScrollSwipe[] = [];
  for (let i = 0; i < swipes; i += 1) {
    const stepDx = Math.round((dx * (i + 1)) / swipes) - Math.round((dx * i) / swipes);
    const stepDy = Math.round((dy * (i + 1)) / swipes) - Math.round((dy * i) / swipes);
    const endX = Math.max(minX, Math.min(maxX, Math.round(startX - stepDx)));
    const endY = Math.max(minY, Math.min(maxY, Math.round(startY - stepDy)));
    if (Math.hypot(endX - startX, endY - startY) < MIN_TOUCH_SCROLL_DELTA_PX) continue;
    planned.push({ startX, startY, endX, endY });
  }
  return planned;
}

/**
 * Type text into the active element. Normalizes `\r\n` and `\r` line endings to single newlines so
 * Windows text never triggers duplicate Enter submissions. Paced mode (default) dispatches real
 * character-by-character `rawKeyDown`, `char` and `keyUp` CDP key events with Shift wrapping for
 * uppercase/shifted characters, real Tab keystrokes, and down-to-up hold timing; instant mode uses
 * one `Input.insertText` call.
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
    const holdMs = pacedKeyHoldMs(ch, index);
    await dispatchPacedCharacter(cdp, ch, holdMs, signal);
    onKeystroke();
    if (index < chars.length - 1) {
      const gapMs = Math.max(8, pacedCharDelayMs(ch, index) - holdMs);
      await abortableSleep(gapMs, signal);
    }
  }
}
