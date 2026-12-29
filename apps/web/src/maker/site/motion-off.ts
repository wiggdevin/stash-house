import type { PageLike } from "@stash/maker/export";

/** Most lines one view carries, so a broken page does not fill the reply. */
const MOTION_OFF_MAX = 8;

/**
 * What a visitor who turned motion off cannot read on this page: words that lie on other words, and words whose box
 * has closed over them. Scenes that take turns on one screen all show at once with motion off, so this is where they pile up.
 */
export async function motionOffProblems(page: PageLike): Promise<string[]> {
  if (!page.evaluate || !page.emulateMedia) return [];
  await page.emulateMedia({ reducedMotion: "reduce" });
  try {
    const found = (await page.evaluate(async () => {
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      const label = (el: Element) => { const t = (el.textContent ?? "").replace(/\s+/g, " ").trim(); return t.length > 40 ? `${t.slice(0, 40)}…` : t; };
      const words: { el: Element; rects: DOMRect[] }[] = [], over: [string, string][] = [], cut: string[] = [];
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
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const el = n.parentElement;
        if (!n.nodeValue?.trim() || !el || el.closest("script,style,[popover],.ios-icon") || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        const style = getComputedStyle(el);
        let rects = Array.from(range.getClientRects()).filter((r) => r.width > 2 && r.height > 2).map((r) => ink(r, n.nodeValue!.trim(), style));
        for (let p: Element | null = el; p && p !== document.body && rects.length; p = p.parentElement) {
          const flow = getComputedStyle(p).overflowX + getComputedStyle(p).overflowY, b = p.getBoundingClientRect();
          if (flow === "visiblevisible" || /auto|scroll/.test(flow)) continue;
          if (b.width < 3 && b.height < 3) rects = []; // words kept for screen readers only
          else {
            rects = rects.filter((r) => Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top) > r.height * 0.4 && Math.min(r.right, b.right) - Math.max(r.left, b.left) > r.width * 0.2);
            if (!rects.length) cut.push(label(el));
          }
        }
        if (rects.length) words.push({ el, rects });
      }
      words.forEach((a, i) => words.slice(i + 1).forEach((b) => {
        if (a.el.contains(b.el) || b.el.contains(a.el)) return;
        const hit = a.rects.some((r) => b.rects.some((s) => Math.min(r.right, s.right) - Math.max(r.left, s.left) > 4 && Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top) > Math.min(r.height, s.height) * 0.3));
        if (hit) over.push([label(a.el), label(b.el)]);
      }));
      return { over, cut };
    }, undefined)) as { over: [string, string][]; cut: string[] };
    const lines = [...new Set([...found.over.map(([a, b]) => `With motion off, "${a}" lies on "${b}".`), ...found.cut.map((t) => `With motion off, "${t}" is cut away and cannot be seen.`)])];
    return lines.length > MOTION_OFF_MAX ? [...lines.slice(0, MOTION_OFF_MAX), `And ${lines.length - MOTION_OFF_MAX} more like these.`] : lines;
  } finally { await page.emulateMedia({ reducedMotion: null }); }
}
