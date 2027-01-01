// @vitest-environment node
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { AGENT_TOOL_INPUTS } from "@stash/schema";
import type { ImageResult } from "@stash/agent/tools";
import { type PageLike, resolveChromium } from "@stash/maker/export";
import { emptyBand, pageSheet, SHEET_MAX_BYTES, SHEET_SIDE, sheetGrid, sheetJpeg, sheetScale } from "@/maker/site/page-sheet";
import { motionOffProblems } from "@/maker/site/motion-off";
import { launchSiteBrowser } from "../../../../../packages/maker/test/site-browser";
import { setup, T } from "./scroll-lab";

const stripes = '<div class="h-[900px] bg-[repeating-linear-gradient(90deg,#000_0_40px,#fff_40px_80px)]"></div>';

it.skipIf(!resolveChromium())("shows the whole page on one sheet and names the stops that are mostly blank", async () => {
  const f = setup();
  await f.write(stripes + '<div class="h-[900px]"></div>' + stripes);
  const input = AGENT_TOOL_INPUTS.view_frame.parse({ frameIds: [f.frameId], site: { width: 1440, whole: true } });
  const result = (await T.view_frame(f.ctx, input)) as ImageResult;
  expect(result.meta).toMatchObject({ skipped: [], shown: [{ site: { viewport: 1440, stops: 4, screensTall: 3, empty: [{ stop: 2 }, { stop: 3 }] } }] });
  const size = await sharp(Buffer.from(result.images[0]!.data, "base64")).metadata();
  expect(result.meta).not.toMatchObject({ shown: [{ site: { note: expect.anything() } }] });
  // four stops go two by two, so each is as wide as the sheet allows
  expect([size.format, size.width! > 1500 && size.width! <= 1568, size.height! > size.width! / 2]).toEqual(["jpeg", true, true]);
}, 30000);

it.skipIf(!resolveChromium())("says in plain words which parts of a very long page no picture shows", async () => {
  const f = setup();
  // 20 screens at 900 px, and the one from 900 to 1500 px is broken: it falls between the first two of the twelve pictures
  await f.write(stripes + '<div class="h-[600px]"></div>' + '<div class="h-[16500px] bg-[repeating-linear-gradient(90deg,#000_0_40px,#fff_40px_80px)]"></div>');
  const input = AGENT_TOOL_INPUTS.view_frame.parse({ frameIds: [f.frameId], site: { width: 1440, whole: true } });
  const { site } = ((await T.view_frame(f.ctx, input)) as ImageResult & { meta: { shown: { site: { stops: number; empty: unknown[]; note?: string } }[] } }).meta.shown[0]!;
  expect(site).toMatchObject({ stops: 12, empty: [] });
  expect(site.note).toMatch(/^This page is too long to picture in full\. .* not checked: 900 to 1555, 2455 to 3109, .*, 16445 to 17100\. /);
}, 60000);

it.skipIf(!resolveChromium())("shows chosen stops near full size, and says how many there are when one does not exist", async () => {
  const f = setup();
  await f.write(stripes + '<div class="h-[900px]"></div>' + stripes);
  const look = async (site: object) => (await T.view_frame(f.ctx, AGENT_TOOL_INPUTS.view_frame.parse({ frameIds: [f.frameId], site: { whole: true, ...site } }))) as ImageResult;
  const width = async (r: ImageResult) => (await sharp(Buffer.from(r.images[0]!.data, "base64")).metadata()).width!;
  const one = await look({ width: 1440, stops: [2] });
  expect(one.meta).toMatchObject({ skipped: [], shown: [{ site: { stops: 4, shownStops: [2], empty: [{ stop: 2 }] } }] });
  expect(await width(one)).toBe(1440 + 24);
  const phone = await look({ width: 390, stops: [4, 1, 4] });
  expect(phone.meta).toMatchObject({ skipped: [], shown: [{ site: { viewport: 390, shownStops: [1, 4] } }] });
  // two pictures, each wider than a phone's own 390 px, so its small type is readable
  expect(await width(phone)).toBeGreaterThan(1400);
  expect((await look({ width: 1440, stops: [1, 9] })).meta).toMatchObject({ shown: [], skipped: [{ reason: expect.stringContaining("the page has 4 stops") }] });
}, 60000);

