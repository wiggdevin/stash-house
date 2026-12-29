import { ExportLimitError, type PageLike } from "@stash/maker/export";
import type { SiteFrameView } from "@stash/schema";
import { finishEntrances, settlePage } from "./settle";

export type SiteFacts = { viewport: number; scrollWidth: number; overflow?: string; progress: number | null; travel: number | null; note?: string; counts: string[];
  /** Whole-page sheet: how many stops the page has, the ones pictured when only some were asked for (in picture order), page height in screens, and stops that are mostly empty. */
  stops?: number; shownStops?: number[]; screensTall?: number; empty?: { stop: number; percent: number }[];
  /** Whole-page sheet: words that overlap or vanish for a visitor who turned motion off. */
  motionOff?: string[] };

const NO_ACT = "no active scroll act at this index";

/** Scrolls to the scene asked for, or stays at the top, lets the page come to rest and only then measures it. */
export async function positionSite(page: PageLike, view: SiteFrameView): Promise<SiteFacts> {
  if (!page.evaluate) throw new ExportLimitError("site inspection unavailable");
  // An entrance that grows something moves every scene below it, so it has to be over before the place is worked out.
  if (view.act !== undefined) await finishEntrances(page);
  const place = (await page.evaluate(async ({ act, progress }: SiteFrameView) => {
    await document.fonts.ready;
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    const el = document.querySelectorAll<HTMLElement>("[data-sc-act]")[act ?? 0], box = el?.getBoundingClientRect(), flow = el?.dataset.scAct === "flow";
    const travel = box ? (flow ? box.height + innerHeight : Math.max(box.height - innerHeight, 1)) : null;
    let target = scrollY;
    if (act !== undefined && progress !== undefined) {
      if (!box || travel === null) return null;
      target = scrollY + box.top - (flow ? innerHeight : 0) + travel * progress;
      scrollTo({ top: target, behavior: "instant" });
    }
    const clips = Array.from(el?.querySelectorAll<HTMLVideoElement>("video[data-sc-scrub]") ?? []);
    for (let i = 0, stable = 0, previous = ""; i < 120 && stable < 4; i++) {
      await new Promise(requestAnimationFrame);
      const times = clips.map((v) => v.currentTime).join(",");
      stable = times === previous && clips.every((v) => !v.seeking && (v.readyState >= 2 || v.error)) ? stable + 1 : 0;
      previous = times;
    }
    return { travel, target };
  }, view)) as { travel: number | null; target: number } | null;
  if (!place) throw new ExportLimitError(NO_ACT);
  await settlePage(page);
  const facts = (await page.evaluate(({ act, progress, travel, target }: SiteFrameView & { travel: number | null; target: number }) => {
    const el = document.querySelectorAll<HTMLElement>("[data-sc-act]")[act ?? 0];
    const value = el?.style.getPropertyValue("--sc-p"), measured = value ? Number(value) : null;
    // Where the scene is now, against where the runtime noted it when the page loaded.
    const box = el?.getBoundingClientRect(), above = el?.dataset.scAct === "flow" ? innerHeight : 0;
    const here = box ? (above - box.top) / (above ? box.height + innerHeight : Math.max(box.height - innerHeight, 1)) : null;
    const note = progress !== undefined && measured !== null && Math.abs(measured - progress) > 0.02
      ? travel === 1 ? "This act has no travel. Use a span of 1.5 or more."
        : target < 0 ? "Scroll clamped at the top of the page."
        : target > document.documentElement.scrollHeight - innerHeight ? "Scroll clamped at the bottom of the page."
        : Number(el?.dataset.scDwell) > 0 ? "Dwell remaps raw progress."
        : here !== null && Math.abs(here - progress) <= 0.02 ? "Something above or in this scene changed height after the page loaded, so the scene runs out of step, for visitors too. Let it move or fade in without changing height."
        : travel && 1 / travel > 0.02 ? "Scroll rounded to a whole pixel."
        : "The scene did not hold the requested position."
      : undefined;
    const scrollWidth = document.documentElement.scrollWidth;
    return {
      viewport: innerWidth, scrollWidth, ...(scrollWidth > innerWidth ? { overflow: `index overflows ${innerWidth} by ${scrollWidth - innerWidth} px` } : {}),
      progress: measured, travel, ...(note ? { note } : {}), counts: Array.from(el?.querySelectorAll("[data-sc-count]") ?? [], (n) => n.textContent ?? ""),
    };
  }, { ...view, ...place })) as SiteFacts;
  if (view.act !== undefined && facts.progress === null) throw new ExportLimitError(NO_ACT);
  return facts;
}
