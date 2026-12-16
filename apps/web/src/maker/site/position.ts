import { ExportLimitError, type PageLike } from "@stash/maker/export";
import type { SiteFrameView } from "@stash/schema";

export type SiteFacts = {
  viewport: number;
  scrollWidth: number;
  overflow?: string;
  progress: number | null;
  travel: number | null;
  note?: string;
  counts: string[];
};

/** Only evaluated on a verified revision in the export browser. Report measured progress even at a clamped endpoint. */
export async function positionSite(page: PageLike, view: SiteFrameView): Promise<SiteFacts> {
  if (!page.evaluate) throw new ExportLimitError("site inspection unavailable");
  const facts = (await page.evaluate(async ({ act, progress }: SiteFrameView) => {
    await document.fonts.ready;
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    const el = document.querySelectorAll<HTMLElement>("[data-sc-act]")[act ?? 0];
    const box = el?.getBoundingClientRect();
    const flow = el?.dataset.scAct === "flow";
    const travel = box ? (flow ? box.height + innerHeight : Math.max(box.height - innerHeight, 1)) : null;
    let target = scrollY;
    if (act !== undefined && progress !== undefined) {
      if (!box || travel === null) return null;
      target = scrollY + box.top - (flow ? innerHeight : 0) + travel * progress;
      scrollTo({ top: target, behavior: "instant" });
    }
    // Let ScrollCraft read the new geometry, update cues and finish any pending scrub seek.
    const clips = Array.from(el?.querySelectorAll<HTMLVideoElement>("video[data-sc-scrub]") ?? []);
    let stable = 0;
    let previous = "";
    for (let i = 0; i < 120 && stable < 4; i++) {
      await new Promise(requestAnimationFrame);
      const times = clips.map((v) => v.currentTime).join(",");
      stable = times === previous && clips.every((v) => !v.seeking && (v.readyState >= 2 || v.error)) ? stable + 1 : 0;
      previous = times;
    }
    const value = el?.style.getPropertyValue("--sc-p");
    const measured = value ? Number(value) : null;
    let note: string | undefined;
    if (progress !== undefined && measured !== null && Math.abs(measured - progress) > 0.02) {
      if (travel === 1) note = "This act has no travel. Use a span of 1.5 or more.";
      else if (target < 0) note = "Scroll clamped at the top of the page.";
      else if (target > document.documentElement.scrollHeight - innerHeight) note = "Scroll clamped at the bottom of the page.";
      else note = Number(el?.dataset.scDwell) > 0 ? "Dwell remaps raw progress." : "Scroll rounded to a whole pixel.";
    }
    const scrollWidth = document.documentElement.scrollWidth;
    return {
      viewport: innerWidth,
      scrollWidth,
      ...(scrollWidth > innerWidth ? { overflow: `index overflows ${innerWidth} by ${scrollWidth - innerWidth} px` } : {}),
      progress: measured,
      travel,
      ...(note ? { note } : {}),
      counts: Array.from(el?.querySelectorAll("[data-sc-count]") ?? [], (n) => n.textContent ?? ""),
    };
  }, view)) as SiteFacts | null;
  if (!facts || (view.act !== undefined && facts.progress === null))
    throw new ExportLimitError("no active scroll act at this index");
  return facts;
}