it.skipIf(!resolveChromium())("takes a phone's closer look at twice the detail, not a small picture blown up", async () => {
  const f = setup();
  // lines half a pixel wide: a picture at the phone's own 390 px cannot hold them and shows one flat tone
  await f.write('<div class="h-[1700px] bg-[repeating-linear-gradient(90deg,#000_0_0.5px,#fff_0.5px_1px)]"></div>');
  const got = (await T.view_frame(f.ctx, AGENT_TOOL_INPUTS.view_frame.parse({ frameIds: [f.frameId], site: { width: 390, whole: true, stops: [1] } }))) as ImageResult;
  const { channels } = await sharp(await sharp(Buffer.from(got.images[0]!.data, "base64")).extract({ left: 200, top: 200, width: 300, height: 300 }).toBuffer()).stats();
  expect(channels[0]!.stdev).toBeGreaterThan(20);
}, 60000);

it.skipIf(!resolveChromium())("keeps the pictures a slow page had time for, and names the stops it did not reach", async () => {
  const browser = await launchSiteBrowser();
  try {
    const tab = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await tab.setContent(`<body style="margin:0">${'<div style="height:900px;background:repeating-linear-gradient(90deg,#000 0 40px,#fff 40px 80px)"></div>'.repeat(4)}`);
    const view = { width: 1440, height: 900 };
    // The third picture never comes, as on a page whose films keep it busy.
    const stuck = (from: number) => { let n = 0; return { evaluate: tab.evaluate.bind(tab), emulateMedia: tab.emulateMedia.bind(tab), screenshot: (o: object) => (++n >= from ? new Promise(() => {}) : tab.screenshot(o)) } as unknown as PageLike; };
    const cut = await pageSheet(stuck(3), view, undefined, performance.now() + 5000);
    expect(cut.facts).toMatchObject({ stops: 5, shownStops: [1, 2], empty: [], motionOff: [expect.stringContaining("could not be finished")] });
    expect(cut.facts.note).toMatch(/only stops 1, 2 are pictured, of 5\. Not seen: 3, 4, 5\. Look at those with site\.stops/);
    // two pictures one above the other or side by side, not five places with three left grey
    expect((await sharp(cut.bytes).metadata()).width).toBe(sheetGrid(2, view).columns * (sheetGrid(2, view).width + 12) + 12);
    await expect(pageSheet(stuck(1), view, undefined, performance.now() + 1500)).rejects.toThrow("too slow to picture in time");
    // A picture that hits its own limit, and a page that hangs once every picture is taken, cost no more than that.
    let n = 0;
    const limit = { evaluate: tab.evaluate.bind(tab), emulateMedia: tab.emulateMedia.bind(tab), screenshot: (o: object) => (++n > 1 ? Promise.reject(Object.assign(new Error("Timeout 12000ms exceeded"), { name: "TimeoutError" })) : tab.screenshot(o)) } as unknown as PageLike;
    expect((await pageSheet(limit, view)).facts.shownStops).toEqual([1]);
    let taken = 0;
    const hung = { emulateMedia: tab.emulateMedia.bind(tab), screenshot: (o: object) => (taken++, tab.screenshot(o)), evaluate: (...a: Parameters<typeof tab.evaluate>) => (taken >= 5 ? new Promise(() => {}) : tab.evaluate(...a)) } as unknown as PageLike;
    expect((await pageSheet(hung, view, undefined, performance.now() + 9000)).facts).toMatchObject({ viewport: 1440, stops: 5, motionOff: [expect.stringContaining("could not be finished")] });
    const whole = await pageSheet(stuck(99), view, undefined, performance.now() + 60_000);
    expect(whole.facts).toMatchObject({ stops: 5 });
    expect([whole.facts.shownStops, whole.facts.note]).toEqual([undefined, undefined]);
  } finally { await browser.close(); }
}, 60000);

it("gives every picture the widest place its sheet has", () => {
  const wide = { width: 1440, height: 900 }, phone = { width: 390, height: 844 };
  const grid = (count: number, view: typeof wide, close?: number[]) => { const g = sheetGrid(count, view, sheetScale(view.width, close)); return [g.columns, g.width]; };
  expect([1, 2, 3, 4].map((n) => grid(n, wide, [1]))).toEqual([[1, 1440], [1, 1225], [1, 810], [2, 766]]);
  expect([1, 2, 3, 4].map((n) => grid(n, phone, [1])[0])).toEqual([1, 2, 3, 4]);
  for (const view of [wide, phone]) for (let n = 1; n <= 12; n++) {
    const g = sheetGrid(n, view), rows = Math.ceil(n / g.columns);
    expect(Math.max(g.columns * (g.width + 12) + 12, rows * (g.height + 12) + 12), `${view.width} x${n}`).toBeLessThanOrEqual(SHEET_SIDE + rows);
  }
});

