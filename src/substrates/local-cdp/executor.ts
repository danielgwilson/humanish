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
import type { LocalBrowserBinary } from "./browser.js";
import { launchLocalCdpBrowser, type LocalCdpCloseResult } from "./launch.js";
import {
  abortableSleep,
  cdpModifiers,
  dispatchGlidePath,
  dispatchPacedText,
  movePointerTo,
  normalizePlaywrightKey,
  type PointerPosition,
} from "./pacing.js";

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
  /** tz database time zone id for the browser context. */
  readonly timeZone?: string;
  /** Initial settle wait after navigation in milliseconds. Default 250. */
  readonly initialWaitMs?: number;
  /** Navigation timeout in milliseconds. Default 25000. */
  readonly navigationTimeoutMs?: number;
  /** Aborts launch, waits, typing, gliding and triggers browser teardown. */
  readonly signal?: AbortSignal;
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

export interface LocalCdpGeometryRead {
  readonly viewport?: {
    readonly width: number;
    readonly height: number;
    readonly deviceScaleFactor: number;
  };
  readonly browserWindow?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly fidelity?: {
    readonly userAgent: string;
    readonly devicePixelRatio: number;
    readonly innerWidth: number;
    readonly innerHeight: number;
    readonly maxTouchPoints: number;
    readonly coarsePointer: boolean;
  };
  readonly appliedMethods: readonly string[];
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
  totalActions: number;
  charKeystrokes: number;
  glideMoves: number;
}

interface ActionRuntime {
  readonly width: number;
  readonly height: number;
  readonly paced: boolean;
  readonly glideEnabled: boolean;
  readonly state: ActionState;
  activeTarget(): { page: Page; cdp: CDPSession };
  capturePng(signal?: AbortSignal): Promise<Buffer>;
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
  const cx = Math.max(0, Math.min(runtime.width - 1, Math.round(x)));
  const cy = Math.max(0, Math.min(runtime.height - 1, Math.round(y)));
  const modifiers = cdpModifiers(heldKeys);
  runtime.state.pointer = await movePointerTo({
    cdp,
    current: runtime.state.pointer,
    target: { x: cx, y: cy },
    viewport: { width: runtime.width, height: runtime.height },
    modifiers,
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
      clickCount: i,
      modifiers,
    });
    if (runtime.paced) await abortableSleep(24, signal);
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: cx,
      y: cy,
      button,
      clickCount: i,
      modifiers,
    });
  }
}

async function dispatchDragAction(
  runtime: ActionRuntime,
  pathPoints: readonly PointerPosition[],
  heldKeys: readonly string[] | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (pathPoints.length < 2) return;
  const { cdp } = runtime.activeTarget();
  const first = pathPoints[0]!;
  const last = pathPoints.at(-1)!;
  const modifiers = cdpModifiers(heldKeys);
  const clamp = (pt: PointerPosition): PointerPosition => ({
    x: Math.max(0, Math.min(runtime.width - 1, Math.round(pt.x))),
    y: Math.max(0, Math.min(runtime.height - 1, Math.round(pt.y))),
  });
  const start = clamp(first);
  const end = clamp(last);
  runtime.state.pointer = await movePointerTo({
    cdp,
    current: runtime.state.pointer,
    target: start,
    viewport: { width: runtime.width, height: runtime.height },
    modifiers,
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
    clickCount: 1,
    modifiers,
  });
  for (const pt of pathPoints.slice(1)) {
    signal?.throwIfAborted();
    const clamped = clamp(pt);
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: clamped.x,
      y: clamped.y,
      buttons: 1,
      modifiers,
    });
    if (runtime.paced) await abortableSleep(POINTER_GLIDE_STEP_MS, signal);
  }
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: end.x,
    y: end.y,
    button: "left",
    clickCount: 1,
    modifiers,
  });
  runtime.state.pointer = end;
}

