// Viewport screenshot capture (1:1 CSS pixels plus visual-viewport coordinate mapping for
// zoomed mobile layouts), complete-DOM stop-condition text probes, and CDP geometry read-back.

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

export interface ViewportCoordinateMap {
  readonly scaleX: number;
  readonly scaleY: number;
  readonly cssWidth: number;
  readonly cssHeight: number;
}

export interface CapturedViewportFrame {
  readonly png: Buffer;
  readonly coords: ViewportCoordinateMap;
}

/**
 * Capture the active visual viewport as a PNG sized to the declared CSS viewport and return the
 * matching screenshot-to-CSS coordinate scale (1.0 on responsive pages, >1.0 when a wide page
 * without a viewport meta tag is zoomed out to fit a narrow mobile screen).
 */
export async function captureViewportPng(args: {
  readonly cdp: CDPSession;
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly mobileEmulated?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<CapturedViewportFrame> {
  const { cdp, width, height, deviceScaleFactor, mobileEmulated = false, signal } = args;
  signal?.throwIfAborted();
  if (deviceScaleFactor === 1 && !mobileEmulated) {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    return {
      png: Buffer.from(data, "base64"),
      coords: { scaleX: 1, scaleY: 1, cssWidth: width, cssHeight: height },
    };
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
  return {
    png: Buffer.from(data, "base64"),
    coords: {
      scaleX: clipWidth / width,
      scaleY: clipHeight / height,
      cssWidth: Math.max(1, Math.round(clipWidth)),
      cssHeight: Math.max(1, Math.round(clipHeight)),
    },
  };
}

/**
 * Read current URL, document title, scroll offset, and rendered DOM text. Any configured
 * `requiredTexts` needles (from `stopWhen.textIncludes` and task criteria) are evaluated against
 * the complete rendered text inside the page before bounding retained text, so arbitrarily long
 * pages still satisfy text stop conditions.
 */
export async function readNativeDomState(
  page: Page,
  requiredTexts: readonly string[] = [],
): Promise<{
  url: string;
  title: string;
  scrollY: number;
  text: string;
}> {
  const fallbackUrl = page.url();
  try {
    return await page.evaluate(
      ({ maxChars, needles }) => {
        const g = globalThis as unknown as {
          location?: { href?: string };
          document?: { title?: string; body?: { innerText?: string } };
          window?: { scrollY?: number };
        };
        const fullText = g.document?.body?.innerText || "";
        let text = fullText.length <= maxChars ? fullText : fullText.slice(0, maxChars);
        if (fullText.length > maxChars && needles.length > 0) {
          const tailMatches: string[] = [];
          for (const needle of needles) {
            if (needle.length > 0 && !text.includes(needle) && fullText.includes(needle)) {
              tailMatches.push(needle);
            }
          }
          if (tailMatches.length > 0) {
            // Separate independent tail matches with NUL so two needles cannot synthesize a
            // cross-needle newline match that never occurred on the page.
            text = `${text}\0${tailMatches.join("\0")}`;
          }
        }
        return {
          url: g.location?.href || "",
          title: g.document?.title || "",
          scrollY: Math.round(g.window?.scrollY || 0),
          text,
        };
      },
      { maxChars: MAX_OBSERVED_DOM_TEXT_CHARS, needles: [...requiredTexts] },
    );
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