it("keeps a busy sheet under what one view may send", async () => {
  const side = SHEET_SIDE, data = Buffer.alloc(side * side * 3);
  for (let i = 0, n = 1; i < data.length; i++) data[i] = (n = (n * 48271) % 2147483647) & 255;
  const sheet = { data, info: { width: side, height: side } };
  expect((await sharp(data, { raw: { width: side, height: side, channels: 3 } }).jpeg({ quality: 78 }).toBuffer()).byteLength).toBeGreaterThan(SHEET_MAX_BYTES);
  const small = await sheetJpeg(sheet, 200_000), size = await sharp(small).metadata();
  expect([small.byteLength <= 200_000, size.format, size.width! < side, size.width === size.height]).toEqual([true, "jpeg", true, true]);
  const soft = await sheetJpeg(sheet);
  expect([soft.byteLength <= SHEET_MAX_BYTES, (await sharp(soft).metadata()).width]).toEqual([true, side]);
});

it("goes no further down the page than the last stop asked for", async () => {
  const tops: number[] = [], shot = await sharp({ create: { width: 1440, height: 900, channels: 3, background: "#fff" } }).jpeg().toBuffer();
  const page = { evaluate: async (_: unknown, arg?: unknown) => (arg === undefined ? { height: 9000, viewport: 1440, scrollWidth: 1440 } : typeof arg === "number" ? void tops.push(Math.round(arg)) : 0), screenshot: async () => shot } as unknown as PageLike;
  const { facts } = await pageSheet(page, { width: 1440, height: 900 }, [3, 2]);
  expect([facts.stops, facts.shownStops, tops]).toEqual([11, [2, 3], [0, 810, 1620]]);
});

it("measures the tallest empty band, not every quiet row", async () => {
  const bar = await sharp({ create: { width: 640, height: 90, channels: 3, background: "#000" } }).png().toBuffer();
  const shot = await sharp({ create: { width: 1280, height: 900, channels: 3, background: "#fff" } }).composite([{ input: bar, left: 0, top: 450 }]).jpeg().toBuffer();
  expect(await emptyBand(shot)).toBeCloseTo(0.5, 1);
});

it("does not mix a whole page with one scroll scene", () => {
  expect(AGENT_TOOL_INPUTS.view_frame.safeParse({ frameIds: ["f"], site: { whole: true, act: 0, progress: 0.5 } }).success).toBe(false);
});

it("takes stops only with the whole page, four at most", () => {
  const ok = (site: object) => AGENT_TOOL_INPUTS.view_frame.safeParse({ frameIds: ["f"], site }).success;
  expect([ok({ whole: true, stops: [1, 12] }), ok({ stops: [1] }), ok({ whole: true, stops: [] }), ok({ whole: true, stops: [1, 2, 3, 4, 5] }), ok({ whole: true, stops: [0] }), ok({ whole: true, stops: [13] })]).toEqual([true, false, false, false, false, false]);
});

const motionOff = async (f: ReturnType<typeof setup>) => ((await T.view_frame(f.ctx, AGENT_TOOL_INPUTS.view_frame.parse({ frameIds: [f.frameId], site: { width: 1440, whole: true } }))) as ImageResult & { meta: { shown: { site: { motionOff?: string[] } }[] } }).meta.shown[0]!.site.motionOff;

it.skipIf(!resolveChromium())("names words that lie on each other or vanish when motion is off, and says nothing once each has its place", async () => {
  const f = setup();
  const stage = (first: string, second: string, stage = "") => `<section data-sc-act="pin" data-sc-span="3"><div data-sc-stage class="sc-stage overflow-hidden ${stage}"><p data-sc-cue="0 0.4" class="${first}">First of two</p><p data-sc-cue="0.6" class="${second}">Second of two</p></div></section>`;
  const seen = () => motionOff(f);
  // md:block is written after motion-reduce:hidden in the stylesheet, so without ! the first words stay
  await f.write(stage("hidden md:block absolute left-10 top-10 text-6xl motion-reduce:hidden", "absolute left-10 top-10 text-6xl"));
  expect(await seen()).toEqual(['With motion off, "First of two" lies on "Second of two".']);
  await f.write(stage("hidden md:block absolute left-10 top-10 text-6xl motion-reduce:hidden!", "absolute left-10 top-10 text-6xl"));
  expect(await seen()).toBeUndefined();
  // a stage that holds only absolute words closes to nothing when it is told to fit them
  await f.write(stage("absolute left-10 top-10", "absolute left-10 top-96", "motion-reduce:h-auto!"));
  expect(await seen()).toEqual(['With motion off, "First of two" is cut away and cannot be seen.', 'With motion off, "Second of two" is cut away and cannot be seen.']);
}, 60000);

