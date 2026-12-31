// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { AGENT_TOOL_INPUTS } from "@stash/schema";
import type { ImageResult } from "@stash/agent/tools";
import { resolveFfmpeg } from "@stash/maker/clip";
import { type PageLike, resolveChromium } from "@stash/maker/export";
import type { SiteFacts } from "@/maker/site/position";
import { settlePage } from "@/maker/site/settle";
import { launchSiteBrowser } from "../../../../../packages/maker/test/site-browser";
import { getStore, MakeStore, setup, T, useFilm } from "./scroll-lab";
import { siteSave } from "@/library/server/export/make-save-payloads";
import { FileJournal } from "@/library/server/export/file-journal";

type Lab = ReturnType<typeof setup>;
async function look(f: Lab, site?: object) {
  const got = (await T.view_frame(f.ctx, AGENT_TOOL_INPUTS.view_frame.parse({ frameIds: [f.frameId], ...(site ? { site } : {}) }))) as ImageResult & { meta: { shown: { site?: SiteFacts }[]; skipped: unknown[] } };
  expect(got.meta.skipped).toEqual([]);
  return { jpeg: Buffer.from(got.images[0]!.data, "base64"), site: got.meta.shown[0]!.site };
}
/** How light a patch of the picture is, 0 black to 255 white. Places are shares of its width and height. */
async function light(picture: Buffer, x = 0.25, y = 0.25) {
  const { width, height } = await sharp(picture).metadata();
  const patch = await sharp(picture).extract({ left: Math.round(width! * x), top: Math.round(height! * y), width: 40, height: 40 }).greyscale().toBuffer();
  return (await sharp(patch).stats()).channels[0]!.mean;
}
/** Black once it has arrived, on a white page, so anything lighter is an entrance caught on its way. */
const slow = "bg-black starting:opacity-0 transition-opacity duration-[2400ms]";
const pin = (inside: string) => `<section data-sc-act="pin" data-sc-span="3"><div data-sc-stage class="sc-stage">${inside}</div></section>`;

