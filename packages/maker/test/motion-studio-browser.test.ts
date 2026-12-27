// The player in a real browser: the capture page, the HTML file from disk, and the React component on both sides.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Browser, Page } from "playwright-core";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MotionStudioSpec } from "@stash/schema";
import { testChromium, testFfmpeg } from "./render-tools";
import { applyMotionEdit, applyMotionUndo, exportMotionHtml, exportMotionReact, motionPage, validateMotionSpec, type MotionExport, type MotionHandle, type MotionPageApi } from "../src/motion-studio";
import { exportMp4 } from "../src/motion-studio/frames";
import { openVideo, streamFrames } from "../src/motion-studio/measure/decode";
import { COLOUR_CLIP, HALVES, ad, card, toggles, tone } from "./fixtures/motion-studio";
import { launchSiteBrowser, tmpDir } from "./site-browser";

declare const document: any, window: any, getComputedStyle: any;
declare const player: MotionHandle;

const good = (spec: unknown): MotionStudioSpec => { const r = validateMotionSpec(spec); if (!r.ok) throw new Error(r.errors.map((e) => e.message).join("\n")); return r.spec; };
const data = (bytes: Uint8Array, mime: string) => `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
type Boxes = Record<string, { x: number; y: number; w: number; h: number; opacity: string; shown: boolean; colour: string }>;
const readBoxes = (root: string): Boxes => Object.fromEntries([...document.querySelectorAll(`${root} [data-part]`)].map((el: any) => { const b = el.getBoundingClientRect(), o = document.querySelector(root).getBoundingClientRect(), s = getComputedStyle(el), r = (n: number) => Math.round(n * 100) / 100; return [el.dataset.part, { x: r(b.x - o.x), y: r(b.y - o.y), w: r(b.width), h: r(b.height), opacity: s.opacity, shown: s.visibility !== "hidden", colour: s.backgroundColor }]; }));

describe.skipIf(!testChromium())("Motion Studio in a browser", { timeout: 60_000 }, () => {
  let browser: Browser;
  beforeAll(async () => { browser = await launchSiteBrowser(); }, 60_000);
  afterAll(async () => { await browser?.close(); });

  const problems: string[] = [];
  async function open(html: string, o: { reducedMotion?: "reduce"; width?: number } = {}): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: o.width ?? 700, height: 500 }, ...(o.reducedMotion ? { reducedMotion: o.reducedMotion } : {}) });
    page.on("pageerror", (e) => problems.push(String(e))); page.on("console", (m) => { if (m.type() === "error") problems.push(m.text()); });
    await page.setContent(html);
    return page;
  }
  const capture = async (spec: MotionStudioSpec, assets: Record<string, string> = {}) => { const page = await open(motionPage(spec, assets)); await page.evaluate(() => (window.__motion as MotionPageApi).ready()); return page; };
  const at = async (page: Page, ms: number): Promise<Boxes> => { await page.evaluate((t) => (window.__motion as MotionPageApi).seek(t), ms); return page.evaluate(readBoxes, ".sm-stage"); };
  async function fromDisk(out: MotionExport, o: Parameters<typeof browser.newPage>[0] = {}) {
    const dir = tmpDir("stash-motion-");
    for (const f of out.files) { mkdirSync(dirname(join(dir, f.path)), { recursive: true }); writeFileSync(join(dir, f.path), f.content); }
    const page = await browser.newPage({ viewport: { width: 700, height: 500 }, ...o }), requests: string[] = [];
    page.on("request", (r) => { if (!r.url().startsWith("data:")) requests.push(r.url()); }); page.on("pageerror", (e) => problems.push(String(e))); page.on("console", (m) => { if (m.type() === "error") problems.push(m.text()); });
    await page.goto(pathToFileURL(join(dir, out.files[0]!.path)).href);
    return { page, requests };
  }
  const clean = () => expect(problems.splice(0)).toEqual([]);

  it("shows the same boxes in any order of seeking", async () => {
    const page = await capture(good(ad())), times = [0, 333, 700, 1999, 2000, 2300, 3900, 4200, 5000, 6000], first: Boxes[] = [];
    for (const t of times) first.push(await at(page, t));
    for (const i of [7, 2, 9, 0, 4, 1, 8, 3, 6, 5]) expect(await at(page, times[i]!)).toEqual(first[i]);
    expect(await page.evaluate(() => window.__motion.durationMs)).toBe(6000);
    await page.close(); clean();
  });

  it("shows one interaction at a time of its own, with the rest of the piece at rest", async () => {
    const page = await capture(good(toggles())), show = async (ms: number, of?: number) => { await page.evaluate(([t, n]) => (window.__motion as MotionPageApi).seek(t!, n), [ms, of] as const); const b = await page.evaluate(readBoxes, ".sm-stage"); return [b.one!.x, b.two!.x, b.three!.x, b.panel!.opacity]; };
    expect(await show(1400, 2)).toEqual([10, 60, 10, "1"]);
    expect(await show(1700, 2)).toEqual([10, 110, 10, "1"]);
    // Two that share a clock are told apart, and a time outside the stretch is the nearest end of it.
    expect([await show(1900, 3), await show(2100, 4), await show(0, 4)]).toEqual([[10, 10, 20, "1"], [10, 10, 14, "1"], [10, 10, 10, "1"]]);
    expect([await show(1400), await show(0)]).toEqual([[10, 10, 10, "1"], [10, 10, 10, "0"]]);
    const shared = toggles(); shared.interactions = shared.interactions.map(({ owns: _, ...i }) => i);
    const other = await capture(good(shared)); await other.evaluate(() => (window.__motion as MotionPageApi).seek(1400, 2));
    expect((await other.evaluate(readBoxes, ".sm-stage")).two!.x).toBe(60);
    await page.close(); await other.close(); clean();
  });

  it("runs the HTML file from disk with no requests and the same boxes as the preview", async () => {
    const spec = good(card()), { page, requests } = await fromDisk(exportMotionHtml(spec)), preview = await capture(spec);
    await page.evaluate(() => player.ready());
    for (const t of [0, 150, 420, 1100, 1400, 2000]) { await page.evaluate((ms) => player.seek(ms), t); expect(await page.evaluate(readBoxes, ".sm-stage")).toEqual(await at(preview, t)); }
    expect(requests).toEqual([page.url()]);
    await page.close(); await preview.close(); clean();
  });

  it("loads media beside the file in the folder layout", async () => {
    const c = card(); c.slots[0] = { ...c.slots[0], media: { root: "store", path: "a.gif" } } as never;
    const { page, requests } = await fromDisk(exportMotionHtml(good(c), { "slot:photo": { bytes: HALVES, mime: "image/gif" } }, { inlineBytes: 1 }));
    await page.evaluate(() => player.ready());
    expect(await page.evaluate(() => document.querySelector("img").naturalWidth)).toBe(2); expect(requests.every((u) => u.startsWith("file:"))).toBe(true);
    await page.close(); clean();
  });

  /** The ink on the page, from its pixels: dark on white. */
  const inkBox = async (page: Page) => {
    const shot = (await page.screenshot({ clip: { x: 0, y: 0, width: 640, height: 360 } })).toString("base64");
    return page.evaluate(async (png) => {
      const img = new window.Image(); img.src = `data:image/png;base64,${png}`; await img.decode();
      const c = document.createElement("canvas"); c.width = 640; c.height = 360; const x = c.getContext("2d"); x.drawImage(img, 0, 0); const d = x.getImageData(0, 0, 640, 360).data;
      let l = 640, t = 360, r = 0, b = 0; for (let i = 0; i < 640 * 360; i++) if (d[i * 4] < 128) { const px = i % 640, py = Math.floor(i / 640); l = Math.min(l, px); r = Math.max(r, px + 1); t = Math.min(t, py); b = Math.max(b, py + 1); }
      return { l, t, r, b };
    }, shot);
  };
  it.each(["serif", "monospace"])("lands stretched text on its box in %s", async (fontFamily) => {
    for (const [slant, text] of [[0, "Half price"], [14, "gypsum Jj"], [-10, "&"]] as const) {
      const spec = good({ ...ad(), background: "#ffffff", scenes: [], splits: {}, tracks: [], slots: [], brand: undefined, stillAt: undefined, html: `<p data-part="word">${text.replace("&", "&amp;")}</p>`, styles: { word: { x: 60, y: 50, width: 480, height: 210, fontFamily, fontSize: 90, color: "#000000" } }, fit: { word: { mode: "stretch", slant } } });
      const page = await capture(spec), ink = await inkBox(page);
      for (const [got, want, side] of [[ink.l, 60, 640], [ink.r, 540, 640], [ink.t, 50, 360], [ink.b, 260, 360]] as const) expect(Math.abs(got - want) / side, `${text} ${JSON.stringify(ink)}`).toBeLessThan(0.01);
      await page.close();
    }
    clean();
  });

  it("rebrands three scenes with longer and shorter copy, and takes it back", async () => {
    const spec = good(ad()), cuts = [0, 1999, 2000, 3799, 3800, 4199, 4200, 6000], scenesAt = (b: Boxes) => ["open", "offer", "close"].filter((p) => b[p]!.shown).join("+");
    const look = async (s: MotionStudioSpec) => { const page = await capture(s), out: Boxes[] = []; for (const t of cuts) out.push(await at(page, t)); await page.close(); return out; };
    const inside = (b: Boxes, part: string, box: { x: number; y: number; w: number; h: number }) => { const members = Object.entries(b).filter(([k]) => k.startsWith(`${part}.`)); expect(members.length).toBeGreaterThan(0); for (const [k, m] of members) { expect(m.x, k).toBeGreaterThan(box.x - 1); expect(m.x + m.w, k).toBeLessThan(box.x + box.w + 1); expect(m.y, k).toBeGreaterThan(box.y - 1); expect(m.y + m.h, k).toBeLessThan(box.y + box.h + 1); } };
    const before = await look(spec), shows = ["open", "open", "offer", "offer", "offer+close", "offer+close", "close", "close"]; expect(before.map(scenesAt)).toEqual(shows);
    const swaps = [{ headline: "Take all the time you need this autumn", price: "A third off everything", terms: "Every day of the week in every one of our shops, and online for as long as stocks last, whichever comes first", cta: "Find your nearest shop" }, { headline: "Hi", price: "Free", terms: "Now", cta: "Go" }];
    for (const text of swaps) {
      const edit = applyMotionEdit(spec, { op: "rebrand", name: "Marl", colors: { accent: "#2a9d8f" }, fonts: { display: { stack: "Verdana, sans-serif" } }, text }); if (!edit.ok) throw new Error(edit.error);
      const after = await look(edit.spec); expect(after.map(scenesAt)).toEqual(shows);
      const plain = (b: Boxes) => Object.fromEntries(Object.entries(b).filter(([k]) => !k.includes(".") && k !== "price").map(([k, v]) => [k, { ...v, colour: "" }])); expect(after.map(plain)).toEqual(before.map(plain));
      inside(after[1]!, "headline", { x: 40, y: 100, w: 560, h: 160 }); inside(after[3]!, "terms", { x: 60, y: 220, w: 520, h: 80 }); expect(after[3]!.offer!.colour).toBe("rgb(42, 157, 143)");
      const back = applyMotionUndo(edit.spec, edit.undo); if (!back.ok) throw new Error(back.error); expect(await look(back.spec)).toEqual(before);
    }
    clean();
  });

  const footage = () => good({
    ...ad(), background: "#ffffff", scenes: [{ id: "one", name: "One", startMs: 1000, endMs: 5000, parts: ["clip"] }], splits: {}, tracks: [], brand: undefined, html: '<video data-part="clip" data-slot="clip"></video><img data-part="photo" data-slot="photo"><div data-part="box"><p data-part="note">Note</p></div>',
    styles: { clip: { position: "absolute", left: 0, top: 0, width: 100, height: 100 }, photo: { position: "absolute", left: 200, top: 0, width: 100, height: 50 }, box: { position: "absolute", left: 400, top: 0, width: 100, height: 100, background: "#00ffff" }, note: { width: 80, height: 40, fontSize: 20 } }, fit: { note: { mode: "shrink" } },
    slots: [{ id: "clip", kind: "video", media: { root: "store", path: "c.webm" }, alt: "Colours", provenance: { from: "user" }, startMs: 1000, inMs: 500, outMs: 1500, rate: 0.5, loop: true }, { id: "photo", kind: "image", media: { root: "store", path: "h.gif" }, alt: "Blue", provenance: { from: "user" }, crop: { x: 0.5, y: 0, width: 0.5, height: 1 }, fit: "fill" }, { id: "music", kind: "audio", media: { root: "store", path: "t.wav" }, provenance: { from: "user" } }],
  });
  const assets = { "slot:clip": data(COLOUR_CLIP, "video/webm"), "slot:photo": data(HALVES, "image/gif"), "slot:music": data(tone(), "audio/wav") };
  const footageFiles = { "slot:clip": { bytes: COLOUR_CLIP, mime: "video/webm" }, "slot:photo": { bytes: HALVES, mime: "image/gif" }, "slot:music": { bytes: tone(), mime: "audio/wav" } };
  const pixel = async (page: Page, x: number, y: number) => { const shot = (await page.screenshot({ clip: { x, y, width: 1, height: 1 } })).toString("base64"); return page.evaluate(async (png) => { const img = new window.Image(); img.src = `data:image/png;base64,${png}`; await img.decode(); const c = document.createElement("canvas"); c.width = c.height = 1; const g = c.getContext("2d"); g.drawImage(img, 0, 0); return [...g.getImageData(0, 0, 1, 1).data.slice(0, 3)].map((v: number) => (v > 128 ? 1 : 0)).join(""); }, shot); };

  it("keeps footage in step, crops, loops, and shows chosen parts alone", async () => {
    const page = await capture(footage(), assets), colour = async (ms: number) => { await page.evaluate((t) => window.__motion.seek(t), ms); return pixel(page, 50, 50); };
    expect(await colour(500)).toBe("111");
    for (const [ms, want] of [[1100, "010"], [2500, "001"], [1500, "010"], [2900, "001"], [3200, "010"], [4900, "001"], [5000, "111"]] as const) expect(await colour(ms), `at ${ms} ms`).toBe(want);
    expect(await pixel(page, 210, 25)).toBe("001"); expect(await pixel(page, 290, 25)).toBe("001");
    await page.evaluate(() => window.__motion.only(["clip"])); expect(await colour(2500)).toBe("001"); expect(await pixel(page, 250, 25)).toBe("111"); expect(await pixel(page, 490, 90)).toBe("111"); expect(await colour(500)).toBe("111");
    await page.evaluate(() => window.__motion.only(["box"])); expect(await pixel(page, 490, 90)).toBe("011"); expect(await page.evaluate(() => getComputedStyle(document.querySelector('[data-part="note"]')).visibility)).toBe("visible");
    await page.evaluate(() => window.__motion.only(null)); expect(await pixel(page, 250, 25)).toBe("001"); expect(await page.evaluate(() => document.querySelector("audio"))).toBeNull();
    await page.close(); clean();
  });

  /** Footage of the reference with two words in it, one of them in a scene and one stretched, both also made as live parts. */
  const worded = () => { const f = footage(); return good({
    ...f, html: '<video data-part="clip" data-slot="clip"></video><div data-part="box"><p data-part="label" data-slot="label-text"></p></div><p data-part="word">Big</p><p data-part="free">Free</p>', scenes: [{ id: "one", name: "One", startMs: 1000, endMs: 5000, parts: ["clip", "box"] }],
    styles: { clip: f.styles.clip, box: f.styles.box, label: f.styles.note, word: { x: 200, y: 0, width: 100, height: 60, fontSize: 40, color: "#ff0000" }, free: { position: "absolute", left: 0, top: 200, width: 80, height: 30, fontSize: 20 } }, fit: { label: { mode: "shrink" }, word: { mode: "stretch" }, free: { mode: "shrink" } }, splits: { label: { by: "characters" } },
    slots: [{ ...f.slots[0], provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } }, alreadyShows: ["box", "word"] }, { id: "label-text", kind: "text", value: "Note" }], markers: marks(["here", 1100]), interactions: [], stillAt: "here", report: { ...f.report, reused: [] },
  }); };
  it.skipIf(!testFfmpeg())("hides words that can be read in the footage, in every output, until the footage is replaced", async () => {
    const before = worded(), files = { "slot:clip": footageFiles["slot:clip"] }, urls = { "slot:clip": assets["slot:clip"] }, swap = applyMotionEdit(before, { op: "media", slot: "clip", swap: { media: { root: "store", path: "mine.webm" }, inMs: 500 } }); if (!swap.ok) throw new Error(swap.error);
    const rebrand = applyMotionEdit(before, { op: "rebrand", media: { clip: { media: { root: "store", path: "mine.webm" }, inMs: 500 } }, text: { "label-text": "Other" } }), back = applyMotionUndo(swap.spec, swap.undo); if (!rebrand.ok || !back.ok) throw new Error("refused"); expect(back.spec).toEqual(before);
    const names = ["box", "label", "label.0", "word"], shownIn = (b: Boxes) => names.filter((p) => b[p]!.shown), looks = async (page: Page, x = 0, y = 0) => [await pixel(page, x + 50, y + 50), await pixel(page, x + 490, y + 90)];
    for (const [spec, seen, colours] of [[before, [], ["010", "111"]], [swap.spec, names, ["010", "011"]], [rebrand.spec, names, ["010", "011"]], [back.spec, [], ["010", "111"]]] as const) {
      const page = await capture(spec, urls); expect(shownIn(await at(page, 1100))).toEqual(seen); expect(await looks(page)).toEqual(colours);
      // Alone, a hidden part still shows nothing, and a part in no scene comes back only when it may.
      await page.evaluate(() => window.__motion.only(["box", "word"])); expect(shownIn(await at(page, 1100))).toEqual(seen); await page.evaluate(() => window.__motion.only(null)); expect(shownIn(await at(page, 500))).toEqual(seen.filter((p) => p === "word")); expect((await at(page, 1100)).free!.shown).toBe(true); await page.close();
      const html = await fromDisk(exportMotionHtml(spec, files), { reducedMotion: "reduce" }); await html.page.evaluate(() => player.ready()); const stage = (await html.page.locator(".sm-stage").boundingBox())!; expect(shownIn(await html.page.evaluate(readBoxes, ".sm-stage"))).toEqual(seen); await expect.poll(() => looks(html.page, stage.x, stage.y)).toEqual(colours); await html.page.close();
      const react = await hydrated(exportMotionReact(spec, files, { name: "Piece" }), "Piece", [{}], { reducedMotion: "reduce" }); expect(shownIn(react.first)).toEqual(seen.filter((p) => p !== "word")); expect(shownIn(await react.page.evaluate(readBoxes, "#n0 .sm-stage"))).toEqual(seen); await expect.poll(() => looks(react.page)).toEqual(colours); expect(await react.page.evaluate(() => window.errors)).toEqual([]); await react.page.close();
      const film = join(tmpDir("stash-motion-"), "a.mp4"); await exportMp4({ html: motionPage(spec, urls) }, { width: 640, height: 360, fps: 10, out: film }); let n = 0;
      for await (const f of streamFrames(await openVideo(film), { width: 640, height: 360, pix: "rgb24" })) { if (n++ !== 11) continue; expect([[50, 50], [490, 90]].map(([x, y]) => [0, 1, 2].map((c) => (f.data[(y! * 640 + x!) * 3 + c]! > 100 ? 1 : 0)).join(""))).toEqual(colours); break; }
    }
    // In a component the words follow the prop, both ways.
    const { page } = await hydrated(exportMotionReact(before, files, { name: "Piece" }), "Piece", [{}, { clipSrc: urls["slot:clip"] }, { clipSrc: "", labelText: "Hi" }], { reducedMotion: "reduce" }), each = async () => Promise.all([0, 1, 2].map(async (i) => shownIn(await page.evaluate(readBoxes, `#n${i} .sm-stage`)).length)); expect(await each()).toEqual([0, 4, 4]);
    await page.evaluate((src) => window.draw([{ clipSrc: src }, {}, {}]), urls["slot:clip"]); await expect.poll(each).toEqual([4, 0, 0]); await page.close(); clean();
  }, 120_000);

  it("starts silent and offers sound on a click", async () => {
    const { page, requests } = await fromDisk(exportMotionHtml(footage(), footageFiles));
    await page.evaluate(() => player.ready()); await page.waitForFunction(() => player.currentMs() > 100);
    expect(await page.evaluate(() => document.querySelector("audio").paused)).toBe(true);
    await page.evaluate(() => player.seek(0)); await page.click("body > button"); await page.waitForFunction(() => !document.querySelector("audio").paused && document.querySelector("audio").currentTime > 0.05);
    expect(await page.textContent("body > button")).toBe("Turn sound off"); await page.click("body > button"); expect(await page.evaluate(() => document.querySelector("audio").paused)).toBe(true); expect(requests).toHaveLength(1);
    const stage = await page.locator(".sm-stage").boundingBox(); await page.evaluate(() => player.pause());
    for (const [ms, want] of [[2500, "001"], [1100, "010"], [500, "111"]] as const) { await page.evaluate((t) => player.seek(t), ms); expect(await pixel(page, stage!.x + 50, stage!.y + 50), `at ${ms} ms`).toBe(want); }
    await page.close(); clean();
  });

  it("plays on load, answers a press and lets go, and shows a still for reduced motion", async () => {
    const out = exportMotionHtml(good(card())), { page } = await fromDisk(out);
    await page.waitForFunction(() => !player.playing() && player.currentMs() === 1000);
    const button = await page.locator('[data-part="add"]').boundingBox(); await page.mouse.move(button!.x + 5, button!.y + 5); await page.mouse.down(); await page.waitForFunction(() => player.currentMs() === 1150); expect(await page.textContent('[data-part="count"]')).toBe("1");
    await page.mouse.up(); await page.waitForFunction(() => player.currentMs() === 1000); expect(await page.textContent('[data-part="count"]')).toBe("0"); await page.close();
    const still = await fromDisk(out, { reducedMotion: "reduce" }); await still.page.waitForTimeout(100); expect(await still.page.evaluate(() => [player.currentMs(), player.playing()])).toEqual([1000, false]); await still.page.close(); clean();
  });

  it("follows click, hover, loop, view and scroll", async () => {
    const marks = [{ id: "a", t: 0, label: "A" }, { id: "b", t: 200, label: "B" }], make = (i: object) => exportMotionHtml(good({ ...card(), markers: marks, interactions: [{ id: "i", from: "a", to: "b", ...i }] }));
    const settled = (page: Page, ms: number) => page.waitForFunction((t) => player.currentMs() === t && !player.playing(), ms, { timeout: 5000 });
    let { page } = await fromDisk(make({ trigger: "click", part: "add" }));
    await page.click('[data-part="add"]'); await settled(page, 200); await page.click('[data-part="add"]'); await settled(page, 0); await page.focus('[data-part="add"]'); await page.keyboard.press("Enter"); await settled(page, 200); await page.close();
    ({ page } = await fromDisk(make({ trigger: "hover", part: "card" }))); await page.hover('[data-part="title"]'); await settled(page, 200); await page.mouse.move(690, 490); await settled(page, 0); await page.close();
    ({ page } = await fromDisk(make({ trigger: "loop" }))); await page.evaluate(() => { window.seen = []; const tick = () => { window.seen.push(player.currentMs()); window.requestAnimationFrame(tick); }; tick(); }); await page.waitForFunction(() => window.seen.filter((t: number, i: number, all: number[]) => i > 0 && t < all[i - 1]!).length >= 3); await page.close();
    ({ page } = await fromDisk(make({ trigger: "inview" }))); await settled(page, 200); await page.close();
    ({ page } = await fromDisk(make({ trigger: "scroll" }))); await page.evaluate(() => { document.body.style.cssText = "display:block;align-content:start;height:3000px;padding-top:1000px"; window.scrollTo(0, 0); window.dispatchEvent(new window.Event("resize")); }); await settled(page, 0); await page.evaluate(() => window.scrollTo(0, 900)); await page.waitForFunction(() => player.currentMs() > 60 && player.currentMs() < 190); await page.evaluate(() => window.scrollTo(0, 2000)); await settled(page, 200); await page.close();
    clean();
  }, 30_000);

  const lefts = (page: Page, root = ".sm-stage") => page.evaluate((r) => ["one", "two", "three"].map((p) => Math.round(document.querySelector(`${r} [data-part="${p}"]`).getBoundingClientRect().x - document.querySelector(r).getBoundingClientRect().x)), root);
  const reach = (page: Page, want: number[], root?: string) => expect.poll(() => lefts(page, root), { timeout: 5000 }).toEqual(want);
  /** Drives two toggles and a hover with a press, the same way in any export, and returns every place it came to rest. */
  async function useToggles(page: Page, root: string) {
    const part = (p: string) => page.locator(`${root} [data-part="${p}"]`), seen: number[][] = [];
    const come = async (want: number[]) => { await reach(page, want, root); seen.push(await lefts(page, root)); };
    await come([10, 10, 10]);
    await part("one").click(); await part("two").click(); await come([110, 110, 10]);
    await part("three").hover(); await come([110, 110, 20]);
    await page.mouse.down(); await come([110, 110, 14]); await page.mouse.up(); await come([110, 110, 20]);
    await page.mouse.move(690, 490); await come([110, 110, 10]); await part("one").click(); await come([10, 110, 10]);
    return seen;
  }

  it("holds the states of owned parts apart, and reverses one without moving another", async () => {
    const { page } = await fromDisk(exportMotionHtml(good(toggles())));
    await page.waitForFunction(() => player.currentMs() === 400 && !player.playing());
    await useToggles(page, ".sm-stage"); expect(await page.evaluate(() => [player.currentMs(), player.playing()])).toEqual([400, false]);
    // Slowed down, so that it can be turned round on the way.
    await page.evaluate(() => player.setSpeed(0.25)); await page.click('[data-part="one"]'); await expect.poll(async () => (await lefts(page))[0]).toBeGreaterThan(30);
    await page.evaluate(() => document.querySelector('[data-part="one"]').click()); const turned = (await lefts(page))[0]!; expect(turned).toBeLessThan(100);
    await expect.poll(async () => (await lefts(page))[0]).toBeLessThan(turned - 5); expect((await lefts(page))[1]).toBe(110);
    await page.evaluate(() => player.setSpeed(1)); await reach(page, [10, 110, 10]);
    await page.close(); clean();
  });

  it("puts owned parts at rest on a seek, so that any time looks the same before and after a visit", async () => {
    const { page } = await fromDisk(exportMotionHtml(good(toggles())));
    let n = 7; const times = Array.from({ length: 12 }, () => (n = (n * 48271) % 2147483647) % 3001);
    const shown = async () => { const out: Boxes[] = []; for (const t of times) { await page.evaluate((ms) => player.seek(ms), t); out.push(await page.evaluate(readBoxes, ".sm-stage")); } return out; };
    await page.evaluate(() => player.ready()); const before = await shown();
    await page.evaluate(() => player.seek(400)); await page.click('[data-part="one"]'); await reach(page, [110, 10, 10]);
    await page.evaluate(() => player.setSpeed(0.2)); await page.click('[data-part="two"]'); await page.hover('[data-part="three"]'); await expect.poll(async () => (await lefts(page))[1]).toBeGreaterThan(15);
    expect(await shown()).toEqual(before); expect(await lefts(page)).toEqual([10, 10, 10]);
    // What was held or on the way is over: nothing moves again, and leaving does nothing.
    await page.mouse.move(690, 490); await page.waitForTimeout(150); expect(await lefts(page)).toEqual([10, 10, 10]);
    await page.evaluate(() => player.setSpeed(1)); await page.click('[data-part="one"]'); await reach(page, [110, 10, 10]);
    await page.close(); clean();
  });

  it("jumps between owned states for reduced motion", async () => {
    const { page } = await fromDisk(exportMotionHtml(good(toggles())), { reducedMotion: "reduce" });
    await page.click('[data-part="one"]'); expect(await lefts(page)).toEqual([110, 10, 10]);
    await page.click('[data-part="two"]'); expect(await lefts(page)).toEqual([110, 110, 10]);
    await page.click('[data-part="one"]'); expect(await lefts(page)).toEqual([10, 110, 10]);
    expect(await page.evaluate(() => [player.currentMs(), player.playing()])).toEqual([400, false]); await page.close(); clean();
  });

  /** The three toggles, each marked by its author in another way, with a panel that the first one opens. */
  const told = () => {
    const s = toggles(); s.html = '<div data-part="panel"><div data-part="one"></div><button data-part="two" role="switch" aria-label="Two" aria-checked="true"></button><button data-part="three" aria-label="Three" aria-expanded="false"></button><button data-part="four" aria-label="Four"></button><div data-part="more"><p data-part="words" data-slot="words"></p></div></div>';
    s.styles.four = { ...s.styles.three!, left: 200 }; s.styles.more = { position: "absolute", left: 200, top: 10, width: 80, height: 40 }; s.styles.words = { width: 80, height: 20 }; s.fit.words = { mode: "shrink" }; s.slots.push({ id: "words", kind: "text", value: "Open now" });
    s.tracks[3]!.keys.splice(2); s.tracks.push({ id: "more-in", target: { part: "more" }, prop: "opacity", keys: [{ t: 500, v: 0 }, { t: 700, v: 1, ease: "linear" }], source: { status: "estimated" } });
    s.interactions = [s.interactions[0]!, { ...s.interactions[1]!, owns: ["one", "more"] }, s.interactions[2]!, { id: "three-toggle", trigger: "click", part: "three", from: "c", to: "d", owns: ["three"] }, { id: "four-hover", trigger: "hover", part: "four", from: "ready", to: "a" }];
    return s;
  };
  it.each([["no-preference"], ["reduce"]] as const)("tells a screen reader which toggles are on, and puts back what was there (%s)", async (reducedMotion) => {
    const { page } = await fromDisk(exportMotionHtml(good(told())), { reducedMotion });
    const says = () => page.evaluate(() => [["one", "aria-pressed"], ["two", "aria-checked"], ["three", "aria-expanded"], ["more", "inert"]].map(([p, name]) => document.querySelector(`[data-part="${p}"]`).getAttribute(name)));
    const none = () => page.evaluate(() => [...document.querySelectorAll('[data-part="two"][aria-pressed],[data-part="three"][aria-pressed],[data-part="four"][aria-pressed],[data-part="panel"][aria-pressed]')].length);
    await page.waitForFunction(() => !player.playing()); expect(await says()).toEqual(["false", "true", "false", ""]);
    // The switch was on when nothing had been clicked, so a click turns it off. It is told at once, not when the move is over.
    for (const p of ["one", "two", "three"]) await page.click(`[data-part="${p}"]`);
    expect((await says()).slice(0, 3)).toEqual(["true", "false", "true"]); await expect.poll(async () => (await says())[3]).toBeNull();
    await page.evaluate(() => player.refresh()); expect(await says()).toEqual(["true", "false", "true", null]);
    // Another element in its place is told too, with the toggle still on.
    await page.evaluate(() => { const el = document.querySelector('[data-part="one"]'), other = el.cloneNode(); other.removeAttribute("aria-pressed"); el.replaceWith(other); player.refresh(); }); expect((await says())[0]).toBe("true");
    await page.click('[data-part="one"]'); expect((await says())[0]).toBe("false"); await expect.poll(async () => (await says())[3]).toBe("");
    await page.emulateMedia({ reducedMotion: reducedMotion === "reduce" ? "no-preference" : "reduce" }); await expect.poll(says).toEqual(["false", "true", "false", ""]);
    await page.click('[data-part="two"]'); expect((await says())[1]).toBe("false"); expect(await none()).toBe(0);
    await page.evaluate(() => player.destroy()); expect(await says()).toEqual([null, "true", "false", null]);
    await page.close(); clean();
  });

  it("behaves the same in the React export as in the HTML file", async () => {
    const s = toggles(); s.html = s.html.replace('data-part="panel">', 'data-part="panel"><p data-part="note" data-slot="note"></p>'); s.styles.note = { position: "absolute", left: 200, top: 10, width: 80, height: 20 }; s.fit.note = { mode: "shrink" }; s.slots.push({ id: "note", kind: "text", value: "Hello" });
    const spec = good(s), html = await fromDisk(exportMotionHtml(spec)), react = await hydrated(exportMotionReact(spec), "Toggles", [{}]);
    const want = await useToggles(html.page, ".sm-stage");
    expect(await useToggles(react.page, "#n0 .sm-stage")).toEqual(want); expect(await react.page.evaluate(() => window.errors)).toEqual([]);
    // New copy reads the page again, and a toggle that is on stays on.
    await react.page.evaluate(() => window.draw([{ note: "Changed" }])); await react.page.waitForFunction(() => document.querySelector('[data-part="note"]').textContent === "Changed"); await react.page.waitForTimeout(100);
    expect(await lefts(react.page, "#n0 .sm-stage")).toEqual([10, 110, 10]);
    await html.page.close(); await react.page.close(); clean();
  }, 60_000);

  it("keeps a hold on a touch screen from selecting text or moving the page, and lets a finger that passes scroll it", async () => {
    const s = toggles(); s.html = s.html.replace('aria-label="Three"></button>', '>Keep a finger here</button>'); s.fit.three = { mode: "shrink" };
    const { page } = await fromDisk(exportMotionHtml(good(s)), { hasTouch: true, isMobile: true }), cdp = await page.context().newCDPSession(page), third = async () => (await lefts(page))[2];
    await page.evaluate(() => { document.body.style.minHeight = "3000px"; document.body.style.placeContent = "start"; }); await page.waitForFunction(() => !player.playing());
    const box = (await page.locator('[data-part="three"]').boundingBox())!, x = box.x + 20, y = box.y + 15, touch = (type: string, ...touchPoints: object[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints } as never);
    const drag = async (wait: number) => { await touch("touchStart", { x, y }); await page.waitForTimeout(wait); for (let d = 4; d <= 80; d += 4) { await touch("touchMove", { x, y: y - d }); await page.waitForTimeout(8); } };
    await drag(700); await page.waitForTimeout(250);
    expect([await page.evaluate(() => [scrollY, String(getSelection())]), await third()]).toEqual([[0, ""], 14]);
    await touch("touchEnd"); await expect.poll(third).toBe(10);
    expect(await page.evaluate(() => { const c = getComputedStyle(document.querySelector('[data-part="three"]')), o = getComputedStyle(document.querySelector('[data-part="one"]')); return [c.touchAction, c.userSelect, o.touchAction, o.userSelect]; })).toEqual(["manipulation", "none", "auto", "auto"]);
    await drag(0); await touch("touchEnd"); await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(30); await expect.poll(third).toBe(10);
    await page.evaluate(() => player.destroy()); expect(await page.evaluate(() => getComputedStyle(document.querySelector('[data-part="three"]')).userSelect)).toBe("auto");
    await page.close(); clean();
  });

  it("tells of a toggle only what its click did, and keeps what its author said until then", async () => {
    const s = toggles(); s.html = s.html.replace('aria-label="Two"', 'aria-label="Two" role="checkbox" aria-checked="mixed"');
    // A hover that ends where the click would, on the same clock.
    s.interactions.splice(1, 0, { id: "one-hover", trigger: "hover", part: "one", from: "a", to: "b", owns: ["one"] });
    const { page } = await fromDisk(exportMotionHtml(good(s))), says = () => page.evaluate(() => [document.querySelector('[data-part="one"]').getAttribute("aria-pressed"), document.querySelector('[data-part="two"]').getAttribute("aria-checked")]);
    const click = (p: string) => page.evaluate((q) => document.querySelector(`[data-part="${q}"]`).click(), p);
    await page.waitForFunction(() => !player.playing()); expect(await says()).toEqual(["false", "mixed"]);
    await page.hover('[data-part="one"]'); await expect.poll(async () => (await lefts(page))[0]).toBe(110); expect(await says()).toEqual(["false", "mixed"]);
    await page.mouse.move(690, 490); await expect.poll(async () => (await lefts(page))[0]).toBe(10); await page.evaluate(() => player.refresh()); expect(await says()).toEqual(["false", "mixed"]);
    await click("one"); await click("two"); expect(await says()).toEqual(["true", "true"]); await expect.poll(() => lefts(page)).toEqual([110, 110, 10]);
    await page.evaluate(() => player.refresh()); await click("one"); await click("two"); expect(await says()).toEqual(["false", "false"]); await expect.poll(() => lefts(page)).toEqual([10, 10, 10]);
    await page.evaluate(() => player.refresh()); expect(await says()).toEqual(["false", "false"]);
    await page.evaluate(() => player.destroy()); expect(await says()).toEqual([null, "mixed"]);
    await page.close(); clean();
  });

  it("keeps the keyboard and a screen reader out of what a click has yet to open, unless what opens it is inside", async () => {
    const s = toggles(), fade = (id: string, target: { part: string } | { group: string }, t: number) => ({ id, target, prop: "opacity" as const, keys: [{ t, v: 0 }, { t: t + 200, v: 1, ease: "linear" as const }], source: { status: "estimated" as const } });
    s.html = '<div data-part="panel"><button data-part="one" aria-label="One"></button><button data-part="two" aria-label="Two"></button><button data-part="three" aria-label="Three"></button><div data-part="more"><button data-part="shut" aria-label="Shut"></button></div><p data-part="words" data-slot="words"></p></div>';
    s.styles.more = { position: "absolute", left: 200, top: 10, width: 80, height: 40 }; s.styles.shut = { width: 40, height: 20 }; s.styles.words = { position: "absolute", left: 200, top: 100, width: 90, height: 20 }; s.fit.words = { mode: "shrink" }; s.splits = { words: { by: "words" } }; s.slots.push({ id: "words", kind: "text", value: "Open now" });
    s.tracks.push(fade("more-in", { part: "more" }, 500), fade("words-in", { group: "words" }, 500), fade("two-in", { part: "two" }, 1100));
    const owns = ["one", "more", "words"]; s.interactions[1]!.owns = owns; s.interactions.splice(2, 0, { id: "shut", trigger: "click", part: "shut", from: "b", to: "a", returns: false, owns });
    const { page } = await fromDisk(exportMotionHtml(good(s))), inert = () => page.evaluate(() => [...document.querySelectorAll("[inert]")].map((el: any) => el.dataset.part)), focus = () => page.evaluate(() => document.activeElement.dataset.part ?? "");
    const round = async () => { await page.evaluate(() => document.activeElement.blur()); const seen = new Set<string>(); for (let n = 0; n < 6; n++) { await page.keyboard.press("Tab"); seen.add(await focus()); } seen.delete(""); return [...seen].sort(); };
    await page.waitForFunction(() => !player.playing()); expect(await inert()).toEqual(["more", "words"]); expect(await round()).toEqual(["one", "three", "two"]);
    await page.click('[data-part="one"]'); await expect.poll(inert).toEqual([]); expect(await round()).toEqual(["one", "shut", "three", "two"]);
    // Shut from the inside, with the focus there: it does not stay on what nobody can see.
    await page.focus('[data-part="shut"]'); await page.keyboard.press("Enter"); await expect.poll(inert).toEqual(["more", "words"]); await expect.poll(focus).toBe(""); expect(await page.evaluate(() => document.querySelector('[data-part="one"]').getAttribute("aria-pressed"))).toBe("false");
    await page.click('[data-part="one"]'); await expect.poll(inert).toEqual([]); await page.click('[data-part="one"]'); await expect.poll(inert).toEqual(["more", "words"]);
    await page.evaluate(() => player.destroy()); expect(await inert()).toEqual([]);
    await page.close(); clean();
  });

  it("counts how long each finger has stayed, and switches on a press that stays on only when it was no swipe", async () => {
    const s = toggles(); s.interactions = [s.interactions[0]!, { ...s.interactions[4]!, returns: false }]; s.tracks[3]!.keys.splice(0, 2);
    const { page } = await fromDisk(exportMotionHtml(good(s)), { hasTouch: true, isMobile: true }), cdp = await page.context().newCDPSession(page), third = async () => (await lefts(page))[2], scrolled = () => page.evaluate(() => scrollY);
    await page.evaluate(() => { document.body.style.minHeight = "3000px"; document.body.style.placeContent = "start"; }); await page.waitForFunction(() => !player.playing());
    const box = (await page.locator('[data-part="three"]').boundingBox())!, x = box.x + 10, y = box.y + 15, touch = (type: string, ...touchPoints: object[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints } as never);
    const swipe = async (then: () => Promise<unknown> = async () => {}) => { await touch("touchStart", { x, y }); await then(); for (let d = 4; d <= 80; d += 4) { await touch("touchMove", { x, y: y - d }); await page.waitForTimeout(8); } await touch("touchEnd"); await page.waitForTimeout(400); };
    await swipe(); expect(await scrolled()).toBeGreaterThan(30); expect(await third()).toBe(10);
    // The page is read again while the finger is on its way.
    await page.evaluate(() => scrollTo(0, 0)); await swipe(() => page.evaluate(() => player.refresh())); expect(await scrolled()).toBeGreaterThan(30); expect(await third()).toBe(10);
    // A tap switches it on, and so does a finger that stays.
    await page.evaluate(() => scrollTo(0, 0)); await touch("touchStart", { x, y }); await touch("touchEnd"); await expect.poll(third).toBe(14);
    await page.evaluate(() => { void player.seek(400); }); await expect.poll(third).toBe(10); await touch("touchStart", { x, y }); await expect.poll(third).toBe(14); await touch("touchEnd");
    await page.close(); clean();
  });

  it("lets go of a press only for the pointer or key that began it, and for a cancel or a lost focus", async () => {
    const { page } = await fromDisk(exportMotionHtml(good(toggles())), { hasTouch: true }), cdp = await page.context().newCDPSession(page), box = (await page.locator('[data-part="three"]').boundingBox())!;
    const button = { x: box.x + 20, y: box.y + 15, id: 1 }, other = { x: box.x + 200, y: box.y + 15, id: 2 }, touch = (type: string, ...touchPoints: object[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints } as never), third = async () => (await lefts(page))[2];
    const holds = async () => { await page.waitForTimeout(250); expect(await third()).toBe(14); }, comes = (x: number) => expect.poll(third, { timeout: 5000 }).toBe(x);
    await page.waitForFunction(() => !player.playing());
    // Two fingers: the second one comes and goes beside the button. A tap leaves no hover behind.
    await touch("touchStart", button); await comes(14); await touch("touchStart", button, other); await touch("touchMove", button); await holds(); await touch("touchEnd"); await comes(10); await page.waitForTimeout(500); expect(await third()).toBe(10);
    await touch("touchStart", button); await comes(14); await touch("touchCancel"); await comes(10); await page.waitForTimeout(500); expect(await third()).toBe(10);
    // Keyboard: another key, or the mouse beside it.
    await page.focus('[data-part="two"]'); await page.keyboard.press("Tab"); await comes(20);
    await page.keyboard.down(" "); await comes(14); await page.keyboard.press("Shift"); await holds();
    await page.evaluate(() => window.dispatchEvent(new window.PointerEvent("pointerup", { pointerId: 1 }))); await holds(); await page.keyboard.up(" "); await comes(20);
    await page.keyboard.down("Enter"); await comes(14); await page.evaluate(() => document.activeElement.blur()); await comes(10); await page.keyboard.up("Enter");
    // Mouse and pen: a key that is let go meanwhile.
    for (const pointerType of ["mouse", "pen"]) {
      const at = (type: string, p: { x: number; y: number }) => cdp.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1, pointerType } as never);
      await at("mouseMoved", button); await comes(20); await at("mousePressed", button); await comes(14); await page.keyboard.press("Shift"); await holds();
      await at("mouseReleased", button); await comes(20); await at("mouseMoved", { x: 690, y: 490 }); await comes(10);
    }
    await page.close(); clean();
  }, 60_000);

  it.each(["owned", "shared"])("shows the hover again after a press on it, and rest after leaving (parts: %s)", async (kind) => {
    const s = toggles(); if (kind === "shared") { s.interactions = s.interactions.slice(3).map(({ owns: _, ...i }) => i); }
    // Where the press starts does not look like rest here, and leaving still does.
    s.tracks.at(-1)!.keys[2]!.v = 6;
    for (const reducedMotion of [undefined, "reduce"] as const) {
      const { page } = await fromDisk(exportMotionHtml(good(s)), reducedMotion && { reducedMotion }), third = async () => (await lefts(page))[2], comes = async (x: number) => { await expect.poll(third, { timeout: 5000 }).toBe(x); await page.waitForTimeout(200); expect(await third()).toBe(x); };
      const over = () => page.hover('[data-part="three"]'), away = () => page.mouse.move(690, 490);
      for (let n = 0; n < 2; n++) { await over(); await comes(20); await page.mouse.down(); await comes(14); await page.mouse.up(); await comes(20); await away(); await comes(10); }
      await over(); await page.mouse.down(); await comes(14); await away(); await comes(14); await page.mouse.up(); await comes(10);
      // Leaving while the press is still on its way back.
      await over(); await page.mouse.down(); await comes(14); await page.mouse.up(); await away(); await comes(10);
      // A time that was set stays, whatever is let go after it.
      await over(); await page.mouse.down(); await comes(14); await page.evaluate(() => player.seek(400)); await page.mouse.up(); await page.waitForTimeout(300); expect(await page.evaluate(() => player.currentMs())).toBe(400);
      await page.close();
    }
    // A finger never hovers, so nothing comes back after it.
    const { page } = await fromDisk(exportMotionHtml(good(s)), { hasTouch: true }), third = async () => (await lefts(page))[2], box = (await page.locator('[data-part="three"]').boundingBox())!, cdp = await page.context().newCDPSession(page);
    const touch = (type: string, ...touchPoints: object[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints } as never);
    for (let n = 0; n < 2; n++) {
      await touch("touchStart", { x: box.x + 20, y: box.y + 15 }); await expect.poll(third, { timeout: 5000 }).toBe(14); await touch("touchEnd");
      await expect.poll(third, { timeout: 5000 }).not.toBe(14); await page.waitForTimeout(700); expect(await third()).toBe(10);
    }
    await page.close();
    clean();
  }, 60_000);

  it("keeps a press through new copy in the component, and lets go of it after", async () => {
    const s = toggles(); s.html = s.html.replace('data-part="panel">', 'data-part="panel"><p data-part="note" data-slot="note"></p>'); s.styles.note = { position: "absolute", left: 200, top: 10, width: 80, height: 20 }; s.fit.note = { mode: "shrink" }; s.slots.push({ id: "note", kind: "text", value: "Hello" });
    const { page } = await hydrated(exportMotionReact(good(s)), "Toggles", [{}]), third = async () => (await lefts(page, "#n0 .sm-stage"))[2], comes = (x: number) => expect.poll(third, { timeout: 5000 }).toBe(x);
    const redraw = async (note: string) => { await page.evaluate((n) => window.draw([{ note: n }]), note); await page.waitForFunction((n) => document.querySelector('[data-part="note"]').textContent === n, note); await page.waitForTimeout(100); };
    await page.hover('#n0 [data-part="three"]'); await comes(20); await page.mouse.down(); await comes(14); await redraw("One"); expect(await third()).toBe(14); await page.mouse.up(); await comes(20); await page.mouse.move(690, 490); await comes(10);
    await page.focus('#n0 [data-part="three"]'); await page.keyboard.down("Enter"); await comes(14); await redraw("Two"); await page.keyboard.press("Shift"); await page.waitForTimeout(200); expect(await third()).toBe(14); await page.keyboard.up("Enter"); await expect.poll(third, { timeout: 5000 }).not.toBe(14);
    expect(await page.evaluate(() => window.errors)).toEqual([]); await page.close(); clean();
  }, 60_000);

  const make = (...interactions: object[]) => exportMotionHtml(good({ ...card(), markers: marks(["a", 0], ["b", 200], ["c", 400]), interactions })), click = { id: "c", trigger: "click", part: "card", from: "a", to: "b" };
  const hold = (page: Page, part: string, key: string) => page.evaluate(([p, k]) => { const el = document.querySelector(`[data-part="${p}"]`); el.focus(); return [false, true, true].map((repeat) => !el.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, repeat, bubbles: true, cancelable: true }))); }, [part, key]);
  it("answers a key that is kept down once, and never scrolls the page with it", async () => {
    const { page } = await fromDisk(make(click)), settled = (ms: number) => page.waitForFunction((t) => player.currentMs() === t && !player.playing(), ms, { timeout: 3000 });
    expect(await hold(page, "card", " ")).toEqual([true, true, true]); await settled(200); expect(await hold(page, "card", "Enter")).toEqual([true, true, true]); await settled(0); await page.close();
    // A button repeats Enter by itself.
    const native = await fromDisk(make({ ...click, part: "add" })); await native.page.focus('[data-part="add"]'); for (let i = 0; i < 4; i++) await native.page.keyboard.down("Enter"); await native.page.keyboard.up("Enter"); await native.page.waitForFunction(() => player.currentMs() === 200 && !player.playing(), undefined, { timeout: 3000 }); await native.page.close();
    clean();
  });
  it("does not scroll the page while a part that is no button is pressed with Space", async () => {
    const press = await fromDisk(make({ ...click, trigger: "press" })); expect(await hold(press.page, "card", " ")).toEqual([true, true, true]); await press.page.waitForFunction(() => player.currentMs() === 200); await press.page.close(); clean();
  });

  it("names a part that is clicked or pressed a button, whatever else it reacts to", async () => {
    const hover = { id: "h", trigger: "hover", part: "card", from: "a", to: "b" }, act = (trigger: string) => ({ id: "x", trigger, part: "card", from: "b", to: "c" }), look = (page: Page) => page.evaluate(() => { const el = document.querySelector('[data-part="card"]'); return [el.getAttribute("role"), el.getAttribute("tabindex")]; });
    const plain = card(); plain.html = plain.html.replace('role="group" ', "");
    for (const [html, role, ...interactions] of [[plain.html, "button", hover, act("click")], [plain.html, "button", act("press"), hover], [plain.html, null, hover], [card().html, "group", hover, act("click")]] as const) {
      const { page } = await fromDisk(exportMotionHtml(good({ ...plain, html, markers: marks(["a", 0], ["b", 200], ["c", 400]), interactions })));
      expect(await look(page)).toEqual([role, "0"]); await page.evaluate(() => player.refresh()); expect(await look(page)).toEqual([role, "0"]); await page.evaluate(() => player.destroy()); expect(await look(page)).toEqual([role === "group" ? "group" : null, null]); await page.close();
    }
    clean();
  });

  /** A font that comes with Next.js, so that none is kept here. */
  const testFont = () => { const dir = join(dirname(need.resolve("next/package.json")), "dist/compiled/@vercel/og"); return readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith(".ttf"))!)); };
  it("waits for a supplied font, uses it, and names one that is broken", async () => {
    const font = testFont();
    const s = ad(); s.brand!.fonts.display = { stack: "monospace", files: [{ media: { root: "store", path: "f.ttf" }, weight: [100, 900], style: "normal" }] };
    const spec = good({ ...s, scenes: [], background: "#ffffff", tracks: [], splits: {}, html: '<p data-part="price" data-slot="price"></p>', styles: { price: { ...s.styles.price, color: "#000000", x: 60, y: 50, width: 480, height: 210 } }, fit: { price: { mode: "stretch" } } });
    const page = await capture(spec, { "font:display:0": data(font, "font/ttf") }), own = await page.evaluate(() => document.querySelector('[data-part="price"]').style.transform), ink = await inkBox(page), plain = await capture(spec);
    expect(own).not.toBe(await plain.evaluate(() => document.querySelector('[data-part="price"]').style.transform)); for (const [got, want] of [[ink.l, 60], [ink.r, 540], [ink.t, 50], [ink.b, 260]] as const) expect(Math.abs(got - want)).toBeLessThan(3.6);
    const broken = await browser.newPage(); await broken.setContent(motionPage(spec, { "font:display:0": data(new Uint8Array(20), "font/ttf") }));
    expect(await broken.evaluate(() => window.__motion.ready().then(() => "ready", (e: Error) => e.message))).toContain("cannot be loaded"); await broken.close(); await page.close(); await plain.close(); clean();
  });

  it.each([true, false])("loads media from an allowed origin (byte ranges: %s)", async (ranges) => {
    const page = await browser.newPage({ viewport: { width: 700, height: 500 } }), origin = "https://media.test", bodies: Record<string, [Uint8Array, string]> = { "/c.webm": [COLOUR_CLIP, "video/webm"], "/h.gif": [HALVES, "image/gif"] };
    await page.route(`${origin}/**`, (route) => {
      const [bytes, type] = bodies[new URL(route.request().url()).pathname]!, m = ranges ? /bytes=(\d+)-(\d*)/.exec(route.request().headers().range ?? "") : null, from = Number(m?.[1] ?? 0), to = m?.[2] ? Number(m[2]) : bytes.length - 1;
      return route.fulfill({ status: m ? 206 : 200, contentType: type, headers: m ? { "accept-ranges": "bytes", "content-range": `bytes ${from}-${to}/${bytes.length}` } : {}, body: Buffer.from(bytes.subarray(from, to + 1)) });
    });
    const urls = { "slot:clip": `${origin}/c.webm`, "slot:photo": `${origin}/h.gif` };
    await page.setContent(motionPage(footage(), urls, { mediaOrigins: [origin] })); if (ranges) await page.evaluate(() => window.__motion.ready());
    if (!ranges) { expect(await page.evaluate(() => window.__motion.seek(2500).then(() => "shown", (e: Error) => e.message))).toContain("byte range"); await page.close(); return; }
    for (const [ms, want] of [[2500, "001"], [1100, "010"], [2900, "001"]] as const) { await page.evaluate((t) => window.__motion.seek(t), ms); expect(await pixel(page, 50, 50), `at ${ms} ms`).toBe(want); }
    expect(await pixel(page, 210, 25)).toBe("001"); await page.close();
    const shut = await browser.newPage(); let asked = 0; await shut.route(`${origin}/**`, (route) => { asked++; return route.abort(); }); await shut.setContent(motionPage(footage(), urls)); expect(await shut.evaluate(() => window.__motion.ready().then(() => "ready", () => "refused"))).toBe("refused"); expect(asked).toBe(0); await shut.close();
  });

  it.each([true, false])("needs a cross-origin font to be shared by its server (shared: %s)", async (shared) => {
    const s = ad(); s.brand!.fonts.display = { stack: "monospace", files: [{ media: { root: "store", path: "f.ttf" }, weight: 400, style: "normal" }] };
    // A real server: a mocked answer gets the sharing header added for it.
    const server = createServer((_, res) => { res.writeHead(200, { "content-type": "font/ttf", ...(shared ? { "access-control-allow-origin": "*" } : {}) }); res.end(testFont()); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(), origin = `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}`, page = await browser.newPage();
    try {
      await page.setContent(motionPage(good(s), { "font:display:0": `${origin}/f.ttf` }, { mediaOrigins: [origin] }));
      const said = await page.evaluate(() => window.__motion.ready().then(() => "ready", (e: Error) => e.message)); if (shared) expect(said).toBe("ready"); else expect(said).toContain("cannot be loaded");
    } finally { await page.close(); await new Promise((resolve) => server.close(resolve)); }
  });

  // React, from the copy the web app uses. Its modules are put in the page by hand, so no bundler takes part.
  const need = createRequire(fileURLToPath(new URL("../../../apps/web/package.json", import.meta.url))), needDom = createRequire(need.resolve("react-dom/package.json"));
  const compiled = (tsx: string) => ts.transpileModule(tsx, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const evaluate = (code: string) => { const module = { exports: {} as Record<string, any> }; new Function("module", "exports", "require", code)(module, module.exports, need); return module.exports; };
  const cjs = (id: string, name: string, from = need) => readFileSync(join(dirname(from.resolve(`${id}/package.json`)), "cjs", `${name}.development.js`), "utf8");
  const bundle = (component: string) => {
    const modules: Record<string, string> = { react: cjs("react", "react"), "react/jsx-runtime": cjs("react", "react-jsx-runtime"), scheduler: cjs("scheduler", "scheduler", needDom), "react-dom": cjs("react-dom", "react-dom"), "react-dom/client": cjs("react-dom", "react-dom-client"), component };
    return `window.process={env:{NODE_ENV:"development"}};const defs={${Object.entries(modules).map(([id, code]) => `${JSON.stringify(id)}:function(module,exports,require){${code}\n}`).join(",")}},cache={};window.need=(id)=>{if(!cache[id]){cache[id]={exports:{}};defs[id](cache[id],cache[id].exports,window.need)}return cache[id].exports};`.replaceAll("</script", "<\\/script");
  };
  async function hydrated(out: MotionExport, name: string, propsList: Record<string, string>[], o: Parameters<typeof open>[1] = {}) {
    const code = compiled(String(out.files[0]!.content)), React = need("react"), app = (R: any, C: any, list: object[]) => R.createElement(R.StrictMode, null, list.map((props, i) => R.createElement("section", { key: i, id: `n${i}` }, R.createElement(C, props))));
    const server: string = need("react-dom/server").renderToString(app(React, evaluate(code)[name], propsList));
    const page = await open(`<!doctype html><body style="margin:0"><div id="root">${server}</div><script>${bundle(code)}</script></body>`, { width: 1000, ...o }), first = await page.evaluate(readBoxes, "#n0 .sm-stage");
    await page.evaluate(([component, list]) => {
      const R = window.need("react"), C = window.need("component")[component as string], tree = (all: object[]) => R.createElement(R.StrictMode, null, all.map((props, i) => R.createElement("section", { key: i, id: `n${i}` }, R.createElement(C, props))));
      window.errors = []; window.root = window.need("react-dom/client").hydrateRoot(document.getElementById("root"), tree(list as object[]), { onRecoverableError: (e: Error) => window.errors.push(String(e)) }); window.draw = (all: object[]) => window.root.render(tree(all));
    }, [name, propsList] as const);
    await page.waitForFunction(() => document.querySelector("#n0 .sm-stage").hasAttribute("style"));
    return { page, server, first };
  }

  it("renders the React component on the server, takes it over in the browser, twice on one page", async () => {
    const out = exportMotionReact(good(ad())), { page, server, first } = await hydrated(out, "AutumnAd", [{}, { headline: "Another & longer line", kicker: "Hello" }]), preview = await capture(good(ad()));
    expect(server).toContain('data-part="headline.5"'); expect(server).toContain("Shop now"); expect(await page.evaluate(() => window.errors)).toEqual([]);
    const start = await at(preview, 0), pick = (b: Boxes) => Object.fromEntries(["open", "offer", "close", "headline.0", "cta"].map((p) => [p, { shown: b[p]!.shown, opacity: b[p]!.opacity }])); expect(pick(first)).toEqual(pick(start));
    // The whole piece plays once on load; its end is a place both can be compared at without a handle.
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#n1 [data-part="offer"]')).visibility === "hidden" && getComputedStyle(document.querySelector('#n1 [data-part="close"]')).visibility === "visible" && getComputedStyle(document.querySelector('#n1 [data-part="cta"]')).backgroundColor === "rgb(209, 73, 91)", undefined, { timeout: 15_000 });
    await page.waitForTimeout(1500); expect(await page.evaluate(readBoxes, "#n0 .sm-stage")).toEqual(await at(preview, 6000)); expect(await page.evaluate(() => document.querySelectorAll('#n1 [data-part^="headline."]').length)).toBe(18);
    await page.evaluate(() => window.draw([{ headline: "Short" }])); await page.waitForFunction(() => document.querySelectorAll('[data-part^="headline."]').length === 5 && !document.querySelector("#n1"));
    await page.close(); await preview.close(); clean();
  }, 60_000);

  it("stops asking for frames when a playing component is removed", async () => {
    const spec = good({ ...card(), markers: [{ id: "a", t: 0, label: "A" }, { id: "b", t: 1000, label: "B" }], interactions: [{ id: "i", trigger: "loop", from: "a", to: "b" }] }), { page } = await hydrated(exportMotionReact(spec), "ListCard", [{}]);
    await page.evaluate(() => { window.asked = 0; const raf = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = (f: unknown) => { window.asked++; return raf(f); }; });
    await page.waitForFunction(() => window.asked > 5); // It really is playing.
    await page.evaluate(() => window.root.unmount()); const asked = await page.evaluate(() => window.asked); await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.asked)).toBe(asked); expect(await page.evaluate(() => document.getElementById("root").childNodes.length)).toBe(0); expect(await page.evaluate(() => window.errors)).toEqual([]);
    await page.close(); clean();
  });

  it("shows footage in the React component, cropped and silent", async () => {
    for (const [t, want] of [[1100, "010"], [2500, "001"]] as const) {
      const spec = good({ ...footage(), markers: [{ id: "here", t, label: "Here" }], interactions: [], stillAt: "here" }), { page } = await hydrated(exportMotionReact(spec, footageFiles, { name: "Footage" }), "Footage", [{}], { reducedMotion: "reduce" });
      await expect.poll(() => pixel(page, 50, 50), { timeout: 5000 }).toBe(want); expect(await pixel(page, 210, 25)).toBe("001"); expect(await page.evaluate(() => document.querySelector("audio").paused)).toBe(true); expect(await page.evaluate(() => window.errors)).toEqual([]); await page.close();
    }
    clean();
  });

  it("shows the React component at the same boxes as the preview along the way", async () => {
    // The handle is not part of the component, so the piece is made to rest at the time to compare.
    for (const t of [150, 420, 1100, 1400]) {
      const spec = good({ ...card(), markers: [...card().markers, { id: "here", t, label: "Here" }], stillAt: "here" }), { page } = await hydrated(exportMotionReact(spec), "ListCard", [{}], { reducedMotion: "reduce" }), preview = await capture(spec);
      expect(await page.evaluate(readBoxes, "#n0 .sm-stage")).toEqual(await at(preview, t)); expect(await page.evaluate(() => window.errors)).toEqual([]); await page.close(); await preview.close();
    }
    clean();
  }, 60_000);

  // Timing, waiting and letting go
  const marks = (...list: [string, number][]) => list.map(([id, t]) => ({ id, t, label: id })), hue = (page: Page) => pixel(page, 50, 50);
  /** One video in the corner, from its start, at its own speed. */
  const clipOnly = (over: Partial<MotionStudioSpec> = {}) => { const f = footage(); return good({ ...f, scenes: [], stillAt: undefined, slots: [{ ...f.slots[0], startMs: 0, inMs: 0, outMs: undefined, rate: 1, loop: false }, f.slots[1]], ...over }); };

  it("waits for the frame itself, however long it takes to be shown", async () => {
    const page = await capture(clipOnly(), assets);
    await page.evaluate(() => { const real = window.HTMLVideoElement.prototype.requestVideoFrameCallback; window.HTMLVideoElement.prototype.requestVideoFrameCallback = function (this: any, f: any) { return real.call(this, (...a: unknown[]) => window.setTimeout(() => { window.shown = true; f(...a); }, 300)); }; });
    expect(await page.evaluate(async () => { await window.__motion.seek(700); return window.shown === true; })).toBe(true); expect(await hue(page)).toBe("010"); await page.close(); clean();
  });
  it("does not wait for ever when the frame is shown before the seek is over", async () => {
    const page = await capture(clipOnly(), assets);
    // The only call comes during the seek, as when the frame was painted a moment too soon.
    await page.evaluate(() => { window.HTMLVideoElement.prototype.requestVideoFrameCallback = function (this: any, f: any) { if (window.during === undefined) window.queueMicrotask(() => { window.during = this.seeking; f(0, {}); }); return 0; }; });
    expect(await page.evaluate(() => Promise.race([window.__motion.seek(700).then(() => "shown"), new Promise((r) => window.setTimeout(() => r("hangs"), 2000))]))).toBe("shown"); expect(await page.evaluate(() => window.during)).toBe(true); expect(await hue(page)).toBe("010"); await page.close(); clean();
  });
  /** How often the video is moved for each of these times, one after the other. */
  const moves = (page: Page, times: number[]) => page.evaluate(async (all) => { let n = 0; document.querySelector("video").addEventListener("seeking", () => n++); const out: number[] = []; for (const ms of all) { n = 0; await window.__motion.seek(ms); out.push(n); } return out; }, times);
  it("sends the frame of a video that has just come into view twice, or Chrome can lose it", async () => {
    // Chrome loses one only now and then, so this counts the moves. The scene of the video starts at 1000 ms.
    const scene = await capture(footage(), assets); expect(await moves(scene, [2500, 2700, 900, 2500, 2700])).toEqual([2, 1, 1, 2, 1]); expect(await hue(scene)).toBe("001"); await scene.close();
    for (const [prop, from, to] of [["opacity", 0, 1], ["x", -200, 0]] as const) {
      const page = await capture(clipOnly({ tracks: [{ id: "in", target: { part: "clip" }, prop, keys: [{ t: 0, v: from }, { t: 100, v: to, ease: "linear" }], source: { status: "estimated" } }] }), assets);
      expect(await moves(page, [700, 800]), prop).toEqual([2, 1]); await page.close();
    }
    // Cropped, the video is wider than the part that shows it, so it still reaches into the piece when the part is outside.
    const f = clipOnly(), cut = await capture(good({ ...f, slots: [{ ...f.slots[0], crop: { x: 0, y: 0, width: 0.5, height: 1 }, fit: "fill" } as never, f.slots[1]!], tracks: [{ id: "in", target: { part: "clip" }, prop: "x", keys: [{ t: 0, v: -100 }, { t: 400, v: -100, ease: "linear" }, { t: 500, v: 0, ease: "linear" }], source: { status: "estimated" } }] }), assets);
    expect(await moves(cut, [300, 700, 800])).toEqual([1, 2, 1]);
    // Overflow cuts nothing off at a parent that is no box of its own.
    for (const display of ["inline", "contents"]) {
      await cut.evaluate((how) => { const up = document.querySelector("video").parentElement; up.style.position = "static"; up.style.display = how; up.style.overflow = "hidden"; }, display); await cut.evaluate(() => window.__motion.only([])); await cut.evaluate(() => window.__motion.only(null));
      expect(await moves(cut, [700, 800]), display).toEqual([2, 1]);
    }
    // A page can hide the piece without telling the player.
    await cut.evaluate(async () => { document.body.style.display = "none"; await new Promise((r) => window.setTimeout(r, 600)); document.body.style.display = ""; });
    expect(await moves(cut, [900, 1000])).toEqual([2, 1]); await cut.close(); clean();
  });
  it("sends the frame again after whatever took it from the page", async () => {
    // The scene can start on the very frame that the hidden video already stands on.
    const scene = await capture(footage(), assets); expect((await moves(scene, [900, 1000, 1100])).slice(1)).toEqual([1, 1]); await scene.close();
    const page = await capture(clipOnly(), assets), hidden = () => page.evaluate(async () => { await window.__motion.only([]); await window.__motion.only(null); });
    await moves(page, [300, 400]); await hidden(); expect(await moves(page, [500, 600])).toEqual([2, 1]);
    // A move that another one replaced may or may not have shown its frame: one for it, and two for the one that replaced it.
    await page.evaluate(() => { void window.__motion.seek(700).catch(() => undefined); }); expect((await moves(page, [800, 900]))[1]).toBe(1);
    expect(await page.evaluate(async () => { let n = 0; document.querySelector("video").addEventListener("seeking", () => n++); void window.__motion.seek(1000).catch(() => undefined); await window.__motion.seek(1100); return n; })).toBe(3);
    // The same file again is a new one.
    await page.evaluate(async () => { const v = document.querySelector("video"), loaded = new Promise((r) => v.addEventListener("loadeddata", r, { once: true })); v.setAttribute("src", v.getAttribute("src")); await loaded; });
    expect(await moves(page, [1200, 1300])).toEqual([2, 1]); await page.close();
    const file = await fromDisk(exportMotionHtml(clipOnly(), footageFiles)); await file.page.evaluate(() => player.ready());
    expect(await file.page.evaluate(async () => {
      const v = document.querySelector("video"), time = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, "currentTime")!; let n = 0;
      Object.defineProperty(v, "currentTime", { configurable: true, get: () => time.get!.call(v), set: (t) => { n++; time.set!.call(v, t); } });
      await player.seek(100); player.play({ fromMs: 100, toMs: 1400, loop: true }); while (v.paused || player.currentMs() <= 100) await new Promise((r) => window.requestAnimationFrame(r)); n = 0; await player.seek(900); const after = n; n = 0; await player.seek(1000); return [after, n];
    })).toEqual([2, 1]);
    // Playing back moves the video step by step, and any of those frames may be lost.
    expect(await file.page.evaluate(async () => { let n = 0; await player.seek(900); document.querySelector("video").addEventListener("seeking", () => { if (!player.playing()) n++; }); player.play({ fromMs: 900, toMs: 700 }); while (player.playing()) await new Promise((r) => window.requestAnimationFrame(r)); for (let k = 0; k < 40 && n < 2; k++) await new Promise((r) => window.setTimeout(r, 50)); return n; })).toBeGreaterThan(1);
    await file.page.close(); clean();
  });
  it("goes to the same time of the footage with one move and with two", async () => {
    const page = await capture(footage(), assets);
    const [two, one] = await page.evaluate(async () => { const v = document.querySelector("video"), out: number[] = []; for (const ms of [2500, 2700, 2500]) { await window.__motion.seek(ms); out.push(Math.round(v.currentTime * 1e6)); } return [out[0], out[2]]; });
    expect(two).toBe(one); await page.close(); clean();
  });
  it("does not fail when the frame came in time and only sending it again takes too long", async () => {
    const page = await capture(footage(), assets);
    expect(await page.evaluate(async () => {
      const real = window.setTimeout; window.setTimeout = ((f: () => void, ms: number) => real(f, ms === 10_000 ? 1500 : ms)) as never;
      let n = 0; window.addEventListener("seeked", (e: Event) => { if (++n > 1) e.stopImmediatePropagation(); }, true);
      return [await window.__motion.seek(2500).then(() => "shown", (e: Error) => e.message), n];
    })).toEqual(["shown", 2]); expect(await hue(page)).toBe("001"); await page.close();
    // It does fail when the video loses its file in the middle of that, or when the frame never came.
    for (const lost of [true, false]) {
      const broken = await capture(footage(), assets);
      expect(await broken.evaluate(async (file) => {
        const real = window.setTimeout; window.setTimeout = ((f: () => void, ms: number) => real(f, ms === 10_000 ? 1500 : ms)) as never;
        const v = document.querySelector("video"); let n = 0; if (file) v.addEventListener("seeking", () => { if (++n === 2) { v.removeAttribute("src"); v.load(); } }); else v.requestVideoFrameCallback = () => 0;
        return window.__motion.seek(2500).then(() => "shown", (e: Error) => e.message);
      }, lost)).toMatch(/did not show its frame at 1250 ms/); await broken.close();
    }
    clean();
  });
  it("moves a new file to its frame also when it comes in the middle of a move", async () => {
    // The move of the old file ends without a word. The second move is the one that sends the frame again.
    for (const during of [1, 2]) for (const loading of [true, false]) {
      const page = await capture(clipOnly(), assets), said = await page.evaluate(async ([nth, fresh]) => {
        const v = document.querySelector("video"), swap = () => v.setAttribute("src", v.getAttribute("src")); await window.__motion.only([]); await window.__motion.only(null); if (fresh) swap();
        let n = 0; v.addEventListener("seeking", () => { if (++n === nth) swap(); });
        return window.__motion.seek(700).then(() => [n, v.readyState >= 2], (e: Error) => e.message);
      }, [during, loading] as const);
      expect(said, `${during} ${loading}`).toEqual([during + 2, true]); expect(await hue(page)).toBe("010"); await page.close();
    }
    clean();
  });
  it("leaves footage alone while something else on the page scrolls", async () => {
    const { page } = await fromDisk(exportMotionHtml(clipOnly({ markers: marks(["a", 0], ["b", 1000]), interactions: [{ id: "s", trigger: "scroll", from: "a", to: "b" }] }), footageFiles)); await page.evaluate(() => player.ready());
    expect(await page.evaluate(async () => {
      const box = document.createElement("div"), tall = document.createElement("p"), pause = () => new Promise((r) => window.setTimeout(r, 300)); tall.style.height = "900px"; box.style.width = box.style.height = "50px"; box.style.overflow = "auto"; box.append(tall); document.body.append(box);
      // The piece moved to make room for the box, so the first scroll event does move the video.
      let n = 0; document.querySelector("video").addEventListener("seeking", () => n++); box.scrollTop = 50; do { n = 0; await pause(); } while (n); for (const top of [100, 200, 300]) { box.scrollTop = top; await pause(); } return [n, box.scrollTop];
    })).toEqual([0, 300]); await page.close(); clean();
  });
  it("moves the video with every step of a drag", async () => {
    const page = await capture(clipOnly(), assets);
    expect(await page.evaluate(async () => { const video = document.querySelector("video"); let behind = 0; for (let ms = 20; ms <= 800; ms += 20) { void window.__motion.seek(ms).catch(() => undefined); await new Promise((r) => window.requestAnimationFrame(r)); behind = Math.max(behind, ms / 1000 - video.currentTime); } return behind; })).toBeLessThan(0.2);
    await page.close(); clean();
  });
  it("is ready also when it is asked while the video is being moved", async () => {
    const page = await capture(clipOnly(), assets);
    expect(await page.evaluate(async () => {
      const video = document.querySelector("video"); video.currentTime = 0.9; const noFrame = video.readyState < 2;
      return [noFrame, await Promise.race([window.__motion.ready().then(() => "ready"), new Promise((r) => window.setTimeout(() => r("waits for ever"), 5000))])];
    })).toEqual([true, "ready"]); await page.close(); clean();
  });
  it("moves footage even for a step smaller than a millisecond, and not when nothing changes", async () => {
    const page = await capture(clipOnly(), assets);
    const seeks = await page.evaluate(async () => { let n = 0; document.querySelector("video").addEventListener("seeking", () => n++); const out: number[] = []; for (const ms of [499.8, 500, 500, 700, 700]) { n = 0; await window.__motion.seek(ms); out.push(n); } return out; });
    expect(seeks.map((n) => n > 0)).toEqual([true, true, false, true, false]); expect(await hue(page)).toBe("010"); await page.close(); clean();
  });
  it("rejects a seek that a later one replaced, and any wait of a player that is gone", async () => {
    const page = await capture(clipOnly(), assets);
    expect(await page.evaluate(() => Promise.all([300, 700, 1200].map((ms) => window.__motion.seek(ms).then(() => "shown", (e: Error) => e.message))))).toEqual(["a later move replaced this one", "a later move replaced this one", "shown"]); expect(await hue(page)).toBe("001"); await page.close();
    // Nobody has to catch it: dragging a playhead makes many of these.
    const drag = await capture(clipOnly(), assets); await drag.evaluate(async () => { void window.__motion.seek(300); void window.__motion.seek(600); await window.__motion.seek(1200); }); await drag.close();
    const gone = await fromDisk(exportMotionHtml(clipOnly({ markers: marks(["a", 0], ["b", 200]), interactions: [{ id: "i", trigger: "click", from: "a", to: "b" }] }), footageFiles)); await gone.page.evaluate(() => player.ready());
    expect(await gone.page.evaluate(async () => {
      const video = document.querySelector("video"), live = new Set<string>(), add = video.addEventListener.bind(video), remove = video.removeEventListener.bind(video); let timers = 0;
      video.addEventListener = (t: string, f: unknown, o: unknown) => { live.add(t); add(t, f, o); }; video.removeEventListener = (t: string, f: unknown, o: unknown) => { live.delete(t); remove(t, f, o); };
      const set = window.setTimeout, clear = window.clearTimeout, open = new Set<number>(); window.setTimeout = (...a: any[]) => { const id = set(...(a as [any])); open.add(id); return id; }; window.clearTimeout = (id: number) => { open.delete(id); clear(id); };
      const wait = player.seek(900).then(() => "shown", (e: Error) => e.message); player.destroy(); timers = open.size; window.setTimeout = set; window.clearTimeout = clear; return [await wait, [...live], timers];
    })).toEqual(["the player was removed", [], 0]); await gone.page.close(); clean();
  });
  it("shows the in point of footage before anything has happened", async () => {
    const f = footage(), spec = good({ ...f, scenes: [], stillAt: undefined, slots: [{ ...f.slots[0], startMs: 0 }, f.slots[1]], markers: marks(["a", 0], ["b", 200]), interactions: [{ id: "i", trigger: "click", from: "a", to: "b" }] });
    const { page } = await hydrated(exportMotionReact(spec, footageFiles, { name: "Footage" }), "Footage", [{}]); await expect.poll(() => hue(page), { timeout: 3000 }).toBe("010"); await page.close();
    const html = await fromDisk(exportMotionHtml(spec, footageFiles)); const stage = await html.page.locator(".sm-stage").boundingBox(); await expect.poll(() => pixel(html.page, stage!.x + 50, stage!.y + 50), { timeout: 3000 }).toBe("010"); await html.page.close(); clean();
  });
  it("stops sound and motion when reduced motion is switched on, and stays still", async () => {
    const { page } = await fromDisk(exportMotionHtml(footage(), footageFiles)); await page.evaluate(() => player.ready()); await page.evaluate(() => player.seek(0)); await page.click("body > button"); await page.waitForFunction(() => !document.querySelector("audio").paused);
    await page.emulateMedia({ reducedMotion: "reduce" }); await page.waitForFunction(() => !player.playing()); expect(await page.evaluate(() => document.querySelector("audio").paused)).toBe(true); expect(await page.isVisible("body > button")).toBe(false);
    const still = await page.evaluate(() => player.currentMs()); await page.evaluate(() => { document.querySelector("body > button").click(); player.play({ fromMs: 0 }); }); await page.waitForTimeout(150);
    expect(await page.evaluate(() => [player.currentMs(), player.playing(), document.querySelector("audio").paused])).toEqual([still, false, true]); await page.close(); clean();
  });

  it("fits text the same whatever was shown before, when a part inside it changes width", async () => {
    const spec = good({ ...ad(), scenes: [], splits: {}, brand: undefined, slots: [], stillAt: undefined, background: "#ffffff", html: '<p data-part="line">One <span data-part="gap"></span> two</p>', styles: { line: { width: 200, height: 40, fontSize: 24 }, gap: { height: 10 } }, fit: { line: { mode: "shrink" } }, tracks: [{ id: "grow", target: { part: "gap" }, prop: "width", keys: [{ t: 0, v: 0 }, { t: 1000, v: 600 }], source: { status: "estimated" } }] });
    const page = await capture(spec), times = [0, 400, 1000], width = (b: Boxes) => b.gap!.w, first: number[] = []; for (const t of times) { const fresh = await capture(spec); first.push(width(await at(fresh, t))); await fresh.close(); }
    for (const i of [2, 0, 1, 0, 2, 1]) expect(width(await at(page, times[i]!)), `at ${times[i]} ms`).toBe(first[i]); expect(first[2]).toBeLessThan(200); await page.close(); clean();
  });
  it("keeps the turn of letters after measuring them again", async () => {
    const a = ad(); a.scenes = []; a.tracks = [{ id: "turn", target: { group: "headline" }, prop: "y", keys: [{ t: 0, v: 30 }], source: { status: "estimated" } }, { id: "grow", target: { part: "headline" }, prop: "width", keys: [{ t: 0, v: 560 }, { t: 1000, v: 100 }], source: { status: "estimated" } }];
    const page = await capture(good(a)); for (const t of [0, 500, 1000, 250]) { await at(page, t); expect(await page.evaluate(() => document.querySelector('[data-part="headline.0"]').style.transform)).toBe("translate(0px, 30px)"); } await page.close(); clean();
  });
  it("finds the way back when a hover ends while its button is still pressed", async () => {
    const { page } = await fromDisk(exportMotionHtml(good({ ...card(), markers: marks(["a", 0], ["b", 200], ["c", 400]), interactions: [{ id: "h", trigger: "hover", part: "add", from: "a", to: "b" }, { id: "p", trigger: "press", part: "add", from: "b", to: "c" }] })));
    const settled = (ms: number) => page.waitForFunction((t) => player.currentMs() === t && !player.playing(), ms, { timeout: 3000 }), over = async () => { const b = await page.locator('[data-part="add"]').boundingBox(); await page.mouse.move(b!.x + 40, b!.y + 18); }, away = () => page.mouse.move(690, 490);
    await over(); await settled(200); await page.mouse.down(); await settled(400); await away(); await settled(400); await page.mouse.up(); await settled(0);
    await over(); await page.mouse.down(); await settled(400); await away(); await over(); await settled(400); await page.mouse.up(); await settled(200); await away(); await settled(0); await page.close(); clean();
  }, 20_000);
  it("keeps time at five frames a second", async () => {
    const { page } = await fromDisk(exportMotionHtml(good({ ...card(), markers: marks(["a", 0], ["b", 1200]), interactions: [{ id: "i", trigger: "click", part: "add", from: "a", to: "b" }] })));
    expect(await page.evaluate(() => { window.requestAnimationFrame = (f: (t: number) => void) => window.setTimeout(() => f(window.performance.now()), 200); const from = window.performance.now(); document.querySelector('[data-part="add"]').click(); return new Promise<number>((resolve) => { const look = () => (player.currentMs() === 1200 ? resolve(window.performance.now() - from) : window.setTimeout(look, 10)); look(); }); })).toBeLessThan(1700); await page.close(); clean();
  });
  it("loops between its two markers and never outside them", async () => {
    const { page } = await fromDisk(exportMotionHtml(good({ ...card(), markers: marks(["a", 300], ["b", 500]), interactions: [{ id: "i", trigger: "loop", from: "a", to: "b" }] })));
    const seen = await page.evaluate(() => new Promise<number[]>((resolve) => { const out: number[] = []; const look = () => { out.push(player.currentMs()); if (out.filter((t, i) => i > 0 && t < out[i - 1]!).length >= 4) resolve(out); else window.requestAnimationFrame(look); }; look(); }));
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(300); expect(Math.max(...seen)).toBeLessThanOrEqual(500); expect(Math.max(...seen) - Math.min(...seen)).toBeGreaterThan(120); expect(await page.evaluate(() => player.playing())).toBe(true); await page.close(); clean();
  });
  it("fits a narrow place before the script runs, and covers it to the last row of pixels after", async () => {
    // White all over, on black: black at the lower edge is the ground showing through a height of 81.25 pixels.
    const c = card(); c.width = 400; c.height = 250; c.background = "#000000"; c.html = '<div data-part="card"></div>'; c.styles = { card: { width: 400, height: 250, background: "#ffffff" } }; c.fit = {}; c.tracks = []; c.slots = []; c.interactions = [];
    const out = exportMotionReact(good(c), {}, { name: "Narrow" }), code = compiled(String(out.files[0]!.content)), size = (page: Page) => page.evaluate(() => { const b = document.querySelector(".sm-stage").getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height * 100) / 100]; });
    const early = await open(`<!doctype html><body style="margin:0">${need("react-dom/server").renderToString(need("react").createElement(evaluate(code).Narrow, {}))}</body>`, { width: 130 }); expect(await size(early)).toEqual([130, 81.25]); await early.close();
    const { page } = await hydrated(out, "Narrow", [{}], { width: 130 }); expect(await size(page)).toEqual([130, 82]); expect(await pixel(page, 60, 80)).toBe("111");
    const last = (await page.screenshot({ clip: { x: 60, y: 81, width: 1, height: 1 } })).toString("base64"), white = (await page.screenshot({ clip: { x: 60, y: 40, width: 1, height: 1 } })).toString("base64"); expect(last).toBe(white); await page.close(); clean();
  });
  it("draws the first frame of every copy on the page, whatever comes after it", async () => {
    const a = ad(); a.scenes = []; const { page, first } = await hydrated(exportMotionReact(good(a)), "AutumnAd", [{}, { cta: "Other" }]); expect(first.cta!.colour).toBe("rgb(20, 33, 61)"); await page.close(); clean();
  });
  it("moves two copies on one page apart from each other", async () => {
    const spec = good({ ...card(), markers: marks(["a", 0], ["b", 200]), interactions: [{ id: "i", trigger: "click", part: "add", from: "a", to: "b" }] }), { page } = await hydrated(exportMotionReact(spec), "ListCard", [{}, {}]), rest = await page.evaluate(readBoxes, "#n0 .sm-stage");
    await page.click('#n1 [data-part="add"]'); await page.waitForFunction(() => getComputedStyle(document.querySelector('#n1 [data-part="row-a"]')).opacity !== "0"); await page.waitForTimeout(400);
    const two = await page.evaluate(readBoxes, "#n1 .sm-stage"); expect(await page.evaluate(readBoxes, "#n0 .sm-stage")).toEqual(rest); expect(two["row-a"]!.x).not.toBe(rest["row-a"]!.x); await page.close(); clean();
  });
});
