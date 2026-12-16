// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * W3-0 (integrator): export and save of multi-frame makes (storyboard), the export frame page at a time t, and the
 * motion save path. Temp user store, REAL read-only data home, in-memory canvas, fake Chromium. No generation.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { addLayer, addText, createCanvasDoc, createFrame, getFrame, moveBy, remove, setAnim, setFrameMake } from "@stash/doc";
import { MakeResponseSchema, type Make, type MediaRef } from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-make-types-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  return {
    ...real,
    withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => {
      const canvasId=name.replace(/^workspace:personal:project:/,"");
      if (!docs.has(canvasId)) docs.set(canvasId, createCanvasDoc());
      return fn(docs.get(canvasId)!);
    },
  };
});
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const renders: { url: string; width: number; height: number }[] = [];
// The held-snapshot token (verify R1) differs per export; its use is proven in snapshot-provenance-r1.test.ts.
const unsnap = (url: string) => url.replace(/[?&]snap=[0-9a-f]+$/, "");
vi.mock("@stash/maker/export", async (orig) => {
  const real = await orig<typeof import("@stash/maker/export")>();
  return { ...real, renderPage: async (req: { url: string; width: number; height: number }) => (renders.push({ ...req, url: unsnap(req.url) }), { bytes: PNG, contentType: "image/png", blocked: [] }) };
});

const { buildUserItem, getLibrary, getStore, MakeStore } = await import("@stash/data");
const { readyForOutput } = await import("@/library/server/export/make-export");
const { readFrame } = await import("@/library/server/export/frame-source");
const { motionFingerprint, stableHash } = await import("@/maker/motion/fingerprint");
const makesRoute = await import("@/app/api/makes/route");
const exportRoute = await import("@/app/api/makes/[makeId]/export/route");
const saveRoute = await import("@/app/api/makes/[makeId]/save/route");
const pageRoute = await import("@/app/export/frame/[canvasId]/[nodeId]/route");
const sheetRoute = await import("@/app/api/makes/[makeId]/storyboard/sheet/route");

