// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { addLayer, addText, createCanvasDoc, createFrame, getFrame, moveBy, remove, setAnim, setFrameMake } from "@stash/doc";
import { MakeResponseSchema, type Make, type MediaRef } from "@stash/schema";
import { BASE, PNG, cleanupTempStore, firstLibraryImage, initTempStore, mctx, pctx, post, unsnap } from "./helpers";

const dir = initTempStore("stash-make-types-");
const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => ({
  ...(await orig<typeof import("@/agent-server/canvas-peer")>()),
  withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => {
    const id = name.replace(/^workspace:personal:project:/, "");
    if (!docs.has(id)) docs.set(id, createCanvasDoc());
    return fn(docs.get(id)!);
  },
}));
const renders: { url: string; width: number; height: number }[] = [];
vi.mock("@stash/maker/export", async (orig) => ({
  ...(await orig<typeof import("@stash/maker/export")>()),
  renderPage: async (req: { url: string; width: number; height: number }) => (renders.push({ ...req, url: unsnap(req.url) }), { bytes: PNG, contentType: "image/png", blocked: [] }),
}));

const { buildUserItem, getLibrary, getStore, MakeStore } = await import("@stash/data");
const { readyForOutput } = await import("@/library/server/export/make-export");
const { readFrame } = await import("@/library/server/export/frame-source");
const { saveMake } = await import("@/library/server/export/make-save");
const { motionFingerprint, stableHash } = await import("@/maker/motion/fingerprint");
const makesRoute = await import("@/app/api/makes/route");
const exportRoute = await import("@/app/api/makes/[makeId]/export/route");
const saveRoute = await import("@/app/api/makes/[makeId]/save/route");
const pageRoute = await import("@/app/export/frame/[canvasId]/[nodeId]/route");
const sheetRoute = await import("@/app/api/makes/[makeId]/storyboard/sheet/route");

const U = "local-user" as const, doc = createCanvasDoc();
fixtureScope("cv");
docs.set("cv", doc);
const ms = () => new MakeStore(getStore(fixtureScope()));
type SavedItem = { id: string; kind: string; rights: { use: string; note: string }; provenance: { madeFrom: { itemId: string }[] }; payload: { media: MediaRef; poster?: MediaRef } };
const makeFor = async (frameId: string, makeType: Make["makeType"]) => MakeResponseSchema.parse(await (await makesRoute.POST(post("/api/makes", { canvasId: "cv", frameId, makeType, title: makeType }))).json()).make;
const save = async (id: string) => { const res = await saveRoute.POST(post(`/api/makes/${id}/save`, {}), mctx(id)); return { status: res.status, body: (await res.json()) as { item?: SavedItem; error?: string } }; };

let image: { id: string; media: MediaRef };
beforeAll(() => { image = firstLibraryImage(getLibrary().summaries()); });
afterAll(() => cleanupTempStore(() => getStore(fixtureScope()).close(), dir));

