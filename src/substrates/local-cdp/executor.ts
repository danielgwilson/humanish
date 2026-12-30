// Local CDP desktop executor implementing Humanish's CuaExecutor port over bundled
// playwright-core and host Chrome/Chromium. Defaults to paced human-like input (Fitts's-law
// pointer glide and character-by-character Input.dispatchKeyEvent typing) so analytics,
// hover states and debounced controls behave realistically; instant mode requires explicit opt-in.

import { PNG } from "pngjs";
import type { CDPSession, Page } from "playwright-core";
import type {
  CuaAction,
  CuaActionResult,
  CuaExecutor,
  CuaObservation,
} from "../../actors/computer-use/loop.js";
import { POINTER_GLIDE_STEP_MS } from "../../actors/computer-use/pointer-motion.js";
import { perceptualSignature } from "../../evidence/frame-signature.js";
import type { MobileEmulationRequest } from "../../study/mobile-emulation.js";
import type { StudyDesktopBrowser } from "../../study/types.js";
import type { LocalBrowserBinary } from "./browser.js";
import { launchLocalCdpBrowser, LocalCdpStartupError, type LocalCdpCloseResult } from "./launch.js";
import {
  captureViewportPng,
  readLiveGeometry,
  readNativeDomState,
  type LocalCdpGeometryRead,
  type ViewportCoordinateMap,
} from "./observe.js";
import {
  abortableSleep,
  cdpModifiers,
  dispatchGlidePath,
  dispatchPacedText,
  expandDragPath,
  mouseButtonMask,
  movePointerTo,
  normalizePlaywrightKey,
  runWithRelease,
  type PointerPosition,
} from "./pacing.js";
import type { HostAddressResolver } from "./trust.js";

export type { LocalCdpGeometryRead } from "./observe.js";

export interface LocalCdpExecutorOptions {
  /** Viewport and screen width in CSS pixels. Default 1440. */
  readonly width?: number;
  /** Viewport and screen height in CSS pixels. Default 900. */
  readonly height?: number;
  /** Run headless Chromium. Default true. */
  readonly headless?: boolean;
  /** Paced human input (Fitts's-law glide and char-by-char typing). Default true. */
  readonly paced?: boolean;
  /** How the pointer reaches each target (`glide` default; `jump` moves in one step). */
  readonly pointer?: "glide" | "jump";
  /** Requested browser family from `execution.desktop.browser` (`default`, `chrome`, `chromium`). */
  readonly browser?: StudyDesktopBrowser;
  /** Explicit Chrome/Chromium binary path. */
  readonly executablePath?: string;
  /** Environment for browser discovery (`HUMANISH_BROWSER_COMMAND`, `PATH`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Permit non-loopback targets (from policies.allowPublicTargets). Default false. */
  readonly allowPublicTargets?: boolean;
  /** Extra http(s) origins permitted beside the target origin (for example a captured inbox). */
  readonly allowedOrigins?: readonly string[];
  /** Opt-in mobile emulation overrides (viewport, DPR, touch, userAgent). */
  readonly mobileEmulation?: MobileEmulationRequest;
  /** tz database time zone id for the browser context (default UTC). */
  readonly timeZone?: string;
  /** Initial settle wait after navigation in milliseconds. Default 250. */
  readonly initialWaitMs?: number;
  /** Navigation timeout in milliseconds. Default 25000. */
  readonly navigationTimeoutMs?: number;
  /** Aborts launch, waits, typing, gliding and triggers browser teardown. */
  readonly signal?: AbortSignal;
  /** Optional host resolver seam for deterministic DNS boundary tests. */
  readonly resolveHost?: HostAddressResolver;
  /** Optional `textIncludes` stop-condition needles checked against full DOM text before bounding. */
  readonly textStopNeedles?: readonly string[];
}

export interface LocalCdpTelemetry {
  readonly paced: boolean;
  readonly pointer: "glide" | "jump";
  readonly bootMs: number;
  readonly totalActions: number;
  readonly charKeystrokes: number;
  readonly glideMoves: number;
  readonly userDataDir: string;
  readonly browser: LocalBrowserBinary;
}

export interface LocalCdpExecutorHandle {
  readonly executor: CuaExecutor;
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly width: number;
  readonly height: number;
  readonly userDataDir: string;
  readonly browser: LocalBrowserBinary;
  readGeometry(): Promise<LocalCdpGeometryRead>;
  getTelemetry(): LocalCdpTelemetry;
  close(): Promise<LocalCdpCloseResult>;
}