async function dispatchPointerButton(
  runtime: ActionRuntime,
  type: "mousePressed" | "mouseReleased",
  action: { x?: number; y?: number; button?: "left" | "right" | "middle" },
): Promise<void> {
  const { cdp } = runtime.activeTarget();
  const cx =
    action.x !== undefined
      ? Math.max(0, Math.min(runtime.width - 1, Math.round(action.x)))
      : runtime.state.pointer.x;
  const cy =
    action.y !== undefined
      ? Math.max(0, Math.min(runtime.height - 1, Math.round(action.y)))
      : runtime.state.pointer.y;
  runtime.state.pointer = { x: cx, y: cy };
  await cdp.send("Input.dispatchMouseEvent", {
    type,
    x: cx,
    y: cy,
    button: action.button ?? "left",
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
      runtime.state.pointer = await movePointerTo({
        cdp,
        current: runtime.state.pointer,
        target: { x: action.x, y: action.y },
        viewport: { width: runtime.width, height: runtime.height },
        modifiers: cdpModifiers(action.heldKeys),
        glide: runtime.glideEnabled,
        seed: `local-cdp-move-${runtime.state.totalActions}-${action.x}-${action.y}`,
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
      const cx = Math.max(0, Math.min(runtime.width - 1, Math.round(action.x)));
      const cy = Math.max(0, Math.min(runtime.height - 1, Math.round(action.y)));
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
      return { kind: "pointer", x: runtime.state.pointer.x, y: runtime.state.pointer.y };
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

async function readNativeDomState(page: Page): Promise<{
  url: string;
  title: string;
  scrollY: number;
  text: string;
}> {
  const fallbackUrl = page.url();
  try {
    return await page.evaluate(() => {
      const g = globalThis as unknown as {
        location?: { href?: string };
        document?: { title?: string; body?: { innerText?: string } };
        window?: { scrollY?: number };
      };
      return {
        url: g.location?.href || "",
        title: g.document?.title || "",
        scrollY: Math.round(g.window?.scrollY || 0),
        text: (g.document?.body?.innerText || "").slice(0, 20_000),
      };
    });
  } catch {
    return { url: fallbackUrl, title: "", scrollY: 0, text: "" };
  }
}

async function readLiveGeometry(
  page: Page,
  appliedMethods: readonly string[],
  includeFidelity: boolean,
): Promise<LocalCdpGeometryRead> {
  try {
    const raw = await page.evaluate((withFidelity) => {
      const g = globalThis as unknown as {
        navigator: { userAgent: string; maxTouchPoints?: number };
        window: {
          innerWidth: number;
          innerHeight: number;
          outerWidth: number;
          outerHeight: number;
          screenX: number;
          screenY: number;
          devicePixelRatio: number;
          matchMedia?: (query: string) => { matches: boolean };
        };
      };
      const w = g.window;
      return {
        innerWidth: w.innerWidth,
        innerHeight: w.innerHeight,
        outerWidth: w.outerWidth,
        outerHeight: w.outerHeight,
        screenX: w.screenX,
        screenY: w.screenY,
        devicePixelRatio: w.devicePixelRatio || 1,
        ...(withFidelity
          ? {
              userAgent: g.navigator.userAgent,
              maxTouchPoints: g.navigator.maxTouchPoints || 0,
              coarsePointer: Boolean(w.matchMedia?.("(pointer: coarse)").matches),
            }
          : {}),
      };
    }, includeFidelity);

    const viewport =
      raw.innerWidth > 0 && raw.innerHeight > 0 && raw.devicePixelRatio > 0
        ? {
            width: raw.innerWidth,
            height: raw.innerHeight,
            deviceScaleFactor: raw.devicePixelRatio,
          }
        : undefined;
    const browserWindow =
      raw.outerWidth > 0 && raw.outerHeight > 0
        ? {
            x: raw.screenX,
            y: raw.screenY,
            width: raw.outerWidth,
            height: raw.outerHeight,
          }
        : undefined;
    const fidelity =
      includeFidelity && typeof raw.userAgent === "string"
        ? {
            userAgent: raw.userAgent,
            devicePixelRatio: raw.devicePixelRatio,
            innerWidth: raw.innerWidth,
            innerHeight: raw.innerHeight,
            maxTouchPoints: raw.maxTouchPoints ?? 0,
            coarsePointer: raw.coarsePointer ?? false,
          }
        : undefined;

    return {
      ...(viewport === undefined ? {} : { viewport }),
      ...(browserWindow === undefined ? {} : { browserWindow }),
      ...(fidelity === undefined ? {} : { fidelity }),
      appliedMethods,
    };
  } catch {
    return { appliedMethods };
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
  const settleMs = paced ? 80 : 15;

  const launched = await launchLocalCdpBrowser(appUrl, {
    width,
    height,
    headless,
    executablePath: options.executablePath,
    env: options.env,
    allowPublicTargets: options.allowPublicTargets === true,
    allowedOrigins: options.allowedOrigins,
    mobileEmulation: options.mobileEmulation,
    timeZone: options.timeZone,
    initialWaitMs: options.initialWaitMs ?? 250,
    navigationTimeoutMs: options.navigationTimeoutMs ?? 25_000,
    signal: options.signal,
  });

  const state: ActionState = {
    pointer: { x: Math.round(width / 2), y: Math.round(height / 2) },
    totalActions: 0,
    charKeystrokes: 0,
    glideMoves: 0,
  };

  async function capturePng(signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    const { cdp } = launched.activeTarget();
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    return Buffer.from(data, "base64");
  }

  const runtime: ActionRuntime = {
    width,
    height,
    paced,
    glideEnabled,
    state,
    activeTarget: () => launched.activeTarget(),
    capturePng,
  };

  const executor: CuaExecutor = {
    async observe(): Promise<CuaObservation> {
      options.signal?.throwIfAborted();
      const { page } = launched.activeTarget();
      const screenshot = await capturePng(options.signal);
      const meta = await readNativeDomState(page);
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
            await dispatchGlidePath({
              cdp,
              pathPoints,
              stepMs,
              viewport: { width, height },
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

  const initial = launched.activeTarget();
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
