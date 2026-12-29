// @vitest-environment node
/** A very tall picture, such as a saved web page, comes back as a sheet of numbered stops the agent can ask for one by one. */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PICTURE_STOPS_MAX, type StashItem } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { post, tempStore } from "./helpers";

const dir = tempStore("view-long-page"), scratch = join(dir, "tmp"), library = join(dir, "library");
process.env.STASH_DATA_HOME = library;
mkdirSync(library);
writeFileSync(join(library, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
const { buildUserItem, getStore, saveUpload } = await import("@stash/data");
const { resolveFfmpeg } = await import("@stash/maker/clip");
const { downscale, viewItems, VIEW_MAX_BYTES, VIEW_MAX_SIDE } = await import("@/agent-server/view");
const { cutPage, longPageOf, longPageSheet } = await import("@/agent-server/long-page");
const { resolveItemImage, VIEW_IMAGE_MIMES } = await import("@/agent-server/sources");
const { agentGlobals } = await import("@/agent-server/state");
const viewRoute = await import("@/app/api/agent/view/route");
type LiveRun = import("@/agent-server/state").LiveRun;

const scope = fixtureScope(), GAP = 12, RUN = "r_" + "e".repeat(32);
const run = (extra: Partial<LiveRun> = {}) => ({ runId: RUN, views: 0, storeScope: scope, tools: new Set(["view_items"]), ...extra }) as unknown as LiveRun;
const NOT_LONG = ["stops works only on a long picture, which this is not", "View it in another call without stops"];
/** The plain view needs sips or ffmpeg. The sheet of a long page needs neither. */
const converter = process.platform === "darwin" || !!resolveFfmpeg();
const realTmp = process.env.TMPDIR;
// The view's own temp folders land here, so a leftover shows.
beforeAll(() => { mkdirSync(scratch); process.env.TMPDIR = scratch; });
afterEach(() => { agentGlobals().runs.delete(RUN); expect(readdirSync(scratch).filter((f) => f.startsWith("stash-view-"))).toEqual([]); });
afterAll(() => { if (realTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = realTmp; rmSync(dir, { recursive: true, force: true }); });

/** Red says how far down the page a row is (0 at the top, 250 at the bottom), so any pixel shows where it came from. */
const ramp = (width: number, height: number) => {
  const rows = Buffer.alloc(height * 3);
  for (let y = 0; y < height; y++) rows.set([Math.round((250 * y) / height), 40, 90], y * 3);
  return sharp(rows, { raw: { width: 1, height, channels: 3 } }).resize(width, height, { kernel: "nearest", fit: "fill" });
};
const noise = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 60 } } }).jpeg({ quality: 80 }).toBuffer();
function save(bytes: Uint8Array, width: number, height: number, title = "Page") {
  const s = getStore(scope), up = saveUpload(bytes, s);
  return s.putItem(buildUserItem({ kind: "image", title, owned: true, payload: { media: { root: "store", path: up.path }, width, height } })).id;
}
const page = async (width: number, height: number) => save(await ramp(width, height).png().toBuffer(), width, height);
const fileOf = (id: string) => resolveItemImage(getStore(scope).getItem(id)!, null, getStore(scope), VIEW_IMAGE_MIMES).file;
const bytesOf = (image: { data: string }) => Buffer.from(image.data, "base64");
/** How far down the page (0 to 1) the picture's middle at column, row of a sheet came from. */
async function depth(image: { data: string; width: number; height: number }, columns: number, rows: number, i: number) {
  const { data, info } = await sharp(bytesOf(image)).raw().toBuffer({ resolveWithObject: true });
  const w = (info.width - GAP) / columns, h = (info.height - GAP) / rows, x = Math.round(GAP / 2 + w * ((i % columns) + 0.5)), y = Math.round(GAP / 2 + h * (Math.floor(i / columns) + 0.5));
  return data[(y * info.width + x) * info.channels]! / 250;
}