const base = "http://127.0.0.1:5342";
const U = "local-user" as const;
const post = (path: string, body: unknown) => new Request(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const mctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
const pctx = (canvasId: string, nodeId: string) => ({ params: Promise.resolve({ canvasId, nodeId }) });
const doc = createCanvasDoc();
fixtureScope("cv");
docs.set("cv", doc);

type SavedItem = { id: string; kind: string; rights: { use: string; note: string }; provenance: { madeFrom: { itemId: string }[] }; payload: { media: MediaRef } };
async function makeFor(frameId: string, makeType: Make["makeType"]): Promise<Make> {
  return MakeResponseSchema.parse(await (await makesRoute.POST(post("/api/makes", { canvasId: "cv", frameId, makeType, title: makeType }))).json()).make;
}
async function save(id: string): Promise<{ status: number; item: SavedItem }> {
  const res = await saveRoute.POST(post(`/api/makes/${id}/save`, {}), mctx(id));
  return { status: res.status, item: ((await res.json()) as { item: SavedItem }).item };
}

let image: { id: string; media: MediaRef };
beforeAll(() => {
  const img = getLibrary()
    .summaries()
    .find((s) => s.kind === "image" && s.cover?.media.root === "library");
  if (!img?.cover) throw new Error("the data home has no local image item");
  image = { id: img.id, media: img.cover.media };
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("multi-frame makes (storyboard)", () => {
  let make: Make;
  let shot1 = "";
  let shot2 = "";
  beforeAll(async () => {
    shot1 = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0 }, U);
    addText(doc, { frameId: shot1, text: "Open on the street", width: 800, height: 80 }, U);
    make = await makeFor(shot1, "storyboard");
    shot2 = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 2200, y: 0, makeId: make.id, page: 1 }, U);
  });

  it("the export route renders a second frame of the make by frameId, and refuses a frame of another make", async () => {
    renders.length = 0;
    const res = await exportRoute.POST(post(`/api/makes/${make.id}/export`, { format: "png", frameId: shot2 }), mctx(make.id));
    expect(res.status).toBe(201);
    expect(renders[0]).toMatchObject({ url: `${base}/export/frame/cv/${shot2}`, width: 1920, height: 1080 });
    // Exporting shot 2 does not relink it or the make's own frame.
    expect(getFrame(doc, shot1)!.makeId).toBeNull();
    const stray = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 9000, y: 0 }, U);
    expect((await exportRoute.POST(post(`/api/makes/${make.id}/export`, { format: "png", frameId: stray }), mctx(make.id))).status).toBe(404);
  });

  it("a make minted for shot 2 cannot export or save it, so shot 2 stays on its board", async () => {
    const minted = await makeFor(shot2, "storyboard");
    expect(minted.id).not.toBe(make.id);
    const res = await exportRoute.POST(post(`/api/makes/${minted.id}/export`, { format: "png" }), mctx(minted.id));
    expect(res.status).toBe(409);
    expect((await save(minted.id)).status).toBe(409);
    expect(getFrame(doc, shot2)!.makeId).toBe(make.id);
  });

  it("a two-frame storyboard whose second frame holds an unreviewed layer saves reference-only, cover from frame 0", async () => {
    const own = await save(make.id);
    expect(own.status).toBe(201);
    expect(own.item.kind).toBe("image");
    expect(own.item.rights.use).toBe("owned");
    const unreviewed = getStore(fixtureScope()).putItem(buildUserItem({ kind: "link", title: "Unreviewed ref", payload: { url: "https://example.com/ref" } } as never));
    expect(unreviewed.rights.use).not.toBe("owned");
    addLayer(doc, { frameId: shot2, width: 600, height: 400, itemId: unreviewed.id, itemKind: "image", media: image.media, mediaKind: "image", role: "component" }, U);
    renders.length = 0;
    const ref = await save(make.id);
    expect(ref.status).toBe(201);
    expect(ref.item.rights.use).toBe("educational");
    expect(ref.item.rights.note).toContain(unreviewed.id);
    expect(ref.item.provenance.madeFrom.map((m) => m.itemId)).toContain(unreviewed.id);
    // No sheet yet: the cover is a PNG of frame 0 (the lowest page).
    expect(renders.map((r) => r.url)).toEqual([`${base}/export/frame/cv/${shot1}`]);
  });

  it("a sheet PNG with no recorded sources is refused as the cover, not trusted (3z B1)", async () => {
    const ms = new MakeStore(getStore(fixtureScope()));
    const sheet = ms.addOutput(make.id, { kind: "png", media: { root: "store", path: `makes/${make.id}/sheet-contact-1.png` }, width: 3840, height: 2400, bytes: 10 });
    expect(sheet.outputs.at(-1)!.media).toMatchObject({ path: `makes/${make.id}/sheet-contact-1.png` });
    renders.length = 0;
    const res = await saveRoute.POST(post(`/api/makes/${make.id}/save`, {}), mctx(make.id));
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toMatch(/export the sheet again/);
    expect(renders).toEqual([]);
  });
});

describe("single-frame save, unchanged", () => {
  it("a first-time ad save (frame not yet linked) still lists its layer", async () => {
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 5000 }, U);
    addLayer(doc, { frameId: f, width: 600, height: 400, itemId: image.id, itemKind: "image", media: image.media, mediaKind: "image", role: "background" }, U);
    const m = await makeFor(f, "ad");
    expect(getFrame(doc, f)!.makeId).toBeNull();
    const res = await save(m.id);
    expect(res.status).toBe(201);
    expect(res.item.provenance.madeFrom.map((x) => x.itemId)).toContain(image.id);
  });
});