it.skipIf(!resolveChromium())("lets the lines of a tight heading stand close, and still names lines whose letters collide", async () => {
  const f = setup();
  const heading = (leading: string, second: string, more = "") => `<h2 class="text-[160px] ${leading} ${more}"><span class="block">It is in the</span><span class="block">${second}</span></h2>`;
  const seen = () => motionOff(f);
  await f.write(heading("leading-[0.75]", "house"));
  expect(await seen()).toBeUndefined();
  await f.write(heading("leading-[0.75]", "house", "scale-50"));
  expect(await seen()).toBeUndefined();
  await f.write(heading("leading-[0.4]", "house"));
  expect(await seen()).toEqual(['With motion off, "It is in the" lies on "house".']);
}, 60000);

it.skipIf(!resolveChromium())("goes by the capitals a heading shows, not the small letters it is written in", async () => {
  const f = setup();
  // the tails of "Jumping" reach into "house", and capitals have no tails
  const heading = (more: string) => `<h2 class="text-[160px] leading-[0.65] ${more}"><span class="block">Jumping</span><span class="block">house</span></h2>`;
  await f.write(heading(""));
  expect(await motionOff(f)).toEqual(['With motion off, "Jumping" lies on "house".']);
  await f.write(heading("uppercase"));
  expect(await motionOff(f)).toBeUndefined();
}, 60000);

it.skipIf(!resolveChromium())("judges the page motion off leads to, not one still on its way there", async () => {
  const f = setup();
  await f.write('<div class="relative h-96 text-6xl"><p class="absolute left-10 top-10">Stays here</p><p class="absolute left-10 top-10 transition-opacity duration-[2400ms] motion-reduce:opacity-0">Fades away</p></div>');
  expect(await motionOff(f)).toBeUndefined();
}, 60000);

it.skipIf(!resolveChromium())("counts only the part of a word its box lets through", async () => {
  const f = setup();
  await f.write('<div class="relative h-40"><p class="absolute left-0 top-0 w-[45px] overflow-hidden whitespace-nowrap">Wide words here</p><p class="absolute left-[50px] top-0">Label</p></div>');
  expect(await motionOff(f)).toBeUndefined();
  // out of view in a box that scrolls: neither on the label below it nor cut away, a visitor scrolls to it
  await f.write('<div class="relative h-60"><div class="h-20 w-60 overflow-y-auto"><p class="h-24">In view</p><p>Further down</p></div><p class="absolute left-0 top-24">Outside</p></div>');
  expect(await motionOff(f)).toBeUndefined();
}, 60000);

it.skipIf(!resolveChromium())("clips absolute and fixed words by the boxes that clip them, not by every box around them", async () => {
  const f = setup();
  const box = (clip: string, word: string) => `<div class="relative h-96 text-6xl"><div class="h-20 w-60 ${clip}"><p class="${word} left-0 top-60">Escapes</p></div><p class="absolute left-0 top-60">Under it</p></div>`;
  const collide = ['With motion off, "Escapes" lies on "Under it".'], cut = ['With motion off, "Escapes" is cut away and cannot be seen.'];
  // a box clips absolute words only when it is what they are placed against
  await f.write(box("overflow-y-auto", "absolute"));
  expect(await motionOff(f)).toEqual(collide);
  await f.write(box("overflow-hidden", "absolute"));
  expect(await motionOff(f)).toEqual(collide);
  await f.write(box("relative overflow-hidden", "absolute"));
  expect(await motionOff(f)).toEqual(cut);
  // fixed words are placed against the window, unless a box around them is moved, so this box does not cut them away
  await f.write(box("relative overflow-hidden", "fixed"));
  expect(await motionOff(f)).toBeUndefined();
  f.restart(); // one run builds four times at most
  await f.write(box("translate-x-0 overflow-hidden", "fixed"));
  expect(await motionOff(f)).toEqual(cut);
}, 60000);

