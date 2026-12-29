import type { PageLike } from "@stash/maker/export";
import { settlePage } from "./settle";

/** Most lines one view carries, so a broken page does not fill the reply. */
const MOTION_OFF_MAX = 8;
/** Most pairs of words compared, so a page with thousands in one place does not hold the view up. */
const PAIRS_MAX = 2_000_000;

/**
 * What a visitor who turned motion off cannot read on this page: words that lie on other words, and words whose box
 * has closed over them. Scenes that take turns on one screen all show at once with motion off, so this is where they pile up.
 */
export async function motionOffProblems(page: PageLike): Promise<string[]> {
  if (!page.evaluate || !page.emulateMedia) return [];
  await page.emulateMedia({ reducedMotion: "reduce" });
  try {
    // Turning motion off can start a transition of its own. What counts is where it leads.
    await settlePage(page, 0);
    const { lines, more } = (await page.evaluate(({ most, pairsMax }: { most: number; pairsMax: number }) => {
      const short = (t: string) => (t.length > 40 ? `${t.slice(0, 40)}…` : t);
      type Word = { n: number; text: string; bar: boolean; left: number; top: number; right: number; bottom: number };
      const words = new Map<string, Word>(), over = new Set<string>(), shown: { el: Element; text: string }[] = [], lost = new Map<Element, Set<string>>();
      // Absolute and fixed words are clipped by what they are placed against, whatever other boxes stand around them.
      const outer = (p: Element) => (/absolute|fixed/.test(getComputedStyle(p).position) ? (p as HTMLElement).offsetParent ?? null : p.parentElement);
      // Whether something sits in a bar that stays on screen: fixed there, or a sticky header or menu. Scene stages and stacked cards stick too, and are not bars.
      const bars = new Map<Element, boolean>();
      const inBar = (p: Element | null): boolean => {
        if (!p) return false;
        const known = bars.get(p);
        if (known !== undefined) return known;
        const { position } = getComputedStyle(p);
        const bar = position === "fixed" ? !(p as HTMLElement).offsetParent // in a moved box it goes with the page
          : position === "sticky" && !p.matches(".sc-stage") && Boolean(p.closest("header,nav") ?? p.querySelector("header,nav"));
        bars.set(p, bar || inBar(p.parentElement));
        return bars.get(p)!;
      };
      const pen = document.createElement("canvas").getContext("2d");
      // A line's box is taller than its letters, so the lines of a tight heading have boxes that overlap while no letter touches.
      const ink = (r: DOMRect, text: string, style: CSSStyleDeclaration) => {
        if (!pen || style.writingMode !== "horizontal-tb") return r;
        pen.font = style.font;
        const m = pen.measureText(style.textTransform === "uppercase" ? text.toUpperCase() : text), scale = r.height / (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent);
        const top = r.top + Math.max(0, m.fontBoundingBoxAscent - m.actualBoundingBoxAscent) * scale, bottom = r.bottom - Math.max(0, m.fontBoundingBoxDescent - m.actualBoundingBoxDescent) * scale;
        return bottom > top ? new DOMRect(r.left, top, r.width, bottom - top) : r;
      };
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(), n = 0; node; node = walk.nextNode(), n++) {
        const el = node.parentElement, text = (node.nodeValue ?? "").replace(/\s+/g, " ").trim();
        if (!text || !el || el.closest("script,style,[popover],.ios-icon") || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const style = getComputedStyle(el), view = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
        let rects = Array.from(range.getClientRects()).filter((r) => r.width > 2 && r.height > 2).map((r) => ink(r, text, style));
        for (let p: Element | null = el; p && p !== document.body && rects.length; p = outer(p)) {
          const { overflowX, overflowY } = getComputedStyle(p), b = p.getBoundingClientRect();
          if (overflowX === "visible" && overflowY === "visible") continue;
          if (b.width < 3 && b.height < 3) rects = []; // words kept for screen readers only
          else {
            if (overflowX !== "visible") { view.left = Math.max(view.left, b.left); view.right = Math.min(view.right, b.right); }
            if (overflowY !== "visible") { view.top = Math.max(view.top, b.top); view.bottom = Math.min(view.bottom, b.bottom); }
            rects = rects.filter((r) => Math.min(r.bottom, view.bottom) - Math.max(r.top, view.top) > r.height * 0.4 && Math.min(r.right, view.right) - Math.max(r.left, view.left) > r.width * 0.2);
            // out of view in a box that scrolls is not lost: a visitor scrolls to it
            if (!rects.length && !/auto|scroll/.test(overflowX + overflowY)) lost.set(p, (lost.get(p) ?? new Set()).add(text));
          }
        }
        if (rects.length) shown.push({ el, text });
        for (const r of rects) {
          const word = { n, text, bar: inBar(el), left: Math.max(r.left, view.left), top: Math.max(r.top, view.top), right: Math.min(r.right, view.right), bottom: Math.min(r.bottom, view.bottom) };
          const key = [text, word.left, word.top, word.right, word.bottom].join("|");
          if (!words.has(key)) words.set(key, word);
        }
      }
      // Words that can be read elsewhere in the box that hides them are not lost: a button's second label waits below it for a hover.
      if (lost.size) for (const { el, text } of shown) for (let p: Element | null = el; p; p = p.parentElement) lost.get(p)?.delete(text);
      const cut = new Set([...lost.values()].flatMap((texts) => Array.from(texts, (t) => `With motion off, "${short(t)}" is cut away and cannot be seen.`)));
      // From the top down, each word against those that begin before it ends, until there is more to say than fits.
      const down = [...words.values()].sort((a, b) => a.top - b.top);
      let pairs = 0;
      for (let i = 0; i < down.length && over.size <= most && pairs < pairsMax; i++) {
        const a = down[i]!;
        for (let k = i + 1; k < down.length && down[k]!.top < a.bottom && over.size <= most && pairs < pairsMax; k++, pairs++) {
          const b = down[k]!, low = Math.min(a.bottom - a.top, b.bottom - b.top);
          if (a.n === b.n || Math.min(a.right, b.right) - Math.max(a.left, b.left) <= 4 || Math.min(a.bottom, b.bottom) - b.top <= low * 0.3) continue;
          // a bar passes over the page with motion on as well
          if (a.bar !== b.bar) continue;
          // the same words almost in the same place are a glow or a shadow
          if (a.text === b.text && (["left", "top", "right", "bottom"] as const).every((side) => Math.abs(a[side] - b[side]) < low * 0.2)) continue;
          const [first, second] = a.n < b.n ? [a, b] : [b, a];
          over.add(`With motion off, "${short(first.text)}" lies on "${short(second.text)}".`);
        }
      }
      const all = [...over, ...cut];
      return { lines: all.slice(0, most), more: all.length > most || pairs >= pairsMax };
    }, { most: MOTION_OFF_MAX, pairsMax: PAIRS_MAX })) as { lines: string[]; more: boolean };
    return more && lines.length ? [...lines, "And more like these."] : lines;
  } finally { await page.emulateMedia({ reducedMotion: null }); }
}