describe.skipIf(!resolveChromium())("a site is pictured once it has come to rest", () => {
  it("shows a slow entrance arrived in the plain first picture", async () => {
    const f = setup();
    await f.write(`<div class="h-[1200px] ${slow}"></div>`);
    const { jpeg, site } = await look(f);
    expect([await light(jpeg) < 4, site]).toEqual([true, undefined]);
  }, 30_000);

  it("shows a slow entrance arrived in a scene at a scroll position", async () => {
    const f = setup();
    await f.write(pin(`<div class="absolute inset-0 ${slow}"></div>`));
    const { jpeg, site } = await look(f, { act: 0, progress: 0.5, width: 1440 });
    expect([await light(jpeg) < 4, site!.progress, site!.note]).toEqual([true, 0.5, undefined]);
  }, 30_000);

  it("shows a slow entrance arrived at the last stop of a whole-page sheet", async () => {
    const f = setup();
    await f.write(`<div class="h-[1700px] ${slow}"></div>`);
    const { jpeg, site } = await look(f, { width: 1440, whole: true });
    expect(site!.stops).toBe(2);
    // two stops lie one above the other
    expect([await light(jpeg, 0.25, 0.25) < 4, await light(jpeg, 0.25, 0.75) < 4]).toEqual([true, true]);
  }, 30_000);

  it("scrolls to where a scene is once an entrance above it has grown to its full height, and says the scene is out of step", async () => {
    const places: number[] = [];
    // Keyframes, not a starting style: in about one load in eighty on Linux the starting style did not play, so the
    // entrance was full height from the start and nothing was out of step.
    const f = setup({ atShot: async (tab) => places.push(await tab.evaluate(() => scrollY)), css: "@keyframes grow { from { height: 0 } }" });
    await f.write(`<div class="h-[1000px] animate-[grow_20s]"></div>${pin("<p>Scene</p>")}`);
    const { site } = await look(f, { act: 0, progress: 0.5, width: 1440 });
    // 1000 px above the scene, then half of the two screens it travels
    expect(places).toEqual([1900]);
    // The runtime still has the scene where it was before the entrance, for visitors too, so that is what gets reported.
    expect([site!.progress, site!.note]).toEqual([1, expect.stringContaining("changed height after the page loaded")]);
  }, 30_000);

  it("counts a page's stops once a revealed element has grown to its full height", async () => {
    const f = setup();
    // the runtime times only opacity and transform here, and without ! its rule would win and no height would move
    await f.write('<div data-sc-in class="h-[1700px] starting:h-0 transition-[height]! duration-[2400ms]!"></div>');
    expect((await look(f, { width: 1440, whole: true })).site).toMatchObject({ stops: 2, travel: 800 });
  }, 30_000);

  it("ends an entrance that only starts when another one ends", async () => {
    const colours: string[] = [];
    const f = setup({ atShot: async (tab) => colours.push(await tab.locator("i").evaluate((el) => getComputedStyle(el).color)) });
    // each level takes its colour from the one above and moves to it over its own 2.4 s
    const fade = "transition-colors duration-[2400ms]";
    await f.write(`<div class="text-[#0000ff] starting:text-[#ff0000] ${fade}"><p class="${fade}"><b class="${fade}"><i class="${fade}">Deep</i></b></p></div>`);
    await look(f);
    expect(colours).toEqual(["rgb(0, 0, 255)"]);
  }, 30_000);

  const row = (stagger: number) => `<ul data-sc-in data-sc-stagger="${stagger}">${Array.from({ length: 6 }, (_, i) => `<li>Row ${i + 1}</li>`).join("")}</ul>`;
  const rows = () => { const seen: string[][] = []; return { seen, f: setup({ atShot: async (tab) => seen.push(await tab.locator("li").evaluateAll((all) => all.map((el) => getComputedStyle(el).opacity))) }) }; };
  it("shows a staggered list complete", async () => {
    const { f, seen } = rows();
    await f.write(row(100));
    await look(f);
    expect(seen).toEqual([["1", "1", "1", "1", "1", "1"]]);
  }, 30_000);

  it("shows a staggered list complete when it takes longer than a picture waits", async () => {
    const { f, seen } = rows();
    await f.write(row(1500));
    await look(f);
    expect(seen).toEqual([["1", "1", "1", "1", "1", "1"]]);
  }, 30_000);

  it("waits for a number that counts up on arrival", async () => {
    const texts: (string | null)[] = [];
    const f = setup({ atShot: async (tab) => texts.push(await tab.locator("b").textContent()) });
    await f.write('<p>Bottles <b data-sc-count="0 4,200">4,200</b></p>');
    await look(f);
    expect(texts).toEqual(["4,200"]);
  }, 30_000);

  /** What the counters that have started say a moment after each picture, when a late tick would have shown. */
  const counters = () => { const seen: string[][] = []; return { seen, f: setup({ atShot: async (tab) => seen.push(await tab.evaluate(async () => {
    await new Promise((done) => setTimeout(done, 150));
    return Array.from(document.querySelectorAll("b")).filter((b) => { const { top } = b.getBoundingClientRect(); return top >= 0 && top < innerHeight * 0.85; }).map((b) => b.innerText); // as shown: settling replaces textContent
  })) }) }; };
  it("shows the end of a count that takes longer than a picture waits, written the way the runtime writes it", async () => {
    const { f, seen } = counters();
    await f.write('<p><b data-sc-count="0 4200" data-sc-count-ms="10000">4200</b> <b data-sc-count="0 12000" data-sc-count-ms="10000">12,000</b></p>');
    await look(f);
    expect(seen).toEqual([["4200", "12,000"]]);
  }, 30_000);

  it("shows every count at its end on a sheet whose waiting time runs out", async () => {
    const { f, seen } = counters();
    await f.write('<div class="h-[810px]"><b data-sc-count="0 4200">4200</b></div>'.repeat(5));
    expect((await look(f, { width: 1440, whole: true })).site!.stops).toBe(5);
    expect(seen.slice(0, 5)).toEqual(Array(5).fill(["4200"]));
  }, 30_000);

  it("pictures a page with a count the runtime itself cannot write", async () => {
    const { f, seen } = counters();
    // a number has 100 decimals at most, and the check on built pages lets more through
    await f.write(`<p><b data-sc-count="0 1.${"0".repeat(101)}">1.0</b></p>`);
    await look(f);
    expect(seen).toEqual([["1.0"]]);
  }, 30_000);

  it("leaves an animation that stands still be, ends the others, and always stops watching", async () => {
    const browser = await launchSiteBrowser();
    try {
      const page = await browser.newPage();
      await page.setContent('<style>@keyframes grow { from { width: 0 } } i { display: block; width: 9px; animation: grow 9s }</style><i></i><i></i>');
      await page.evaluate(() => { document.getAnimations()[0]!.playbackRate = 0; });
      await settlePage(page as unknown as PageLike);
      expect(await page.evaluate(() => Array.from(document.querySelectorAll("i"), (el) => el.offsetWidth))).toEqual([0, 9]);
      await page.evaluate(() => {
        const stop = IntersectionObserver.prototype.disconnect;
        IntersectionObserver.prototype.disconnect = function () { document.title = "stopped"; stop.call(this); };
        document.getAnimations = () => { throw new Error("odd page"); };
      });
      await expect(settlePage(page as unknown as PageLike)).rejects.toThrow("odd page");
      expect(await page.title()).toBe("stopped");
    } finally { await browser.close(); }
  }, 30_000);

  it("leaves a counter part-way through a scroll position where the scroll put it", async () => {
    const texts: (string | null)[] = [];
    const f = setup({ atShot: async (tab) => texts.push(await tab.locator("b").textContent()) });
    await f.write(pin('<b data-sc-count="0 100" data-sc-count-at="0 1" data-sc-count-linear>100</b>'));
    expect((await look(f, { act: 0, progress: 0.5, width: 1440 })).site!.counts).toEqual(["50"]);
    expect(texts).toEqual(["50"]);
  }, 30_000);

  it.skipIf(!resolveFfmpeg())("lets a playing film play on, without a jump or a pause", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-settle-"));
    try {
      execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=30:duration=20", "-pix_fmt", "yuv420p", "-c:v", "libx264", join(dir, "film.mp4")]);
      useFilm(readFileSync(join(dir, "film.mp4")));
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const films: { paused: boolean; stretches: number; from: number; at: number; later: number }[] = [];
    const f = setup({ atShot: async (tab) => films.push(await tab.locator("video").evaluate(async (v: HTMLVideoElement) => {
      const at = v.currentTime;
      await new Promise((done) => setTimeout(done, 300));
      return { paused: v.paused, stretches: v.played.length, from: v.played.start(0), at, later: v.currentTime };
    })) });
    await f.write(`<video autoplay muted loop playsinline src="stash:spin"></video><p class="${slow}">Arrives</p>`);
    try { await look(f); } finally { useFilm("fixture"); }
    // one unbroken stretch from the first frame: a jump would leave a second one
    expect(films).toEqual([{ paused: false, stretches: 1, from: 0, at: expect.any(Number), later: expect.any(Number) }]);
    expect(films[0]!.at).toBeLessThan(10);
    expect(films[0]!.later).toBeGreaterThan(films[0]!.at);
  }, 30_000);

  it("leaves an endless loop turning, and ends one that turns once", async () => {
    const loops: { state: string; moved: boolean }[][] = [];
    const f = setup({ atShot: async (tab) => loops.push(await tab.evaluate(async () => {
      const turning = document.getAnimations().filter((a) => a instanceof CSSAnimation), before = turning.map((a) => Number(a.currentTime));
      await new Promise((done) => setTimeout(done, 100));
      return turning.map((a, i) => ({ state: a.playState, moved: Number(a.currentTime) > before[i]! }));
    })) });
    await f.write(`<div class="size-20 bg-black animate-spin"></div><div class="size-20 bg-black animate-[spin_2.4s_linear_1]"></div>`);
    await look(f);
    expect(f.css()).toContain("spin 2.4s linear 1");
    // the one that turns once is over, so only the endless one is still listed
    expect(loops).toEqual([[{ state: "running", moved: true }]]);
  }, 30_000);

  const fromSide = '<div class="h-[1700px]"><div class="h-40 w-full bg-black starting:translate-x-[600px] transition-transform duration-[2400ms]"></div></div>';
  it("does not call a page too wide for something that has arrived from the side", async () => {
    const f = setup();
    await f.write(fromSide);
    expect((await look(f, { width: 1440 })).site).toMatchObject({ viewport: 1440, scrollWidth: 1440 });
  }, 30_000);

  it("does not call it too wide on a whole-page sheet either, when it arrives only once it is scrolled to", async () => {
    const widths: number[] = [];
    const f = setup({ atShot: async (tab) => widths.push(await tab.evaluate(() => document.documentElement.scrollWidth)) });
    await f.write('<div class="h-[1700px]"></div><div data-sc-in class="h-40 bg-black translate-x-[600px] [&.sc-in]:translate-x-0"></div>');
    expect((await look(f, { width: 1440, whole: true })).site).toMatchObject({ viewport: 1440, scrollWidth: 1440 });
    expect([widths[0], widths.at(-1)]).toEqual([2040, 1440]);
  }, 30_000);

  /** The picture a saved site gets. That page runs no scripts. */
  const saved = async (html: string) => {
    const f = setup();
    await f.write(html);
    const store = getStore(f.run.storeScope), journal = new FileJournal(store.scope), pictures: Buffer[] = [];
    const render: typeof f.render = async (req) => { expect(req.javaScript).toBe(false); const shot = await f.render(req); pictures.push(shot.bytes); return shot; };
    await siteSave(new MakeStore(store).get(f.makeId)!, "http://127.0.0.1:5550", { store, journal, render });
    expect(pictures).toHaveLength(1);
    return light(pictures[0]!);
  };
  it("keeps a saved site's picture at rest too, though that page runs no scripts", async () => {
    expect(await saved(`<div class="h-[1200px] ${slow}"></div>`)).toBeLessThan(4);
  }, 30_000);

  it("ends a reveal's own fade in a saved picture, where no runtime plays it", async () => {
    // white on the runtime's dark page
    expect(await saved('<div data-sc-in class="h-[1200px] bg-white starting:opacity-0! duration-[2400ms]!"></div>')).toBeGreaterThan(250);
  }, 30_000);
});