describe("multi-frame storyboard, single-frame ad, and motion routes", () => {
  it("exports/saves multi-frame storyboard, blocks foreign/minted frames, propagates rights, and checks sheet provenance", async () => {
    const shot1 = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0 }, U);
    addText(doc, { frameId: shot1, text: "Open on the street", width: 800, height: 80 }, U);
    const make = await makeFor(shot1, "storyboard");
    const shot2 = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 2200, y: 0, makeId: make.id, page: 1 }, U);

    renders.length = 0;
    expect((await exportRoute.POST(post(`/api/makes/${make.id}/export`, { format: "png", frameId: shot2 }), mctx(make.id))).status).toBe(201);
    expect([renders[0], getFrame(doc, shot1)!.makeId]).toEqual([expect.objectContaining({ url: `${BASE}/export/frame/cv/${shot2}`, width: 1920, height: 1080 }), null]);
    const stray = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 9000, y: 0 }, U);
    expect((await exportRoute.POST(post(`/api/makes/${make.id}/export`, { format: "png", frameId: stray }), mctx(make.id))).status).toBe(404);

    const minted = await makeFor(shot2, "storyboard");
    expect([minted.id !== make.id, (await exportRoute.POST(post(`/api/makes/${minted.id}/export`, { format: "png" }), mctx(minted.id))).status, (await save(minted.id)).status, getFrame(doc, shot2)!.makeId])
      .toEqual([true, 409, 409, make.id]);
    const own = await save(make.id);
    expect([own.status, own.body.item?.kind, own.body.item?.rights.use]).toEqual([201, "image", "owned"]);

    const unreviewed = getStore(fixtureScope()).putItem(buildUserItem({ kind: "link", title: "Ref", payload: { url: "https://example.com/ref" } } as never));
    addLayer(doc, { frameId: shot2, width: 600, height: 400, itemId: unreviewed.id, itemKind: "image", media: image.media, mediaKind: "image", role: "component" }, U);
    renders.length = 0;
    const ref = await save(make.id);
    expect([ref.status, ref.body.item?.rights.use, renders.map((r) => r.url), ref.body.item?.rights.note.includes(unreviewed.id), ref.body.item?.provenance.madeFrom.some((m) => m.itemId === unreviewed.id)])
      .toEqual([201, "educational", [`${BASE}/export/frame/cv/${shot1}`], true, true]);

    ms().addOutput(make.id, { kind: "png", media: { root: "store", path: `makes/${make.id}/sheet-contact-1.png` }, width: 3840, height: 2400, bytes: 10 });
    renders.length = 0;
    const badSheet = await save(make.id);
    expect([badSheet.status, renders, /export the sheet again/.test(badSheet.body.error ?? "")]).toEqual([409, [], true]);

    const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 5000 }, U);
    addLayer(doc, { frameId: ad, width: 600, height: 400, itemId: image.id, itemKind: "image", media: image.media, mediaKind: "image", role: "background" }, U);
    const adSave = await save((await makeFor(ad, "ad")).id);
    expect([adSave.status, adSave.body.item?.provenance.madeFrom.some((x) => x.itemId === image.id)]).toEqual([201, true]);

    const s = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 6000 }, U), sm = await makeFor(s, "storyboard");
    setFrameMake(doc, s, sm.id, U);
    const exportSheet = async () => { const r = await sheetRoute.POST(post(`/api/makes/${sm.id}/storyboard/sheet`, { format: "png" }), mctx(sm.id)); expect(r.status).toBe(201); return ((await r.json()) as { output: { media: MediaRef } }).output.media; };
    const l = addLayer(doc, { frameId: s, width: 600, height: 400, itemId: unreviewed.id, itemKind: "image", media: image.media, mediaKind: "image", role: "component" }, U);
    await exportSheet();
    remove(doc, [l], U);
    const ar = await save(sm.id);
    if (ar.status === 201) expect(ar.body.item!.rights.use).not.toBe("owned"); else expect(ar.status).toBe(409);
    const freshMedia = await exportSheet(), ok = await save(sm.id);
    expect([ok.status, ok.body.item?.payload.media, ok.body.item?.rights.use]).toEqual([201, freshMedia, "owned"]);
    ms().addOutput(sm.id, { kind: "png", media: { root: "store", path: `makes/${sm.id}/sheet-legacy.png` }, width: 10, height: 10, bytes: 10 });
    expect((await save(sm.id)).status).toBe(409);
  });

  it("validates motion MP4 fingerprint, poster timing, ?t= bounds, and legacy float-drift hash", async () => {
    const frame = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 9000 }, U);
    setAnim(doc, addText(doc, { frameId: frame, text: "Hello", width: 400, height: 80 }, U), [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], U);
    const make = await makeFor(frame, "motion");
    expect([make.rev, readyForOutput(ms(), make).rev, readyForOutput(ms(), ms().get(make.id)!).rev, (await save(make.id)).status]).toEqual([0, 1, 1, 409]);

    const path = `makes/${make.id}/motion.mp4`;
    ms().addOutput(make.id, { kind: "mp4", media: { root: "store", path }, width: 1920, height: 1080, bytes: 10 });
    const snap = (await readFrame("cv", frame))!, live = motionFingerprint(snap.frame, snap.children);
    for (const spec of [undefined, { motion: { fingerprint: live, path: "makes/other.mp4" } }, { motion: { fingerprint: "00000000", path } }]) {
      if (spec) ms().update(make.id, { spec });
      const bad = await save(make.id);
      expect([bad.status, bad.body.error?.includes("render it again before saving")]).toEqual([409, true]);
    }
    ms().update(make.id, { spec: { motion: { fingerprint: live, path } } });
    const ok = await save(make.id);
    expect([ok.status, ok.body.item?.kind, ok.body.item?.payload.media]).toEqual([201, "video", { root: "store", path }]);

    ms().addOutput(make.id, { kind: "png", media: { root: "store", path: `makes/${make.id}/export-old.png` }, width: 1920, height: 1080, bytes: 10 });
    expect(JSON.stringify((await save(make.id)).body.item?.payload)).not.toContain("export-old.png");
    const posterMedia = ((await (await exportRoute.POST(post(`/api/makes/${make.id}/export`, { format: "png", t: 0.5 }), mctx(make.id))).json()) as { output: { media: MediaRef } }).output.media;
    expect((await save(make.id)).body.item?.payload.poster).toEqual(posterMedia);

    const late = addText(doc, { frameId: frame, text: "Late", width: 400, height: 80 }, U);
    setAnim(doc, late, [{ prop: "y", t: 1.5, dur: 1, from: 40, to: 0, ease: "linear" }], U);
    const snap2 = (await readFrame("cv", frame))!;
    ms().update(make.id, { spec: { motion: { fingerprint: motionFingerprint(snap2.frame, snap2.children), path } } });
    const posterFn = vi.fn(async (_v: unknown, _o?: { at?: number }) => ({ poster: null, durationS: 5 }));
    await saveMake(fixtureScope(), ms().get(make.id)!, {}, BASE, { poster: posterFn });
    expect(posterFn.mock.calls[0]![1]).toEqual({ at: 2.5 });
    remove(doc, [late], U);

    const at = (q: string) => pageRoute.GET(new Request(`${BASE}/export/frame/cv/${frame}?t=${q}`), pctx("cv", frame));
    const p05 = await at("0.5");
    expect([p05.status, (await p05.text()).includes("opacity:0.5"), (await at("5")).status]).toEqual([200, true, 200]);
    for (const bad of ["-1", "5.5", "abc", "0.1234", "1e1"]) expect((await at(bad)).status).toBe(400);
    renders.length = 0;
    await exportRoute.POST(post(`/api/makes/${make.id}/export`, { format: "png", t: 1.25 }), mctx(make.id));
    expect(renders[0]!.url).toBe(`${BASE}/export/frame/cv/${frame}?t=1.25`);

    const df = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 14000 }, U);
    setAnim(doc, addText(doc, { frameId: df, text: "Drift", width: 400, height: 80 }, U), [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], U);
    const drifted = (s: { frame: { left: number; top: number }; children: { left: number; top: number }[] }) =>
      s.children.some((n) => { const x = n.left - s.frame.left, y = n.top - s.frame.top; return x !== Math.round(x * 1e6) / 1e6 || y !== Math.round(y * 1e6) / 1e6; });
    let ds = (await readFrame("cv", df))!;
    for (let k = 1; k < 40 && !drifted(ds); k++) { moveBy(doc, [df], (((k * 37) % 11) + 1) / 0.75, -(((k * 13) % 7) + 1) / 0.75, U); ds = (await readFrame("cv", df))!; }
    const legacy = stableHash({ w: ds.frame.width, h: ds.frame.height, bg: ds.frame.background ?? null, d: ds.frame.durationS ?? 5, fps: ds.frame.fps ?? 30, kids: ds.children.map((n) => ({ ...n, left: n.left - ds.frame.left, top: n.top - ds.frame.top })) });
    expect([drifted(ds), legacy !== motionFingerprint(ds.frame, ds.children)]).toEqual([true, true]);
    const dm = await makeFor(df, "motion"), dp = `makes/${dm.id}/motion.mp4`;
    readyForOutput(ms(), dm);
    ms().addOutput(dm.id, { kind: "mp4", media: { root: "store", path: dp }, width: 1920, height: 1080, bytes: 10 });
    ms().update(dm.id, { spec: { motion: { fingerprint: legacy, path: dp } } });
    expect((await save(dm.id)).status).toBe(201);
  });
});