describe("long pages in view_items", () => {
  it("shows the whole page as numbered stops, left to right then down, within the usual size", async () => {
    const id = await page(1366, 13623), out = await viewItems(scope, run(), [{ itemId: id }]), image = out.images[0]!;
    expect(out.skipped).toEqual([]);
    expect(image).toMatchObject({ itemId: id, mimeType: "image/jpeg", longPage: { width: 1366, height: 13623, stops: 12, columns: 3 } });
    expect(image.longPage).not.toHaveProperty("shownStops");
    expect(Math.max(image.width, image.height)).toBeLessThanOrEqual(VIEW_MAX_SIDE);
    // Each screen is close to three times as wide as the 103 px strip this used to be.
    expect((image.width - GAP) / 3 - GAP).toBeGreaterThan(280);
    for (let i = 0; i < 12; i++) expect(await depth(image, 3, 4, i)).toBeCloseTo((i + 0.5) / 12, 1);
  });

  it("shows the asked stops near full size, once each and in page order", async () => {
    const id = await page(1366, 13623), out = await viewItems(scope, run(), [{ itemId: id, stops: [7] }, { itemId: id, stops: [12, 2, 12] }]);
    const [one, two] = [out.images[0]!, out.images[1]!];
    expect(one.longPage).toEqual({ width: 1366, height: 13623, stops: 12, columns: 1, shownStops: [7] });
    expect(one.width).toBeGreaterThanOrEqual(1000);
    expect(one.width).toBeLessThanOrEqual(VIEW_MAX_SIDE);
    expect(Math.abs((await depth(one, 1, 1, 0)) - 6.5 / 12)).toBeLessThan(0.02);
    // Two wide screens are larger one above the other, and columns describes this picture, not the whole sheet.
    expect(two.longPage).toMatchObject({ shownStops: [2, 12], columns: 1 });
    expect(two.width).toBeGreaterThan(600);
    expect(Math.abs((await depth(two, 1, 2, 0)) - 1.5 / 12)).toBeLessThan(0.02);
    expect(Math.abs((await depth(two, 1, 2, 1)) - 11.5 / 12)).toBeLessThan(0.02);
  });

  it("says what to ask for when a stop is out of range or the picture is not a long page", async () => {
    const id = await page(1366, 9374), plain = await page(1000, 700);
    const clip = getStore(scope).putItem(buildUserItem({ kind: "video", title: "Clip", payload: { media: { root: "remote", url: "https://cdn.example.test/clip.mp4" } } })).id;
    const out = await viewItems(scope, run(), [{ itemId: id, stops: [1, 8] }, { itemId: plain, stops: [1] }, { itemId: clip, stops: [1] }, { itemId: id, stops: [7] }]);
    expect(out.skipped.map((s) => [s.reason, s.again])).toEqual([["this page has 7 stops", "Ask for 1 to 7 in another call"], NOT_LONG, NOT_LONG]);
    expect(out.images.map((i) => i.longPage?.shownStops)).toEqual([[7]]);
  });

  it("never cuts a clip's poster, even when the clip's own file is missing", async () => {
    const s = getStore(scope), store = (bytes: Uint8Array) => ({ root: "store" as const, path: saveUpload(bytes, s).path });
    const poster = store(await ramp(390, 8000).png().toBuffer()), gone = { root: "store" as const, path: "gone.mp4" };
    const asset = (kind: "video" | "gif" | "image", media: typeof poster) => ({ label: kind, role: "shot", kind, media, poster, width: 390, height: 8000, durationS: null, sourceUrl: null, chapterStart: null, tags: [] });
    const cover = { media: poster, width: 390, height: 8000 }, assets = [asset("video", gone), asset("gif", gone), asset("image", poster)];
    const clip = s.putItem({ ...buildUserItem({ kind: "video", title: "Clip", payload: { media: { root: "remote", url: "https://cdn.example.test/clip.mp4" } } }), cover, assets } as unknown as StashItem).id;
    const still = s.putItem({ ...s.getItem(await page(1000, 700))!, cover } as StashItem).id;

    const posters = [null, "cover", "assets[0]", "assets[1]"], close = await viewItems(scope, run(), posters.map((part) => ({ itemId: clip, part, stops: [1] })));
    expect(close.images).toEqual([]);
    expect(close.skipped).toEqual(posters.map((part) => ({ itemId: clip, part, reason: NOT_LONG[0], again: NOT_LONG[1] })));
    // A picture among the clip's assets, and the cover of an item that is no clip, are still pages.
    const pages = await viewItems(scope, run(), [{ itemId: clip, part: "assets[2]" }, { itemId: still, part: "cover", stops: [1] }]);
    expect(pages.images.map((i) => i.longPage?.height)).toEqual([8000, 8000]);
    if (!converter) return;
    const plain = Buffer.from(await downscale(resolveItemImage(s.getItem(clip)!, "cover", s, VIEW_IMAGE_MIMES).file));
    const { images } = await viewItems(scope, run(), posters.map((part) => ({ itemId: clip, part })));
    expect(images.map((i) => [i.part, i.motion?.kind, i.longPage, bytesOf(i).equals(plain)])).toEqual([[null, "still", undefined, true], ["cover", undefined, undefined, true], ["assets[0]", "still", undefined, true], ["assets[1]", "still", undefined, true]]);
  });

  it.runIf(converter)("leaves every other picture exactly as it was", async () => {
    // Wide, square, a 20:9 phone screenshot, and a narrow picture short enough to stay readable.
    for (const [w, h] of [[1600, 900], [1200, 1200], [1080, 2400], [500, 1500]] as const) {
      const id = await page(w, h), image = (await viewItems(scope, run(), [{ itemId: id }])).images[0]!;
      expect(image).not.toHaveProperty("longPage");
      expect(bytesOf(image).equals(Buffer.from(await downscale(fileOf(id))))).toBe(true);
    }
  });

  it("keeps six long pages in one call under the byte cap and starves none of them", async () => {
    const id = save(await noise(1000, 6000), 1000, 6000), out = await viewItems(scope, run(), Array.from({ length: 6 }, () => ({ itemId: id })));
    expect(out.skipped).toEqual([]);
    expect(out.images).toHaveLength(6);
    expect(out.images.reduce((sum, i) => sum + bytesOf(i).byteLength, 0)).toBeLessThanOrEqual(VIEW_MAX_BYTES);
    for (const i of out.images) expect(i.height).toBeGreaterThan(500);
  });

  it("shows a long picture stored turned as an ordinary one, right way up", async () => {
    // Stored on its side with an orientation tag, as a camera would. Cutting it would mean turning the whole of it for every stop.
    const id = save(await ramp(600, 3000).rotate(-90).jpeg().withMetadata({ orientation: 6 }).toBuffer(), 600, 3000);
    expect(await longPageOf(fileOf(id), VIEW_MAX_SIDE, 1e9)).toBeNull();
    expect((await viewItems(scope, run(), [{ itemId: id, stops: [1] }])).skipped).toEqual([{ itemId: id, part: null, reason: NOT_LONG[0], again: NOT_LONG[1] }]);
    if (!converter) return;
    const image = (await viewItems(scope, run(), [{ itemId: id }])).images[0]!;
    expect(image).not.toHaveProperty("longPage");
    expect(bytesOf(image).equals(Buffer.from(await downscale(fileOf(id))))).toBe(true);
    // ffmpeg turns the picture itself; sips keeps the tag that says how to turn it. Read as the tag says, both stand up.
    const { data, info } = await sharp(bytesOf(image)).autoOrient().raw().toBuffer({ resolveWithObject: true });
    expect(info.height).toBeGreaterThan(info.width * 4);
    expect(data[info.channels * info.width * 2]!).toBeLessThan(data[info.channels * info.width * (info.height - 3)]!);
  });

  it("always sends a new JPEG without the original's metadata", async () => {
    const id = save(await ramp(600, 3000).jpeg().withExif({ IFD0: { ImageDescription: "private-note" } }).toBuffer(), 600, 3000);
    const image = (await viewItems(scope, run(), [{ itemId: id }])).images[0]!;
    expect(image.longPage).toMatchObject({ width: 600, height: 3000 });
    expect((await sharp(bytesOf(image)).metadata()).exif).toBeUndefined();
    expect(bytesOf(image).includes("private-note")).toBe(false);
  });

  it("stops with the run", async () => {
    const id = await page(1366, 9374), file = fileOf(id);
    const ended = new AbortController(), pending = viewItems(scope, run({ ended } as Partial<LiveRun>), [{ itemId: id }]);
    ended.abort();
    await expect(pending).rejects.toMatchObject({ status: 409 });
    const stop = new AbortController(), work = longPageSheet(file, (await longPageOf(file, VIEW_MAX_SIDE, 1e9))!, { side: VIEW_MAX_SIDE, maxBytes: VIEW_MAX_BYTES }, undefined, stop.signal);
    stop.abort(new Error("ended"));
    await expect(work).rejects.toThrow("ended");
  });

  it.runIf(converter)("never calls a page it cannot read or that is too big a long page", async () => {
    const id = save(await noise(1000, 3000), 1000, 3000), file = fileOf(id), warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await longPageOf(file, VIEW_MAX_SIDE, 1e9)).toMatchObject({ width: 1000, height: 3000 });
    expect(await longPageOf(file, VIEW_MAX_SIDE, 100)).toBeNull();
    writeFileSync(file, readFileSync(file).subarray(0, 40_000)); // the size still reads, the pixels do not
    const out = await viewItems(scope, run(), [{ itemId: id, stops: [1] }, { itemId: id }]);
    expect(out.skipped[0]).toMatchObject({ itemId: id, reason: "this part of the page could not be read" });
    expect(out.images.filter((i) => i.longPage)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    expect(await longPageOf(join(dir, "nothing.png"), VIEW_MAX_SIDE, 1e9)).toBeNull();
    expect(cutPage(1000, 300_000, VIEW_MAX_SIDE)).toBeNull();
  });

  it("answers through the route, and refuses stops it cannot mean", async () => {
    const id = await page(1366, 9374), ask = (items: unknown[]) => viewRoute.POST(post("/api/agent/view", { items }, { "x-stash-agent-run": RUN }));
    agentGlobals().runs.set(RUN, run({ scope: "library" } as Partial<LiveRun>));
    const res = await ask([{ itemId: id, stops: [2] }]);
    expect(res.status).toBe(200);
    expect((await res.json()).images[0]).toMatchObject({ itemId: id, longPage: { stops: 7, columns: 1, shownStops: [2] } });
    for (const stops of [[], [0], [1, 2, 3, 4, 5], "2"]) expect((await ask([{ itemId: id, stops }])).status).toBe(400);
    // Stops and a motion window cannot both be meant, so the request is refused before it costs a view.
    const live = agentGlobals().runs.get(RUN)!, views = live.views;
    expect((await ask([{ itemId: id, stops: [2], motion: { startMs: 0, endMs: 100 } }])).status).toBe(400);
    expect([views, live.views]).toEqual([1, 1]);
  });
});