/** Something at the top of a long page whose lines are so close that no gap is left for its words to fall into. */
const over = (top: string) => `<div class="text-2xl leading-none">${top}${Array.from({ length: 80 }, (_, i) => `<p>Line ${i} of a long page</p>`).join("")}</div>`;

it.skipIf(!resolveChromium())("lets a bar that stays on screen pass over the page, and still compares the words inside it", async () => {
  const f = setup();
  await f.write(over('<div class="fixed left-0 top-0 w-full bg-white">Menu and more</div>'));
  expect(await motionOff(f)).toBeUndefined();
  await f.write(over('<header class="sticky top-0 bg-white">Menu and more</header>'));
  expect(await motionOff(f)).toBeUndefined();
  await f.write(over('<div class="sticky top-0 bg-white"><nav>Menu and more</nav></div>'));
  expect(await motionOff(f)).toBeUndefined();
  await f.write(over('<div class="fixed left-0 top-0 w-full bg-white"><p class="absolute left-0 top-0">Shop</p><p class="absolute left-0 top-0">Bag</p></div>'));
  expect(await motionOff(f)).toEqual(['With motion off, "Shop" lies on "Bag".']);
}, 60000);

it.skipIf(!resolveChromium())("still names words that pile up in cards that stick, and fixed words that a moved box carries along", async () => {
  const f = setup();
  const cards = (wrap: string) => `<div class="text-2xl">${["First card", "Second card"].map((t) => `<article class="sticky top-0 h-96"><${wrap}>${t}</${wrap}></article>`).join("")}<div class="h-[2000px]"></div></div>`;
  const piled = ['With motion off, "First card" lies on "Second card".'];
  await f.write(cards("p"));
  expect(await motionOff(f)).toEqual(piled);
  await f.write(cards("header"));
  expect(await motionOff(f)).toEqual(piled);
  // neither sticking nor a header inside makes a bar of a card, a section or the page itself
  await f.write(over(["article", "section", "main"].map((tag, i) => `<${tag} class="sticky ${["top-0", "top-24", "top-48"][i]}"><header>Lone ${tag}</header></${tag}>`).join("")));
  const lone = (await motionOff(f)) ?? [];
  expect([...new Set(lone.map((line) => /^With motion off, "Lone (\w+)" lies on "Line \d+ of a long page"\.$/.exec(line)?.[1]))].sort()).toEqual(["article", "main", "section"]);
  await f.write('<div class="relative h-96 text-2xl"><div class="translate-x-0"><p class="fixed left-0 top-20">Carried</p></div><p class="absolute left-0 top-20">Under it</p></div>');
  expect(await motionOff(f)).toEqual(['With motion off, "Carried" lies on "Under it".']);
}, 60000);

it.skipIf(!resolveChromium())("lets a second label that waits for a hover be, and still names words a closed box hides", async () => {
  const f = setup();
  const button = '<a class="relative block h-6 w-40 overflow-hidden">Shop<span class="absolute left-0 top-full">Shop</span></a>';
  await f.write(button);
  expect(await motionOff(f)).toBeUndefined();
  // "Shop" can be read, but not in the box that closed over it
  await f.write(`${button}<div class="h-0 overflow-hidden"><p>Shop</p><p>Opening hours</p></div>`);
  expect(await motionOff(f)).toEqual(['With motion off, "Shop" is cut away and cannot be seen.', 'With motion off, "Opening hours" is cut away and cannot be seen.']);
}, 60000);

it.skipIf(!resolveChromium())("names words a box closes over on one side, though it could scroll the other way", async () => {
  const f = setup();
  // the browser lets a box scroll one way when it is only told to hide the other
  const rail = '<div class="flex w-60 overflow-x-auto overflow-y-hidden"><p class="w-60 shrink-0">In view</p><p class="shrink-0">Further along</p></div>';
  await f.write(`<div class="h-0 overflow-y-hidden"><p>Closed upwards</p></div><div class="h-20 w-0 overflow-x-hidden whitespace-nowrap"><p>Closed sideways</p></div>${rail}`);
  expect(await motionOff(f)).toEqual(['With motion off, "Closed upwards" is cut away and cannot be seen.', 'With motion off, "Closed sideways" is cut away and cannot be seen.']);
}, 60000);