describe("motion", () => {
  let frame = "";
  let make: Make;
  beforeAll(async () => {
    frame = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 9000 }, U);
    const t = addText(doc, { frameId: frame, text: "Hello", width: 400, height: 80 }, U);
    setAnim(doc, t, [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], U);
    make = await makeFor(frame, "motion");
  });

  it("readyForOutput is exported and bumps a motion make from rev 0 to 1", () => {
    expect(make.rev).toBe(0);
    const ms = new MakeStore(getStore(fixtureScope()));
    expect(readyForOutput(ms, make).rev).toBe(1);
    expect(readyForOutput(ms, ms.get(make.id)!).rev).toBe(1);
  });

  it("a motion make needs an MP4 (409); with one at its current rev it saves as a video", async () => {
    expect((await save(make.id)).status).toBe(409);
    const ms = new MakeStore(getStore(fixtureScope()));
    const path = `makes/${make.id}/motion.mp4`;
    ms.addOutput(make.id, { kind: "mp4", media: { root: "store", path }, width: 1920, height: 1080, bytes: 10 });
    // W3 k: an MP4 is current only with the fingerprint the render route stored for it, and the frame still matching.
    const refused = async () => {
      const res = await saveRoute.POST(post(`/api/makes/${make.id}/save`, {}), mctx(make.id));
      expect(res.status).toBe(409);
      expect(JSON.stringify(await res.json())).toContain("render it again before saving");
    };
    await refused(); // no stored fingerprint
    const snap = (await readFrame("cv", frame))!;
    const live = motionFingerprint(snap.frame, snap.children);
    ms.update(make.id, { spec: { motion: { fingerprint: live, path: "makes/other.mp4" } } });
    await refused(); // fingerprint stored for a different MP4
    ms.update(make.id, { spec: { motion: { fingerprint: "00000000", path } } });
    await refused(); // the frame changed since the render
    ms.update(make.id, { spec: { motion: { fingerprint: live, path } } });
    const res = await save(make.id);
    expect(res.status).toBe(201);
    expect(res.item.kind).toBe("video");
    expect(res.item.payload.media).toEqual({ root: "store", path: `makes/${make.id}/motion.mp4` });
  });

  it("a motion save uses only a poster recorded for the current frame, never an older unaccounted PNG (3z B1)", async () => {
    const ms = new MakeStore(getStore(fixtureScope()));
    const old = `makes/${make.id}/export-old.png`;
    ms.addOutput(make.id, { kind: "png", media: { root: "store", path: old }, width: 1920, height: 1080, bytes: 10 });
    const first = await save(make.id);
    expect(first.status).toBe(201);
    expect(JSON.stringify(first.item.payload)).not.toContain("export-old.png");
    const res = await exportRoute.POST(post(`/api/makes/${make.id}/export`, { format: "png", t: 0.5 }), mctx(make.id));
    expect(res.status).toBe(201);
    const poster = ((await res.json()) as { output: { media: MediaRef } }).output.media;
    const second = await save(make.id);
    expect(second.status).toBe(201);
    expect((second.item.payload as unknown as { poster: MediaRef }).poster).toEqual(poster);
  });

  it("a motion video's Made thumbnail is grabbed after the entrances end, not near the start (3z BLOCK 1)", async () => {
    const { saveMake } = await import("@/library/server/export/make-save");
    const ms = new MakeStore(getStore(fixtureScope()));
    const late = addText(doc, { frameId: frame, text: "Late", width: 400, height: 80 }, U);
    setAnim(doc, late, [{ prop: "y", t: 1.5, dur: 1, from: 40, to: 0, ease: "linear" }], U);
    const snap = (await readFrame("cv", frame))!;
    const path = `makes/${make.id}/motion.mp4`;
    ms.update(make.id, { spec: { motion: { fingerprint: motionFingerprint(snap.frame, snap.children), path } } });
    const poster = vi.fn(async (_v: unknown, _o?: { at?: number }) => ({ poster: null, durationS: 5 }));
    await saveMake(fixtureScope(), ms.get(make.id)!, {}, base, { poster });
    expect(poster.mock.calls[0]![1]).toEqual({ at: 2.5 });
    remove(doc, [late], U);
  });

  it("the export page poses animated nodes at ?t= and refuses a t outside the frame", async () => {
    const at = async (t: string) => pageRoute.GET(new Request(`${base}/export/frame/cv/${frame}?t=${t}`), pctx("cv", frame));
    const ok = await at("0.5");
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("opacity:0.5");
    for (const bad of ["-1", "5.5", "abc", "0.1234", "1e1"]) expect((await at(bad)).status).toBe(400);
    expect((await at("5")).status).toBe(200);
    renders.length = 0;
    await exportRoute.POST(post(`/api/makes/${make.id}/export`, { format: "png", t: 1.25 }), mctx(make.id));
    expect(renders[0]!.url).toBe(`${base}/export/frame/cv/${frame}?t=1.25`);
  });
});