describe("cutting a page", () => {
  it("cuts a page into as many as 200 stops, and leaves a taller one whole", () => {
    for (const height of [102_400, 102_401, 204_800]) {
      const { stops, columns } = cutPage(390, height, VIEW_MAX_SIDE)!;
      expect(stops).toBeGreaterThanOrEqual(Math.ceil(height / VIEW_MAX_SIDE));
      expect(stops).toBeLessThanOrEqual(PICTURE_STOPS_MAX);
      expect(columns).toBeGreaterThan(0);
    }
    expect(cutPage(390, 204_801, VIEW_MAX_SIDE)).toBeNull();
  });

  it("reads only the screens a close look asks for, however far apart they are", async () => {
    const file = join(dir, "apart.png"), size = { side: VIEW_MAX_SIDE, maxBytes: VIEW_MAX_BYTES };
    await ramp(390, 30_000).png().toFile(file);
    const cut = (await longPageOf(file, VIEW_MAX_SIDE, 1e9))!, extract = vi.spyOn(sharp.prototype, "extract");
    try {
      const { jpeg, columns } = await longPageSheet(file, cut, size, [1, cut.stops]), { width, height } = await sharp(jpeg).metadata();
      const image = { data: Buffer.from(jpeg).toString("base64"), width: width!, height: height! }, rows = 2 / columns;
      expect(await depth(image, columns, rows, 0)).toBeCloseTo(0.5 / cut.stops, 1);
      expect(await depth(image, columns, rows, 1)).toBeCloseTo(1 - 0.5 / cut.stops, 1);
      expect(extract.mock.calls.map(([r]) => (r as { height: number }).height <= Math.ceil(30_000 / cut.stops))).toEqual([true, true]);
      // The whole sheet still reads the page in one pass.
      extract.mockClear();
      await longPageSheet(file, cut, size);
      expect(extract.mock.calls.map(([r]) => (r as { height: number }).height)).toEqual([30_000]);
    } finally { extract.mockRestore(); }
  });

  it("keeps every sheet inside the side limit and no screen taller than a close look shows near full size", async () => {
    for (const [w, h] of [[1366, 13623], [1366, 9374], [2400, 10947], [390, 8000], [1170, 20000], [700, 1600], [1366, 60000], [90, 4000]] as const) {
      const cut = cutPage(w, h, VIEW_MAX_SIDE)!;
      expect(h / cut.stops).toBeLessThanOrEqual(Math.max(w, VIEW_MAX_SIDE));
      expect(cut.columns).toBeLessThanOrEqual(cut.stops);
    }
    const file = join(dir, "sweep.png");
    for (const [w, h] of [[390, 8000], [700, 1600], [90, 4000], [1201, 4003]] as const) {
      await ramp(w, h).png().toFile(file);
      const cut = (await longPageOf(file, VIEW_MAX_SIDE, 1e9))!;
      for (const wanted of [undefined, [1], [cut.stops], [1, 2], [1, cut.stops]]) {
        const { width, height } = await sharp((await longPageSheet(file, cut, { side: VIEW_MAX_SIDE, maxBytes: VIEW_MAX_BYTES }, wanted)).jpeg).metadata();
        expect(Math.max(width, height), `${w}x${h} ${wanted ?? "all"}`).toBeLessThanOrEqual(VIEW_MAX_SIDE);
      }
    }
  });
});