function combineSignals(
  first: AbortSignal | undefined,
  second: AbortSignal | undefined,
): AbortSignal | undefined {
  if (!first) return second;
  if (!second) return first;
  return AbortSignal.any([first, second]);
}

function cropPng(
  pngBytes: Buffer,
  region: { x: number; y: number; width: number; height: number },
): Buffer {
  const src = PNG.sync.read(pngBytes);
  const x0 = Math.max(0, Math.min(src.width - 1, Math.round(region.x)));
  const y0 = Math.max(0, Math.min(src.height - 1, Math.round(region.y)));
  const w = Math.max(1, Math.min(src.width - x0, Math.round(region.width)));
  const h = Math.max(1, Math.min(src.height - y0, Math.round(region.height)));
  const out = new PNG({ width: w, height: h });
  PNG.bitblt(src, out, x0, y0, w, h, 0, 0);
  return PNG.sync.write(out);
}

interface ActionState {
  pointer: PointerPosition;
  coords: ViewportCoordinateMap;
  pressedButtons: number;
  totalActions: number;
  charKeystrokes: number;
  glideMoves: number;
}

interface ActionRuntime {
  readonly width: number;
  readonly height: number;
  readonly paced: boolean;
  readonly glideEnabled: boolean;
  readonly touchEnabled: boolean;
  readonly state: ActionState;
  activeTarget(): { page: Page; cdp: CDPSession };
  capturePng(signal?: AbortSignal): Promise<Buffer>;
}

/** Map screenshot pixel coordinates into active visual-viewport CSS coordinates for CDP input. */
function mapPointToCss(runtime: ActionRuntime, x: number, y: number): PointerPosition {
  const { scaleX, scaleY, cssWidth, cssHeight } = runtime.state.coords;
  return {
    x: Math.max(0, Math.min(cssWidth - 1, Math.round(x * scaleX))),
    y: Math.max(0, Math.min(cssHeight - 1, Math.round(y * scaleY))),
  };
}

function cssViewportOf(runtime: ActionRuntime): {
  readonly width: number;
  readonly height: number;
} {
  return { width: runtime.state.coords.cssWidth, height: runtime.state.coords.cssHeight };
}

async function dispatchClickAction(
  runtime: ActionRuntime,
  x: number,
  y: number,
  button: "left" | "right" | "middle",
  clickCount: number,
  heldKeys: readonly string[] | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { cdp } = runtime.activeTarget();
  const { x: cx, y: cy } = mapPointToCss(runtime, x, y);
  const modifiers = cdpModifiers(heldKeys);
  // Mobile touch emulation enables setEmitTouchEventsForMouse; send direct CDP touch taps
  // for primary clicks so headless Chromium does not stall translating mouse clicks to touch.
  if (runtime.touchEnabled && button === "left") {
    runtime.state.pointer = { x: cx, y: cy };
    for (let i = 0; i < clickCount; i += 1) {
      signal?.throwIfAborted();
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: cx, y: cy }],
        modifiers,
      });
      await runWithRelease(
        async () => {
          if (runtime.paced) await abortableSleep(24, signal);
        },
        async () => {
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
            modifiers,
          });
        },
      );
    }
    return;
  }
  runtime.state.pointer = await movePointerTo({
    cdp,
    current: runtime.state.pointer,
    target: { x: cx, y: cy },
    viewport: cssViewportOf(runtime),
    modifiers,
    buttons: runtime.state.pressedButtons,
    glide: runtime.glideEnabled,
    seed: `local-cdp-${runtime.state.totalActions}-${cx}-${cy}`,
    signal,
    onGlideMove: () => {
      runtime.state.glideMoves += 1;
    },
  });
  for (let i = 1; i <= clickCount; i += 1) {
    signal?.throwIfAborted();
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: cx,
      y: cy,
      button,
      buttons: runtime.state.pressedButtons | mouseButtonMask(button),
      clickCount: i,
      modifiers,
    });
    await runWithRelease(
      async () => {
        if (runtime.paced) await abortableSleep(24, signal);
      },
      async () => {
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: cx,
          y: cy,
          button,
          buttons: runtime.state.pressedButtons,
          clickCount: i,
          modifiers,
        });
      },
    );
  }
}