it.skipIf(!resolveChromium())("sees words whose own element has no box, unless they are hidden", async () => {
  const f = setup();
  const under = (words: string, word: string) => `<div class="relative h-40 text-6xl">${words}<p class="absolute left-0 top-0">${word} lies across</p></div>`;
  await f.write(under('<p class="contents">Title</p><p class="contents invisible">Hidden</p>', "This") + under('<div class="contents overflow-hidden"><p>Wrapped</p></div>', "That")
    + under('<div class="invisible"><span class="contents visible">Shown again</span></div>', "It"));
  expect(await motionOff(f)).toEqual(['With motion off, "Title" lies on "This lies across".', 'With motion off, "Wrapped" lies on "That lies across".', 'With motion off, "Shown again" lies on "It lies across".']);
}, 60000);

it.skipIf(!resolveChromium())("finds words on the words they are nested in, and lets a heading with a coloured span be", async () => {
  const spanLines: number[] = [];
  const f = setup({ atShot: async (tab) => spanLines.push(await tab.locator("span").evaluate((el) => el.getClientRects().length)) });
  await f.write('<p class="relative text-6xl">SALE<span class="absolute left-0 top-0">NOW</span></p>');
  expect(await motionOff(f)).toEqual(['With motion off, "SALE" lies on "NOW".']);
  // tails of one line hang between the tall letters of the next, and the span runs over the break
  await f.write('<h2 class="w-[1100px] text-[160px] leading-[0.75]">Simply <span class="text-[#ff0000]">jumpy and happy</span> things</h2>');
  expect([await motionOff(f), spanLines.at(-1)]).toEqual([undefined, 2]);
}, 60000);

it.skipIf(!resolveChromium())("takes the same words in the same place for an effect, and in another place for a collision", async () => {
  const f = setup();
  const twice = (second: string) => `<div class="relative h-96 text-6xl"><p class="absolute left-10 top-10">Glow</p><p class="absolute top-10 ${second}">Glow</p></div>`;
  await f.write(twice("left-[42px] blur-sm"));
  expect(await motionOff(f)).toBeUndefined();
  await f.write(twice("left-24"));
  expect(await motionOff(f)).toEqual(['With motion off, "Glow" lies on "Glow".']);
}, 60000);

/** A page written by hand, for what a built site does not hold or does not let a test reach. */
async function byHand(html: string, run: (page: Awaited<ReturnType<Awaited<ReturnType<typeof launchSiteBrowser>>["newPage"]>>) => Promise<void>) {
  const browser = await launchSiteBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(html);
    await run(page);
  } finally { await browser.close(); }
}
const unfinished = "The motion-off check could not be finished, so there may be problems it does not name.";

it.skipIf(!resolveChromium())("keeps the sheet when the motion-off check fails, and says the check was not finished", async () => {
  await byHand("<p>Page</p>", async (page) => {
    const broken = { evaluate: page.evaluate.bind(page), screenshot: page.screenshot.bind(page), emulateMedia: async () => { throw new Error("gone"); } } as unknown as PageLike;
    const { bytes, facts } = await pageSheet(broken, { width: 1440, height: 900 });
    expect([(await sharp(bytes).metadata()).format, facts.motionOff]).toEqual(["jpeg", [unfinished]]);
  });
}, 60000);

it("does not wait for a page that no longer answers, and lets it fail later in silence", async () => {
  const evaluate = async () => 0;
  const check = (emulateMedia: () => Promise<void>) => motionOffProblems({ evaluate, emulateMedia } as unknown as PageLike, 2000, 20);
  expect(await check(() => new Promise(() => {}))).toEqual([unfinished]);
  // a rejection nobody handles would fail the run
  expect(await check(() => new Promise((_, fail) => setTimeout(fail, 40, new Error("gone"))))).toEqual([unfinished]);
  await new Promise((done) => setTimeout(done, 60));
}, 5000);

