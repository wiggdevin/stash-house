import type { PageLike } from "@stash/maker/export";
import { settlePage } from "./settle";

/** Most lines one view carries, so a broken page does not fill the reply. */
const MOTION_OFF_MAX = 8;
/** Most pairs of words compared, so a page with thousands in one place does not hold the view up. */
const PAIRS_MAX = 2_000_000;
/** Longest the check looks at a page. The sheet before it may have taken half the time one render has. */
const TIME_MAX_MS = 2000;
/** Longest the whole check is waited for, also on a page that no longer answers and so cannot watch its own time. */
const WAIT_MAX_MS = 4000;
/** Said whenever the check fails or stops early, so that a page it did not finish never passes for a clean one. */
export const MOTION_OFF_UNFINISHED = "The motion-off check could not be finished, so there may be problems it does not name.";

/**
 * What a visitor who turned motion off cannot read on this page: words that lie on other words, and words whose box
 * has closed over them. Scenes that take turns on one screen all show at once with motion off, so this is where they pile up.
 */
export async function motionOffProblems(page: PageLike, timeMax = TIME_MAX_MS, waitMax = WAIT_MAX_MS): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  // the race also takes in a check that fails after it was given up on
  try { return await Promise.race([check(page, timeMax), new Promise<string[]>((done) => { timer = setTimeout(done, waitMax, [MOTION_OFF_UNFINISHED]); })]); }
  finally { clearTimeout(timer); }
}