async function dispatchDragAction(
  runtime: ActionRuntime,
  rawPathPoints: readonly PointerPosition[],
  heldKeys: readonly string[] | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (rawPathPoints.length < 2) return;
  const { cdp } = runtime.activeTarget();
  const modifiers = cdpModifiers(heldKeys);
  const clampCss = (pt: PointerPosition): PointerPosition => ({
    x: Math.max(0, Math.min(runtime.state.coords.cssWidth - 1, Math.round(pt.x))),
    y: Math.max(0, Math.min(runtime.state.coords.cssHeight - 1, Math.round(pt.y))),
  });
  const pathPoints = expandDragPath(
    rawPathPoints.map((pt) => mapPointToCss(runtime, pt.x, pt.y)),
    `local-cdp-drag-${runtime.state.totalActions}`,
    runtime.paced,
  );
  const start = clampCss(pathPoints[0]!);
  const steps = pathPoints.slice(1);
  if (runtime.touchEnabled) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: start.x, y: start.y }],
      modifiers,
    });
    let lastPos = start;
    await runWithRelease(
      async () => {
        const startedAt = performance.now();
        for (let index = 0; index < steps.length; index += 1) {
          signal?.throwIfAborted();
          if (runtime.paced) {
            const waitMs = Math.round(
              startedAt + (index + 1) * POINTER_GLIDE_STEP_MS - performance.now(),
            );
            if (waitMs > 0) await abortableSleep(waitMs, signal);
            signal?.throwIfAborted();
          }
          const clamped = clampCss(steps[index]!);
          lastPos = clamped;
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x: clamped.x, y: clamped.y }],
            modifiers,
          });
        }
      },
      async () => {
        runtime.state.pointer = lastPos;
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
          modifiers,
        });
      },
    );
    return;
  }
  runtime.state.pointer = await movePointerTo({
    cdp,
    current: runtime.state.pointer,
    target: start,
    viewport: cssViewportOf(runtime),
    modifiers,
    buttons: runtime.state.pressedButtons,
    glide: runtime.glideEnabled,
    seed: `local-cdp-drag-${runtime.state.totalActions}-${start.x}-${start.y}`,
    signal,
    onGlideMove: () => {
      runtime.state.glideMoves += 1;
    },
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: start.x,
    y: start.y,
    button: "left",
    buttons: runtime.state.pressedButtons | 1,
    clickCount: 1,
    modifiers,
  });
  let lastPos = start;
  await runWithRelease(
    async () => {
      const startedAt = performance.now();
      for (let index = 0; index < steps.length; index += 1) {
        signal?.throwIfAborted();
        if (runtime.paced) {
          const waitMs = Math.round(
            startedAt + (index + 1) * POINTER_GLIDE_STEP_MS - performance.now(),
          );
          if (waitMs > 0) await abortableSleep(waitMs, signal);
          signal?.throwIfAborted();
        }
        const clamped = clampCss(steps[index]!);
        lastPos = clamped;
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: clamped.x,
          y: clamped.y,
          buttons: runtime.state.pressedButtons | 1,
          modifiers,
        });
      }
    },
    async () => {
      runtime.state.pointer = lastPos;
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: lastPos.x,
        y: lastPos.y,
        button: "left",
        buttons: runtime.state.pressedButtons,
        clickCount: 1,
        modifiers,
      });
    },
  );
}

function swipeStartOnAxis(
  requested: number,
  remainingDelta: number,
  margin: number,
  axisSize: number,
): number {
  const minEdge = margin;
  const maxEdge = Math.max(margin, axisSize - margin);
  const clamped = Math.max(minEdge, Math.min(maxEdge, Math.round(requested)));
  const fallbackSpan = Math.min(120, Math.floor((maxEdge - minEdge) / 2));
  if (remainingDelta > 0 && clamped - minEdge < 24) {
    return Math.min(maxEdge, minEdge + Math.max(24, fallbackSpan));
  }
  if (remainingDelta < 0 && maxEdge - clamped < 24) {
    return Math.max(minEdge, maxEdge - Math.max(24, fallbackSpan));
  }
  return clamped;
}