describe("a motion MP4 rendered before offsets were rounded still saves (review round 1, WARN 4)", () => {
  it("a stored hash over a float-drifted offset matches the unmoved frame: no 409", async () => {
    const frame = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 14000 }, U);
    const t = addText(doc, { frameId: frame, text: "Drift", width: 400, height: 80 }, U);
    setAnim(doc, t, [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], U);
    // Drags with fractional deltas, until a frame-local offset carries float drift (like 0.30000000000000004).
    const drifted = (s: { frame: { left: number; top: number }; children: { left: number; top: number }[] }) =>
      s.children.some((n) => { const x = n.left - s.frame.left, y = n.top - s.frame.top; return x !== Math.round(x * 1e6) / 1e6 || y !== Math.round(y * 1e6) / 1e6; });
    let snap = (await readFrame("cv", frame))!;
    for (let k = 1; k < 40 && !drifted(snap); k++) {
      moveBy(doc, [frame], (((k * 37) % 11) + 1) / 0.75, -(((k * 13) % 7) + 1) / 0.75, U);
      snap = (await readFrame("cv", frame))!;
    }
    expect(drifted(snap)).toBe(true);
    // The fingerprint as the render route stored it before rounding (fingerprint.ts before a042b2c9).
    const legacy = stableHash({
      w: snap.frame.width,
      h: snap.frame.height,
      bg: snap.frame.background ?? null,
      d: snap.frame.durationS ?? 5,
      fps: snap.frame.fps ?? 30,
      kids: snap.children.map((n) => ({ ...n, left: n.left - snap.frame.left, top: n.top - snap.frame.top })),
    });
    expect(legacy).not.toBe(motionFingerprint(snap.frame, snap.children));
    const make = await makeFor(frame, "motion");
    const ms = new MakeStore(getStore(fixtureScope()));
    readyForOutput(ms, make);
    const path = `makes/${make.id}/motion.mp4`;
    ms.addOutput(make.id, { kind: "mp4", media: { root: "store", path }, width: 1920, height: 1080, bytes: 10 });
    ms.update(make.id, { spec: { motion: { fingerprint: legacy, path } } });
    const res = await save(make.id);
    expect(res.status).toBe(201);
    expect(res.item.kind).toBe("video");
  });
});

describe("3z B1: a sheet carries the sources it was exported from", () => {
  let make: Make;
  let shot = "";
  let ref = "";
  const exportSheet = async () => {
    const res = await sheetRoute.POST(post(`/api/makes/${make.id}/storyboard/sheet`, { format: "png" }), mctx(make.id));
    expect(res.status).toBe(201);
    return ((await res.json()) as { output: { media: MediaRef } }).output.media;
  };
  beforeAll(async () => {
    shot = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 6000 }, U);
    make = await makeFor(shot, "storyboard");
    setFrameMake(doc, shot, make.id, U);
  });

  it("a sheet exported with a reference-only image, then the image removed: the first save never says owned", async () => {
    const unreviewed = getStore(fixtureScope()).putItem(buildUserItem({ kind: "link", title: "Ref on the sheet", payload: { url: "https://example.com/sheet-ref" } } as never));
    ref = addLayer(doc, { frameId: shot, width: 600, height: 400, itemId: unreviewed.id, itemKind: "image", media: image.media, mediaKind: "image", role: "component" }, U);
    await exportSheet();
    remove(doc, [ref], U);
    const res = await saveRoute.POST(post(`/api/makes/${make.id}/save`, {}), mctx(make.id));
    const body = (await res.json()) as { item?: SavedItem; error?: string };
    if (res.status === 201) expect(body.item!.rights.use).not.toBe("owned");
    else {
      expect(res.status).toBe(409);
      expect(body.error).toMatch(/export the sheet again/);
    }
  });

  it("after a fresh sheet export the save uses that sheet; a sheet with no recorded sources is refused", async () => {
    const media = await exportSheet();
    const ok = await save(make.id);
    expect(ok.status).toBe(201);
    expect(ok.item.payload.media).toEqual(media);
    expect(ok.item.rights.use).toBe("owned");
    new MakeStore(getStore(fixtureScope())).addOutput(make.id, { kind: "png", media: { root: "store", path: `makes/${make.id}/sheet-legacy.png` }, width: 10, height: 10, bytes: 10 });
    const res = await saveRoute.POST(post(`/api/makes/${make.id}/save`, {}), mctx(make.id));
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toMatch(/export the sheet again/);
  });
});