it.skipIf(!resolveChromium())("shows a finished sheet though the page dies right after it, but not once the view is out of time or the run is over", async () => {
  let shots = 0, atLast = () => {};
  // this page has one stop, so its second picture is the one the renderer takes after the sheet
  const f = setup({ atShot: async (tab) => { if (++shots === 2) { atLast(); await tab.close(); } } });
  await f.write("<p>Page</p>");
  const look = async (site: object = { whole: true }) => { shots = "whole" in site ? 0 : 1; return (await T.view_frame(f.ctx, AGENT_TOOL_INPUTS.view_frame.parse({ frameIds: [f.frameId], site: { width: 1440, ...site } }))) as ImageResult; };
  const seen = await look();
  expect(seen.meta).toMatchObject({ skipped: [], shown: [{ site: { stops: 1 } }] });
  expect((await sharp(Buffer.from(seen.images[0]!.data, "base64")).metadata()).width).toBe(1440 + 24);
  // a view that is not a sheet has nothing to show without that picture
  expect((await look({})).meta).toMatchObject({ shown: [], skipped: [{ reason: expect.stringContaining("could not be rendered") }] });
  const deadline = new AbortController(), timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  atLast = () => deadline.abort();
  try { expect((await look()).meta).toMatchObject({ shown: [], skipped: [{ reason: expect.stringContaining("ran out of time") }] }); } finally { timeout.mockRestore(); }
  atLast = () => { f.run.closed = true; };
  await expect(look()).rejects.toThrow();
  expect(shots).toBe(2);
}, 60000);

it.skipIf(!resolveChromium())("says so when a page has too much to compare, even with nothing found", async () => {
  const at = (left: number, top: number, word: string) => `<i style="position:absolute;left:${left}px;top:${top}px">${word}</i>`;
  // the labels stand side by side, so none lies on another, and the words that do are further down
  await byHand(Array.from({ length: 2100 }, (_, i) => at(i * 60, 0, `L${i}`)).join("") + at(0, 200, "First") + at(0, 200, "Second"), async (page) => {
    expect(await motionOffProblems(page as unknown as PageLike)).toEqual([unfinished]);
  });
}, 60000);

it.skipIf(!resolveChromium())("stops when its time is up, and does not call words cut away that it had yet to find", async () => {
  const label = '<a style="position:relative;display:block;height:20px;overflow:hidden;line-height:20px"><span style="position:absolute;top:100%">Shop</span>Shop</a>';
  await byHand(label, async (page) => {
    const within = (ms: number) => motionOffProblems(page as unknown as PageLike, ms);
    // each look at the clock takes one ms, so this stops after the hidden label and before the one that shows
    await page.evaluate(() => { let now = 0; performance.now = () => now++; });
    expect([await within(2), await within(1000)]).toEqual([[unfinished], []]);
  });
}, 60000);

it.skipIf(!resolveChromium())("measures each text once, only its beginning, and in its own font", async () => {
  // tabular-nums leaves the browser's short form of the font empty
  await byHand(`<p style="width:40px;font:20px serif">${"Long words ".repeat(400)}</p><p style="font:20px monospace;font-variant-numeric:tabular-nums">1234</p>`, async (page) => {
    await page.evaluate(() => {
      const seen: [number, string][] = ((window as unknown as { seen: unknown }).seen = []), measure = CanvasRenderingContext2D.prototype.measureText;
      CanvasRenderingContext2D.prototype.measureText = function (text) { seen.push([text.length, this.font]); return measure.call(this, text); };
    });
    await motionOffProblems(page as unknown as PageLike);
    expect(await page.evaluate(() => (window as unknown as { seen: unknown }).seen)).toEqual([[200, "20px serif"], [4, "20px monospace"]]);
  });
}, 60000);

it.skipIf(!resolveChromium())("stays quick and brief on a thousand words in one place", async () => {
  await byHand("", async (page) => {
    const check = async (words: string[]) => {
      await page.setContent(words.map((w) => `<i style="position:absolute;inset:0">${w}</i>`).join(""));
      let sent = 0;
      const evaluate = async (fn: never, arg: never) => { const got = await page.evaluate(fn, arg); sent += JSON.stringify(got ?? null).length; return got; };
      const from = performance.now(), lines = await motionOffProblems({ evaluate, emulateMedia: page.emulateMedia.bind(page) } as unknown as PageLike);
      return { lines, brief: sent < 2000, quick: performance.now() - from < 1500 };
    };
    const same = Array<string>(1000).fill("Word");
    expect(await check(same)).toEqual({ lines: [], brief: true, quick: true });
    expect(await check([...same, "Other"])).toEqual({ lines: ['With motion off, "Word" lies on "Other".'], brief: true, quick: true });
    const { lines, ...cost } = await check(same.map((w, i) => w + i));
    expect([lines.length, lines[8], cost]).toEqual([9, "And more like these.", { brief: true, quick: true }]);
  });
}, 60000);