/**
 * Translate a scroll delta on a touch-enabled mobile page into in-bounds touch swipes anchored at
 * the requested coordinates (so nested scrollers under `(x, y)` receive the gesture), shifting
 * inward only when `(x, y)` is too close to the destination edge and skipping sub-18px deltas.
 */
async function dispatchTouchScroll(
  runtime: ActionRuntime,
  action: { x: number; y: number; dx: number; dy: number; heldKeys?: readonly string[] },
  signal: AbortSignal | undefined,
): Promise<void> {
  if (Math.hypot(action.dx, action.dy) < 18) return;
  const marginX = Math.min(40, Math.floor(runtime.width / 6));
  const marginY = Math.min(48, Math.floor(runtime.height / 6));
  let remDx = action.dx;
  let remDy = action.dy;

  for (let i = 0; i < 12 && Math.hypot(remDx, remDy) >= 18; i += 1) {
    signal?.throwIfAborted();
    const startX = swipeStartOnAxis(action.x, remDx, marginX, runtime.width);
    const startY = swipeStartOnAxis(action.y, remDy, marginY, runtime.height);
    const availX = remDx >= 0 ? startX - marginX : runtime.width - marginX - startX;
    const availY = remDy >= 0 ? startY - marginY : runtime.height - marginY - startY;
    const stepDx = Math.sign(remDx) * Math.min(Math.abs(remDx), Math.max(0, availX));
    const stepDy = Math.sign(remDy) * Math.min(Math.abs(remDy), Math.max(0, availY));
    const endX = Math.round(startX - stepDx);
    const endY = Math.round(startY - stepDy);
    if (Math.hypot(endX - startX, endY - startY) < 18) break;
    await dispatchDragAction(
      runtime,
      [
        { x: startX, y: startY },
        { x: endX, y: endY },
      ],
      action.heldKeys,
      signal,
    );
    remDx -= stepDx;
    remDy -= stepDy;
  }
}

async function dispatchPointerButton(
  runtime: ActionRuntime,
  type: "mousePressed" | "mouseReleased",
  action: { x?: number; y?: number; button?: "left" | "right" | "middle" },
): Promise<void> {
  const { cdp } = runtime.activeTarget();
  const mapped =
    action.x !== undefined || action.y !== undefined
      ? mapPointToCss(
          runtime,
          action.x ?? Math.round(runtime.state.pointer.x / runtime.state.coords.scaleX),
          action.y ?? Math.round(runtime.state.pointer.y / runtime.state.coords.scaleY),
        )
      : runtime.state.pointer;
  const cx = mapped.x;
  const cy = mapped.y;
  const button = action.button ?? "left";
  const bit = mouseButtonMask(button);
  if (type === "mousePressed") runtime.state.pressedButtons |= bit;
  else runtime.state.pressedButtons &= ~bit;
  runtime.state.pointer = { x: cx, y: cy };
  if (runtime.touchEnabled && button === "left") {
    await cdp.send("Input.dispatchTouchEvent", {
      type: type === "mousePressed" ? "touchStart" : "touchEnd",
      touchPoints: type === "mousePressed" ? [{ x: cx, y: cy }] : [],
    });
    return;
  }
  await cdp.send("Input.dispatchMouseEvent", {
    type,
    x: cx,
    y: cy,
    button,
    buttons: runtime.state.pressedButtons,
    clickCount: 1,
  });
}

async function dispatchKeyCombo(page: Page, rawKeys: readonly string[]): Promise<void> {
  const keys = rawKeys.map(normalizePlaywrightKey).filter((k) => k.length > 0);
  if (keys.length === 1) {
    await page.keyboard.press(keys[0]!);
    return;
  }
  if (keys.length > 1) {
    const mods = keys.slice(0, -1);
    const main = keys.at(-1)!;
    for (const mod of mods) await page.keyboard.down(mod);
    try {
      await page.keyboard.press(main);
    } finally {
      for (const mod of [...mods].reverse()) {
        await page.keyboard.up(mod).catch(() => {});
      }
    }
  }
}

