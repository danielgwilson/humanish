// The wait between an action and the next screenshot. A sheet or menu that is still sliding would be
// photographed part way, and the participant's next tap, made seconds later, would land on whatever
// has moved there since. So the wait ends when the page holds still: the rule Playwright uses before
// it clicks (an element is stable once its box is the same in consecutive animation frames,
// https://playwright.dev/docs/actionability), applied to the boxes across the viewport, together
// with the page's own list of running animations (document.getAnimations).
//
// Playwright's other rule, two identical screenshots in a row, would cost a second screenshot every
// turn and never be met by a spinner or a video. Its `animations: "disabled"` fast-forwards the
// page's animations, which changes the app the participant is using.

import type { Page } from "playwright-core";
import { abortableSleep } from "./pacing.js";

/**
 * The longest a moving page holds up a run after one action. Sheets, menus and page transitions
 * take 200 to 500 ms; motion that lasts longer than this, such as a carousel, does not end soon.
 */
export const SETTLE_LIMIT_MS = 1_000;

interface PageElement {
  readonly shadowRoot: { elementFromPoint(x: number, y: number): PageElement | null } | null;
  contains(other: PageElement): boolean;
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
}

interface PageAnimation {
  readonly playState: string;
  readonly effect: {
    readonly target: PageElement | null;
    readonly pseudoElement: string | null;
    getComputedTiming(): { readonly endTime: number };
    getKeyframes(): readonly object[];
  } | null;
}

interface PageGlobals {
  readonly document: {
    getAnimations(): readonly PageAnimation[];
    elementFromPoint(x: number, y: number): PageElement | null;
  };
  readonly innerWidth: number;
  readonly innerHeight: number;
  requestAnimationFrame(callback: () => void): number;
}

/**
 * Runs in the page. Resolves once no animation that ends within `limitMs` is running and no element
 * in view has moved or changed size for `stillMs`, or after `limitMs`. It declares no named inner
 * function: tsx wraps those in a helper that the page does not have.
 */
async function untilPageHoldsStill(args: {
  readonly stillMs: number;
  readonly limitMs: number;
}): Promise<void> {
  const page = globalThis as unknown as PageGlobals;
  const start = performance.now();
  let movedAt = start;
  // Every element seen so far, so one that a spinner covers and uncovers does not count as new.
  const boxes = new Map<PageElement, string>();
  while (performance.now() - start < args.limitMs) {
    // A hidden tab gets no animation frames, so a timer stands in for them.
    await new Promise<void>((resolve) => {
      page.requestAnimationFrame(() => resolve());
      setTimeout(resolve, 100);
    });
    let finishing = false;
    const endless: PageElement[] = [];
    for (const { playState, effect } of page.document.getAnimations()) {
      if (playState !== "running" || effect === null) continue;
      const { endTime } = effect.getComputedTiming();
      if (endTime <= args.limitMs) finishing = true;
      // A spinner or marquee always moves, so its boxes say nothing about the rest of the page.
      if (
        endTime === Infinity &&
        effect.target !== null &&
        effect.pseudoElement === null &&
        /"(transform|translate|rotate|scale|left|right|top|bottom|width|height|margin)/.test(
          JSON.stringify(effect.getKeyframes()),
        )
      ) {
        endless.push(effect.target);
      }
    }
    const firstLook = boxes.size === 0;
    let moved = false;
    // Points 48 px apart, the size of a touch target, so a menu of any use has some on it.
    for (let y = 24; y < page.innerHeight; y += 48) {
      for (let x = 24; x < page.innerWidth; x += 48) {
        let hit = page.document.elementFromPoint(x, y);
        let inner = hit?.shadowRoot?.elementFromPoint(x, y);
        while (inner && inner !== hit) {
          hit = inner;
          inner = hit.shadowRoot?.elementFromPoint(x, y);
        }
        if (hit === null || endless.some((target) => target.contains(hit))) continue;
        const { x: left, y: top, width, height } = hit.getBoundingClientRect();
        const box = `${left},${top},${width},${height}`;
        if (boxes.get(hit) !== box) moved = true;
        boxes.set(hit, box);
      }
    }
    const now = performance.now();
    if (moved && !firstLook) movedAt = now;
    if (!firstLook && !finishing && now - movedAt >= args.stillMs) return;
  }
}

/**
 * Wait until the page has held still for `stillMs`, and at most SETTLE_LIMIT_MS. A page that cannot
 * answer, because the action navigated away from it or its script is busy, is given `stillMs` or the
 * limit and then photographed as it is.
 */
export async function waitForSettledPage(
  activePage: () => Page,
  stillMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const done = new AbortController();
  const limit = abortableSleep(
    SETTLE_LIMIT_MS,
    signal === undefined ? done.signal : AbortSignal.any([signal, done.signal]),
  );
  const still = Promise.resolve()
    .then(() => activePage().evaluate(untilPageHoldsStill, { stillMs, limitMs: SETTLE_LIMIT_MS }))
    .catch(() => {});
  try {
    await Promise.race([limit, Promise.all([still, abortableSleep(stillMs, signal)])]);
  } finally {
    done.abort();
  }
}
