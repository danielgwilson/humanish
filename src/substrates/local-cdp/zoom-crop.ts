// Viewport-aware 2x zoom crop coordinate clamping, scroll translation, and detached-canvas
// 0-1000 normalized grid annotation for local CDP voice/vision sessions.

import type { CDPSession, Page } from "playwright-core";

export interface ZoomCropRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Clamp a 0-1000 normalized zoom box strictly inside a `width x height` viewport. */
export function clampZoomRegionNorm1000(
  nx: number,
  ny: number,
  nw: number,
  nh: number,
  width: number,
  height: number,
): ZoomCropRegion {
  const minW = Math.min(80, width);
  const minH = Math.min(80, height);
  const x = Math.max(
    0,
    Math.min(width - minW, Math.round((Math.max(0, Math.min(1000, nx)) / 1000) * width)),
  );
  const y = Math.max(
    0,
    Math.min(height - minH, Math.round((Math.max(0, Math.min(1000, ny)) / 1000) * height)),
  );
  const w = Math.max(
    minW,
    Math.min(width - x, Math.round((Math.max(1, Math.min(1000, nw)) / 1000) * width)),
  );
  const h = Math.max(
    minH,
    Math.min(height - y, Math.round((Math.max(1, Math.min(1000, nh)) / 1000) * height)),
  );
  return { x, y, width: w, height: h };
}

/** Read current visual viewport / document scroll offsets in CSS pixels, falling back to (0, 0). */
async function readViewportScrollOffset(page: Page): Promise<{ x: number; y: number }> {
  try {
    const raw = await page.evaluate(() => {
      const g = globalThis as unknown as {
        scrollX?: number;
        scrollY?: number;
        visualViewport?: { pageLeft?: number; pageTop?: number };
      };
      const x =
        typeof g.visualViewport?.pageLeft === "number" && Number.isFinite(g.visualViewport.pageLeft)
          ? g.visualViewport.pageLeft
          : typeof g.scrollX === "number" && Number.isFinite(g.scrollX)
            ? g.scrollX
            : 0;
      const y =
        typeof g.visualViewport?.pageTop === "number" && Number.isFinite(g.visualViewport.pageTop)
          ? g.visualViewport.pageTop
          : typeof g.scrollY === "number" && Number.isFinite(g.scrollY)
            ? g.scrollY
            : 0;
      return { x: Math.max(0, x), y: Math.max(0, y) };
    });
    if (
      raw &&
      typeof raw === "object" &&
      typeof raw.x === "number" &&
      Number.isFinite(raw.x) &&
      typeof raw.y === "number" &&
      Number.isFinite(raw.y)
    ) {
      return raw;
    }
    return { x: 0, y: 0 };
  } catch {
    return { x: 0, y: 0 };
  }
}

/** Draw a 2x zoomed region with normalized 0-1000 grid labels onto a detached canvas. */
export async function annotateZoomCropNorm1000(
  page: Page,
  jpegB64: string,
  region: ZoomCropRegion,
  viewport: { width: number; height: number },
): Promise<string> {
  try {
    return await page.evaluate(
      async ({ b64, x, y, w, h, vw, vh }) => {
        const g = globalThis as unknown as {
          Image: new () => { src: string; width: number; height: number; decode(): Promise<void> };
          document: { createElement(tag: string): Record<string, unknown> };
        };
        const img = new g.Image();
        img.src = `data:image/jpeg;base64,${b64}`;
        await img.decode();
        const canvas = g.document.createElement("canvas") as {
          width: number;
          height: number;
          getContext(kind: "2d"): Record<string, unknown> | null;
          toDataURL(mime: string, q: number): string;
        };
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext("2d") as unknown as {
          strokeStyle: string;
          lineWidth: number;
          font: string;
          fillStyle: string;
          drawImage(i: unknown, x: number, y: number): void;
          beginPath(): void;
          moveTo(x: number, y: number): void;
          lineTo(x: number, y: number): void;
          stroke(): void;
          fillText(t: string, x: number, y: number): void;
          fillRect(x: number, y: number, w: number, h: number): void;
        } | null;
        if (!ctx) return b64;
        ctx.drawImage(img, 0, 0);
        ctx.strokeStyle = "rgba(239, 68, 68, 0.35)";
        ctx.lineWidth = 1;
        ctx.font = "bold 14px monospace";
        ctx.fillStyle = "rgba(220, 38, 38, 0.92)";
        const sx = canvas.width / w;
        const sy = canvas.height / h;
        const step = w > 400 ? 80 : 40;
        for (let gx = Math.ceil(x / step) * step; gx < x + w; gx += step) {
          const cx = (gx - x) * sx;
          ctx.beginPath();
          ctx.moveTo(cx, 0);
          ctx.lineTo(cx, canvas.height);
          ctx.stroke();
          ctx.fillText(`x=${Math.round((gx / vw) * 1000)}`, cx + 3, 16);
        }
        for (let gy = Math.ceil(y / step) * step; gy < y + h; gy += step) {
          const cy = (gy - y) * sy;
          ctx.beginPath();
          ctx.moveTo(0, cy);
          ctx.lineTo(canvas.width, cy);
          ctx.stroke();
          ctx.fillText(`y=${Math.round((gy / vh) * 1000)}`, 4, cy - 3);
        }
        const bx = `${Math.round((x / vw) * 1000)}..${Math.round(((x + w) / vw) * 1000)}`;
        const by = `${Math.round((y / vh) * 1000)}..${Math.round(((y + h) / vh) * 1000)}`;
        ctx.fillStyle = "rgba(15, 23, 42, 0.84)";
        ctx.fillRect(0, canvas.height - 26, canvas.width, 26);
        ctx.fillStyle = "#38bdf8";
        ctx.fillText(`2x crop x=${bx}, y=${by} (0-1000 coords)`, 8, canvas.height - 8);
        return canvas.toDataURL("image/jpeg", 0.9).split(",")[1] ?? b64;
      },
      {
        b64: jpegB64,
        x: region.x,
        y: region.y,
        w: region.width,
        h: region.height,
        vw: viewport.width,
        vh: viewport.height,
      },
    );
  } catch {
    return jpegB64;
  }
}

/** Race a media CDP operation against a bounded deadline timer. */
export async function runWithMediaTimeout<T>(
  op: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      op,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out.`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Capture a scroll-translated 2x zoom crop with normalized 0-1000 grid labels. */
export async function captureScrolledZoomCrop(args: {
  readonly cdp: Pick<CDPSession, "send">;
  readonly page: Page;
  readonly width: number;
  readonly height: number;
  readonly timeoutMs: number;
  readonly nx: number;
  readonly ny: number;
  readonly nw: number;
  readonly nh: number;
}): Promise<{ region: { x: number; y: number; width: number; height: number }; jpegB64: string }> {
  const region = clampZoomRegionNorm1000(
    args.nx,
    args.ny,
    args.nw,
    args.nh,
    args.width,
    args.height,
  );
  const work = (async () => {
    const scroll = await readViewportScrollOffset(args.page);
    const result = (await args.cdp.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: 90,
      clip: {
        x: region.x + scroll.x,
        y: region.y + scroll.y,
        width: region.width,
        height: region.height,
        scale: 2,
      },
    })) as { data: string };
    const jpegB64 = await annotateZoomCropNorm1000(args.page, result.data, region, {
      width: args.width,
      height: args.height,
    });
    return { region, jpegB64 };
  })();
  return runWithMediaTimeout(work, args.timeoutMs, "captureZoomCropNorm1000");
}