async function runCdpAction(
  runtime: ActionRuntime,
  action: CuaAction,
  signal: AbortSignal | undefined,
): Promise<CuaActionResult | void> {
  const { page, cdp } = runtime.activeTarget();
  switch (action.kind) {
    case "click":
      await dispatchClickAction(
        runtime,
        action.x,
        action.y,
        action.button ?? "left",
        1,
        action.heldKeys,
        signal,
      );
      return;
    case "double_click":
      await dispatchClickAction(runtime, action.x, action.y, "left", 2, action.heldKeys, signal);
      return;
    case "triple_click":
      await dispatchClickAction(runtime, action.x, action.y, "left", 3, action.heldKeys, signal);
      return;
    case "move": {
      const touchContact = runtime.touchEnabled && (runtime.state.pressedButtons & 1) !== 0;
      const target = mapPointToCss(runtime, action.x, action.y);
      runtime.state.pointer = await movePointerTo({
        cdp,
        current: runtime.state.pointer,
        target,
        viewport: cssViewportOf(runtime),
        modifiers: cdpModifiers(action.heldKeys),
        buttons: runtime.state.pressedButtons,
        touchContact,
        glide: runtime.glideEnabled || (touchContact && runtime.paced),
        seed: `local-cdp-move-${runtime.state.totalActions}-${target.x}-${target.y}`,
        signal,
        onGlideMove: () => {
          runtime.state.glideMoves += 1;
        },
      });
      return;
    }
    case "mouse_down":
      await dispatchPointerButton(runtime, "mousePressed", action);
      return;
    case "mouse_up":
      await dispatchPointerButton(runtime, "mouseReleased", action);
      return;
    case "scroll": {
      if (runtime.touchEnabled) {
        await dispatchTouchScroll(runtime, action, signal);
        return;
      }
      const { x: cx, y: cy } = mapPointToCss(runtime, action.x, action.y);
      runtime.state.pointer = { x: cx, y: cy };
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: cx,
        y: cy,
        deltaX: action.dx,
        deltaY: action.dy,
        modifiers: cdpModifiers(action.heldKeys),
      });
      return;
    }
    case "type":
      await dispatchPacedText({
        cdp,
        text: action.text,
        paced: runtime.paced,
        signal,
        onKeystroke: () => {
          runtime.state.charKeystrokes += 1;
        },
      });
      return;
    case "keypress":
      await dispatchKeyCombo(page, action.keys);
      return;
    case "hold_keys": {
      const keys = action.keys.map(normalizePlaywrightKey).filter((k) => k.length > 0);
      for (const key of keys) await page.keyboard.down(key);
      try {
        await abortableSleep(Math.min(action.ms, 5_000), signal);
      } finally {
        for (const key of [...keys].reverse()) {
          await page.keyboard.up(key).catch(() => {});
        }
      }
      return;
    }
    case "drag":
      await dispatchDragAction(runtime, action.path, action.heldKeys, signal);
      return;
    case "wait":
      await abortableSleep(Math.min(action.ms ?? 350, 30_000), signal);
      return;
    case "read_pointer":
      return {
        kind: "pointer",
        x: Math.round(runtime.state.pointer.x / runtime.state.coords.scaleX),
        y: Math.round(runtime.state.pointer.y / runtime.state.coords.scaleY),
      };
    case "screenshot":
      return { kind: "frame", screenshot: await runtime.capturePng(signal) };
    case "zoom": {
      const full = await runtime.capturePng(signal);
      return { kind: "frame", screenshot: cropPng(full, action.region) };
    }
    case "speak":
      return;
  }
}

/**
 * Launch an isolated local Chrome or Chromium context driven over CDP, with paced human input
 * (Fitts's-law glide and char-by-char typing) on by default and fresh ephemeral profile cleanup.
 */
