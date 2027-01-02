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
 * take 200 to 500 ms; motion that lasts longer, such as a carousel a script moves, may never end.
 */
export const SETTLE_LIMIT_MS = 1_000;

interface PageAnimation {
  readonly playState: string;
  readonly effect: {
    getComputedTiming(): { readonly endTime: number };
    getKeyframes(): readonly object[];
  } | null;
}

interface PageElement {
  readonly shadowRoot: { elementFromPoint(x: number, y: number): PageElement | null } | null;
  readonly assignedSlot: PageElement | null;
  readonly parentElement: PageElement | null;
  getRootNode(): { readonly host?: PageElement };
  getAnimations(): readonly PageAnimation[];
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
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
  const boxes = new Map<PageElement, string>();
  let lookedAt = start;
  let quietMs = 0;
  for (let look = 0; performance.now() - start < args.limitMs; look += 1) {
    // A hidden tab gets no animation frames, so a timer stands in for them.
    await new Promise<void>((resolve) => {
      page.requestAnimationFrame(() => resolve());
      setTimeout(resolve, 100);
    });
    let moving = page.document
      .getAnimations()
      .some(
        ({ playState, effect }) =>
          playState === "running" &&
          effect !== null &&
          effect.getComputedTiming().endTime <= args.limitMs,
      );
    // Points 48 px apart, the size of a touch target, or about 200 of them on a larger screen, where
    // each look at a long page would otherwise take time from the page itself.
    const step = Math.max(48, Math.sqrt((page.innerWidth * page.innerHeight) / 200));
    for (let y = step / 2; y < page.innerHeight; y += step) {
      for (let x = step / 2; x < page.innerWidth; x += step) {
        let hit = page.document.elementFromPoint(x, y);
        let inner = hit?.shadowRoot?.elementFromPoint(x, y);
        while (inner && inner !== hit) {
          hit = inner;
          inner = hit.shadowRoot?.elementFromPoint(x, y);
        }
        if (hit === null) continue;
        const { x: left, y: top, width, height } = hit.getBoundingClientRect();
        const box = `${left},${top},${width},${height}`;
        const changed = boxes.get(hit) !== box;
        boxes.set(hit, box);
        if (!changed || moving || look === 0) continue;
        // A spinner or marquee always moves, so its boxes say nothing about the rest of the page.
        let endless = false;
        let node: PageElement | null = hit;
        while (node !== null && !endless) {
          endless = node
            .getAnimations()
            .some(
              ({ playState, effect }) =>
                playState === "running" &&
                effect?.getComputedTiming().endTime === Infinity &&
                /"(transform|translate|rotate|scale|left|right|top|bottom|width|height|margin)/.test(
                  JSON.stringify(effect.getKeyframes()),
                ),
            );
          node = node.assignedSlot ?? node.parentElement ?? node.getRootNode().host ?? null;
        }
        moving = !endless;
      }
    }
    // One look counts for little more than a frame: a page busy rendering what it is about to slide
    // in shows nothing moving for as long as that takes.
    const now = performance.now();
    quietMs = moving ? 0 : quietMs + Math.min(now - lookedAt, 20);
    lookedAt = now;
    if (look > 0 && quietMs >= args.stillMs) return;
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
