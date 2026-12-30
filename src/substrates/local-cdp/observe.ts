// Viewport screenshot capture (1:1 CSS pixels even under high device pixel ratio and zoomed
// mobile viewports), full-page DOM text/title/scroll probes, and CDP geometry read-back.

import type { CDPSession, Page } from "playwright-core";

const MAX_OBSERVED_DOM_TEXT_CHARS = 2_000_000;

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

/**
 * Capture the active visual viewport as a PNG sized to the declared CSS viewport, accounting for
 * both device pixel ratio and mobile visual-viewport zoom (such as wide pages without a viewport
 * meta tag) so captured frames match what the participant sees and align with pointer coordinates.
 */
export async function captureViewportPng(args: {
  readonly cdp: CDPSession;
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly signal?: AbortSignal | undefined;
}): Promise<Buffer> {
  const { cdp, width, height, deviceScaleFactor, signal } = args;
  signal?.throwIfAborted();
  if (deviceScaleFactor === 1) {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    return Buffer.from(data, "base64");
  }
  const metrics = await cdp.send("Page.getLayoutMetrics");
  const vp = metrics.cssVisualViewport;
  const clipWidth = vp.clientWidth > 0 ? vp.clientWidth : width;
  const clipHeight = vp.clientHeight > 0 ? vp.clientHeight : height;
  const scale = width / clipWidth / deviceScaleFactor;
  const { data } = await cdp.send("Page.captureScreenshot", {
    format: "png",
    clip: {
      x: vp.pageX,
      y: vp.pageY,
      width: clipWidth,
      height: clipHeight,
      scale,
    },
  });
  return Buffer.from(data, "base64");
}

/** Read current URL, document title, scroll offset, and rendered DOM text for stop conditions. */
export async function readNativeDomState(page: Page): Promise<{
  url: string;
  title: string;
  scrollY: number;
  text: string;
}> {
  const fallbackUrl = page.url();
  try {
    return await page.evaluate((maxChars) => {
      const g = globalThis as unknown as {
        location?: { href?: string };
        document?: { title?: string; body?: { innerText?: string } };
        window?: { scrollY?: number };
      };
      return {
        url: g.location?.href || "",
        title: g.document?.title || "",
        scrollY: Math.round(g.window?.scrollY || 0),
        text: (g.document?.body?.innerText || "").slice(0, maxChars),
      };
    }, MAX_OBSERVED_DOM_TEXT_CHARS);
  } catch {
    return { url: fallbackUrl, title: "", scrollY: 0, text: "" };
  }
}

/** Read live viewport, outer browser window, and optional mobile fidelity metrics from the page. */
export async function readLiveGeometry(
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