async function check(page: PageLike, timeMax: number): Promise<string[]> {
  if (!page.evaluate || !page.emulateMedia) return [];
  await page.emulateMedia({ reducedMotion: "reduce" });
  try {
    // Turning motion off can start a transition of its own. What counts is where it leads.
    await settlePage(page, 0);
    const { lines, more, unfinished } = (await page.evaluate(({ most, pairsMax, timeMax }: { most: number; pairsMax: number; timeMax: number }) => {
      const until = performance.now() + timeMax;
      let late = false;
      const timeUp = () => (late ||= performance.now() >= until);
      const short = (t: string) => (t.length > 40 ? `${t.slice(0, 40)}…` : t);
      type Word = { n: number; id: number; text: string; bar: boolean; left: number; top: number; right: number; bottom: number };
      const words = new Map<string, Word>(), ids = new Map<string, number>(), over = new Set<string>(), shown: { el: Element; text: string }[] = [], lost = new Map<Element, Set<string>>();
      // An element set to `contents` has no box: it clips nothing, sticks nowhere and is never seen itself. Its words are in the box around it.
      const boxed = (p: Element | null) => { while (p && getComputedStyle(p).display === "contents") p = p.parentElement; return p; };
      // Absolute and fixed words are clipped by what they are placed against, whatever other boxes stand around them.
      const outer = (p: Element) => boxed(/absolute|fixed/.test(getComputedStyle(p).position) ? (p as HTMLElement).offsetParent : p.parentElement);
      // Whether something sits in a bar that stays on screen: fixed there, or a sticky header or menu. Scene stages, cards and sections stick too, and are not bars, even with a header inside.
      const bars = new Map<Element, boolean>();
      const inBar = (p: Element | null): boolean => {
        if (!p) return false;
        const known = bars.get(p);
        if (known !== undefined) return known;
        const { position } = getComputedStyle(p);
        const bar = position === "fixed" ? !(p as HTMLElement).offsetParent // in a moved box it goes with the page
          : position === "sticky" && !p.matches(".sc-stage,article,section,main") && Boolean(p.closest("header,nav") ?? p.querySelector("header,nav"));
        bars.set(p, bar || inBar(boxed(p.parentElement)));
        return bars.get(p)!;
      };
      const pen = document.createElement("canvas").getContext("2d");
      // A line's box is taller than its letters, so the lines of a tight heading have boxes that overlap while no letter touches.
      // Measured once for all lines of a text, and on its beginning, because a long one can have thousands of lines.
      const ink = (text: string, style: CSSStyleDeclaration) => {
        if (!pen || style.writingMode !== "horizontal-tb") return (r: DOMRect) => r;
        // the short form is empty when the font has settings it cannot hold, such as tabular-nums
        pen.font = style.font || `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const some = text.slice(0, 200), m = pen.measureText(style.textTransform === "uppercase" ? some.toUpperCase() : some), tall = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent;
        const above = Math.max(0, m.fontBoundingBoxAscent - m.actualBoundingBoxAscent) / tall, below = Math.max(0, m.fontBoundingBoxDescent - m.actualBoundingBoxDescent) / tall;
        return (r: DOMRect) => (above + below < 1 ? new DOMRect(r.left, r.top + above * r.height, r.width, (1 - above - below) * r.height) : r);
      };
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(), n = 0; node && !timeUp(); node = walk.nextNode(), n++) {
        const own = node.parentElement, text = (node.nodeValue ?? "").replace(/\s+/g, " ").trim();
        if (!text || !own || own.closest("script,style,[popover],.ios-icon")) continue;
        const el = boxed(own), style = getComputedStyle(own);
        if (!el || style.visibility !== "visible" || !el.checkVisibility({ opacityProperty: true })) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const view = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
        const inHeight = (r: DOMRect) => Math.min(r.bottom, view.bottom) - Math.max(r.top, view.top) > r.height * 0.4;
        const inWidth = (r: DOMRect) => Math.min(r.right, view.right) - Math.max(r.left, view.left) > r.width * 0.2;
        let rects = Array.from(range.getClientRects()).filter((r) => r.width > 2 && r.height > 2);
        if (rects.length) rects = rects.map(ink(text, style));
        for (let p: Element | null = el; p && p !== document.body && rects.length; p = outer(p)) {
          const { overflowX, overflowY } = getComputedStyle(p), b = p.getBoundingClientRect();
          if (overflowX === "visible" && overflowY === "visible") continue;
          if (b.width < 3 && b.height < 3) rects = []; // words kept for screen readers only
          else {
            if (overflowX !== "visible") { view.left = Math.max(view.left, b.left); view.right = Math.min(view.right, b.right); }
            if (overflowY !== "visible") { view.top = Math.max(view.top, b.top); view.bottom = Math.min(view.bottom, b.bottom); }
            // out of view in a box that scrolls that way is not lost: a visitor scrolls to it
            const reached = rects.some((r) => (inHeight(r) || /auto|scroll/.test(overflowY)) && (inWidth(r) || /auto|scroll/.test(overflowX)));
            rects = rects.filter((r) => inHeight(r) && inWidth(r));
            if (!rects.length && !reached) lost.set(p, (lost.get(p) ?? new Set()).add(text));
          }
        }
        if (rects.length) shown.push({ el, text });
        const id = ids.get(text) ?? ids.size;
        ids.set(text, id);
        for (const r of rects) {
          const word = { n, id, text, bar: inBar(el), left: Math.max(r.left, view.left), top: Math.max(r.top, view.top), right: Math.min(r.right, view.right), bottom: Math.min(r.bottom, view.bottom) };
          const key = [id, word.left, word.top, word.right, word.bottom].join("|");
          if (!words.has(key)) words.set(key, word);
        }
      }
      // Words that can be read elsewhere in the box that hides them are not lost: a button's second label waits below it for a hover.
      if (lost.size) for (const { el, text } of shown) { if (timeUp()) break; for (let p: Element | null = el; p; p = p.parentElement) lost.get(p)?.delete(text); }
      // stopped by now, there may be words it had yet to find in view
      const cut = new Set(late ? [] : [...lost.values()].flatMap((texts) => Array.from(texts, (t) => `With motion off, "${short(t)}" is cut away and cannot be seen.`)));
      // From the top down, each word against those that begin before it ends, until there is more to say than fits.
      const down = [...words.values()].sort((a, b) => a.top - b.top);
      let pairs = 0;
      for (let i = 0; i < down.length && over.size <= most && pairs < pairsMax && !timeUp(); i++) {
        const a = down[i]!;
        for (let k = i + 1; k < down.length && down[k]!.top < a.bottom && over.size <= most && pairs < pairsMax; k++, pairs++) {
          const b = down[k]!, low = Math.min(a.bottom - a.top, b.bottom - b.top);
          if (a.n === b.n || Math.min(a.right, b.right) - Math.max(a.left, b.left) <= 4 || Math.min(a.bottom, b.bottom) - b.top <= low * 0.3) continue;
          // a bar passes over the page with motion on as well
          if (a.bar !== b.bar) continue;
          // the same words almost in the same place are a glow or a shadow
          if (a.id === b.id && (["left", "top", "right", "bottom"] as const).every((side) => Math.abs(a[side] - b[side]) < low * 0.2)) continue;
          const [first, second] = a.n < b.n ? [a, b] : [b, a];
          over.add(`With motion off, "${short(first.text)}" lies on "${short(second.text)}".`);
        }
      }
      const all = [...over, ...cut];
      return { lines: all.slice(0, most), more: all.length > most, unfinished: late || pairs >= pairsMax };
    }, { most: MOTION_OFF_MAX, pairsMax: PAIRS_MAX, timeMax })) as { lines: string[]; more: boolean; unfinished: boolean };
    return [...lines, ...(more ? ["And more like these."] : []), ...(unfinished ? [MOTION_OFF_UNFINISHED] : [])];
  } finally { await page.emulateMedia({ reducedMotion: null }); }
}