export async function createLocalCdpExecutor(
  appUrl: string,
  options: LocalCdpExecutorOptions = {},
): Promise<LocalCdpExecutorHandle> {
  const width = options.mobileEmulation?.width ?? options.width ?? 1440;
  const height = options.mobileEmulation?.height ?? options.height ?? 900;
  const headless = options.headless ?? true;
  const paced = options.paced !== false;
  const pointer = options.pointer ?? "glide";
  const glideEnabled = paced && pointer === "glide";
  const touchEnabled = options.mobileEmulation?.touch === true;
  const settleMs = paced ? 80 : 15;
  const dpr =
    options.mobileEmulation?.deviceScaleFactor && options.mobileEmulation.deviceScaleFactor > 0
      ? options.mobileEmulation.deviceScaleFactor
      : 1;

  const launched = await launchLocalCdpBrowser(appUrl, {
    width,
    height,
    headless,
    browser: options.browser,
    executablePath: options.executablePath,
    env: options.env,
    allowPublicTargets: options.allowPublicTargets === true,
    allowedOrigins: options.allowedOrigins,
    mobileEmulation: options.mobileEmulation,
    timeZone: options.timeZone,
    initialWaitMs: options.initialWaitMs ?? 250,
    navigationTimeoutMs: options.navigationTimeoutMs ?? 25_000,
    signal: options.signal,
    resolveHost: options.resolveHost,
  });

  // Guard post-launch initialization so a page that closed itself during startup never leaks Chromium.
  let initial: { page: Page; cdp: CDPSession };
  try {
    initial = launched.activeTarget();
  } catch (error) {
    const cleanup = await launched.close();
    const detail = error instanceof Error ? error.message : String(error);
    if (cleanup.status !== "released" || !cleanup.userDataDirRemoved) {
      throw new LocalCdpStartupError(detail, cleanup, error);
    }
    throw error;
  }

  const state: ActionState = {
    pointer: { x: Math.round(width / 2), y: Math.round(height / 2) },
    coords: { scaleX: 1, scaleY: 1, cssWidth: width, cssHeight: height },
    pressedButtons: 0,
    totalActions: 0,
    charKeystrokes: 0,
    glideMoves: 0,
  };

  const capturePng = async (signal?: AbortSignal): Promise<Buffer> => {
    const frame = await captureViewportPng({
      cdp: launched.activeTarget().cdp,
      width,
      height,
      deviceScaleFactor: dpr,
      mobileEmulated: options.mobileEmulation !== undefined,
      signal,
    });
    state.coords = frame.coords;
    return frame.png;
  };

  const runtime: ActionRuntime = {
    width,
    height,
    paced,
    glideEnabled,
    touchEnabled,
    state,
    activeTarget: () => launched.activeTarget(),
    capturePng,
  };

  const executor: CuaExecutor = {
    async observe(): Promise<CuaObservation> {
      options.signal?.throwIfAborted();
      const { page } = launched.activeTarget();
      const screenshot = await capturePng(options.signal);
      const meta = await readNativeDomState(page, options.textStopNeedles);
      const url = meta.url || page.url();
      const sig = perceptualSignature(screenshot);
      return {
        screenshot,
        stateSignature: `${url}|${meta.scrollY}|${sig}`,
        url,
        scrollY: meta.scrollY,
        title: meta.title,
        text: meta.text,
      };
    },

    async execute(action: CuaAction, signal?: AbortSignal): Promise<CuaActionResult | void> {
      const combined = combineSignals(options.signal, signal);
      combined?.throwIfAborted();
      state.totalActions += 1;
      const result = await runCdpAction(runtime, action, combined);
      if (result !== undefined) return result;
      if (settleMs > 0 && action.kind !== "wait" && action.kind !== "speak") {
        await abortableSleep(settleMs, combined);
      }
    },

    ...(glideEnabled
      ? {
          async glide(pathPoints, stepMs, signal) {
            const combined = combineSignals(options.signal, signal);
            const { cdp } = launched.activeTarget();
            const mappedPoints = pathPoints.map((pt) => mapPointToCss(runtime, pt.x, pt.y));
            await dispatchGlidePath({
              cdp,
              pathPoints: mappedPoints,
              stepMs,
              viewport: cssViewportOf(runtime),
              buttons: state.pressedButtons,
              touchContact: touchEnabled && (state.pressedButtons & 1) !== 0,
              signal: combined,
              onGlideMove: (pos) => {
                state.pointer = pos;
                state.glideMoves += 1;
              },
            });
          },
        }
      : {}),
  };

  return {
    executor,
    page: initial.page,
    cdp: initial.cdp,
    width,
    height,
    userDataDir: launched.userDataDir,
    browser: launched.binary,
    readGeometry: () =>
      readLiveGeometry(
        launched.activeTarget().page,
        launched.mobileAppliedMethods,
        options.mobileEmulation !== undefined,
      ),
    getTelemetry: () => ({
      paced,
      pointer,
      bootMs: launched.bootMs,
      totalActions: state.totalActions,
      charKeystrokes: state.charKeystrokes,
      glideMoves: state.glideMoves,
      userDataDir: launched.userDataDir,
      browser: launched.binary,
    }),
    close: () => launched.close(),
  };
}
