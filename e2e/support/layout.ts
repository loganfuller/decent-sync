import { type Locator, type Page, expect } from "@playwright/test";

// Where elements are on the page, measured against each other (#635).

/** An element's box as Playwright's `boundingBox()` gives it for an element in the page's main frame: in CSS pixels, from the viewport's top left corner. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Each element's box, all of them measured in one layout, for checks that
 * compare where one element is with where another is. Each `boundingBox()`
 * is a trip to the browser of its own, and the page may scroll or reflow
 * between two of them, moving whatever is measured second.
 * Each locator must match one element, and is waited for until it does.
 * Main frame only: inside an iframe, `getBoundingClientRect()` is from that
 * frame's corner, so the box would be off by where the frame is.
 * As with `boundingBox()`, an element that isn't laid out, as one hidden by
 * `display: none` or no longer on the page, has no box: null.
 */
export async function boxes<T extends Locator[]>(...elements: T): Promise<{ [K in keyof T]: Box | null }> {
  const [first] = elements;
  if (!first) return [] as { [K in keyof T]: Box | null };
  const handles = await Promise.all(elements.map((element) => element.elementHandle()));
  try {
    const measured = await first.page().evaluate(
      (all) =>
        all.map((element) => {
          if (!element.isConnected || element.getClientRects().length === 0) return null;
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height };
        }),
      handles,
    );
    return measured as { [K in keyof T]: Box | null };
  } finally {
    await Promise.all(handles.map((handle) => handle.dispose()));
  }
}

/** That nothing on the page is wider than the screen, `width` CSS pixels wide, so the page doesn't scroll sideways. */
export async function expectFits(page: Page, width: number) {
  const measured = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  expect(measured, `${new URL(page.url()).pathname} fits the screen`).toEqual({ scrollWidth: width, clientWidth: width });
}

/** Contrasts measured by WCAG's formula, each as a ratio of 1 to 21. */
export interface Contrasts {
  /** The element's text against its ground: every background behind it, its own included. */
  text: number;
  /** The element's own background against what is behind it, as a chosen segment's fill against its control's track. */
  fill: number;
  /** The element's border, drawn over its own background, against what is behind it. */
  border: number;
}

/**
 * The contrast of an element's text against what is behind it, by WCAG's formula, as the browser computed both, once
 * the colours have settled: a badge fades from one theme's colours to the other's, and is neither's on the way.
 */
export async function textContrast(element: Locator): Promise<number> {
  return (await contrasts(element)).text;
}

/**
 * How an element stands out from what is behind it, once the colours have settled: its text against its ground, and
 * its fill and its border against its parent's ground, as a non-text element's edge needs 3:1 (WCAG 1.4.11). The
 * border is its top edge's, as the browser computed it.
 */
export async function contrasts(element: Locator): Promise<Contrasts> {
  return element.evaluate(async (node) => {
    // A transition can start, or start again, while another is awaited, so look again until none is running.
    for (let pass = 0; pass < 5; pass++) {
      const running: Animation[] = [];
      for (let at: Element | null = node; at; at = at.parentElement) {
        running.push(...at.getAnimations().filter((each) => each instanceof CSSTransition && each.playState === "running"));
      }
      if (running.length === 0) break;
      await Promise.all(running.map((each) => each.finished.catch(() => undefined)));
    }
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    /** The luminance of the colours given, each painted over the ones before it on white. */
    const luminance = (layers: string[]) => {
      context.clearRect(0, 0, 1, 1);
      for (const each of ["#fff", ...layers]) {
        context.fillStyle = each;
        context.fillRect(0, 0, 1, 1);
      }
      const [red, green, blue] = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map((channel) => {
        const value = channel / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
    };
    const ratio = (one: number, other: number) => (Math.max(one, other) + 0.05) / (Math.min(one, other) + 0.05);
    // Its ground is every background behind it, the page's, a card's and its own, each drawn over the one under it, as a chip's may be see-through.
    const behind: string[] = [];
    for (let at: Element | null = node.parentElement; at; at = at.parentElement) behind.unshift(getComputedStyle(at).backgroundColor);
    const style = getComputedStyle(node);
    const grounds = [...behind, style.backgroundColor];
    const [parent, ground] = [luminance(behind), luminance(grounds)];
    return {
      text: ratio(luminance([...grounds, style.color]), ground),
      fill: ratio(ground, parent),
      border: style.borderTopStyle === "none" || style.borderTopWidth === "0px" ? 1 : ratio(luminance([...grounds, style.borderTopColor]), parent),
    };
  });
}
