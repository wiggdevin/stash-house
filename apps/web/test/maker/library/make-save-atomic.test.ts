// @vitest-environment node
import { getIdentityStore } from "@stash/data";
import { fixtureScope } from "../../fixture-store";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addLayer, addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, remove, setText } from "@stash/doc";
import { buildAdSpec } from "@stash/maker/ad";
import { ExportUnavailableError } from "@stash/maker/export";
import type { Make, MakeOutput, MediaRef, StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { clipPoster } from "@/library/server/export/clip-poster";
import { timeline } from "../clip/fixtures";
import { PNG, cleanupTempStore, initTempStore } from "./helpers";

const dir = initTempStore("stash-save-atomic-");
const { addMakeVersion, getStore, MakeStore, runInTransaction } = await import("@stash/data");
const { exportMake, readyForOutput } = await import("@/library/server/export/make-export");
const { MADE_FROM_MAX, MakeSaveError, saveMake } = await import("@/library/server/export/make-save");
const { motionFingerprint } = await import("@/maker/motion/fingerprint");
const { CanvasPeerError } = await import("@/agent-server/canvas-peer");
const { makeErrorResponse } = await import("@/library/server/export/errors");

const render = async () => ({ bytes: PNG, contentType: "image/png", blocked: [] });
const offlineRender = async () => { throw new ExportUnavailableError("offline"); };
const link = async () => undefined;
const origin = "http://127.0.0.1:5810";
const store = () => getStore(fixtureScope());
const ms = () => new MakeStore(store());
let snap: { frame: NonNullable<ReturnType<typeof getFrame>>; children: ReturnType<typeof frameChildren> };

beforeAll(() => {
  fixtureScope("cv1");
  const doc = createCanvasDoc(), frameId = createFrame(doc, { makeType: "ad", width: 600, height: 400, x: 0, y: 0, background: "#F4EFE6" }, LOCAL);
  addText(doc, { frameId, x: 10, y: 10, width: 200, height: 40, text: "Hi" }, LOCAL);
  snap = { frame: getFrame(doc, frameId)!, children: frameChildren(doc, frameId) };
});
afterAll(() => cleanupTempStore(() => store().close(), dir));

const deps = () => ({ render, read: async () => snap as never, link, lookup: () => null });
const filesIn = (makeId: string): string[] => {
  const root = join(dir, "store", "workspaces", "personal", "makes", makeId);
  return existsSync(root) ? readdirSync(root, { recursive: true }).map(String).sort() : [];
};
const pngsIn = (makeId: string) => filesIn(makeId).filter((f) => f.endsWith(".png"));
const view = (m: Make) => ({ status: m.status, itemId: m.itemId, rev: m.rev, title: m.title, outputs: m.outputs, madeFrom: m.madeFrom });
const deferred = () => { let resolve!: () => void; return { promise: new Promise<void>((r) => { resolve = r; }), resolve }; };
const restrictedItem = (item: StashItem): StashItem => ({ ...item, rights: { ...item.rights, use: "educational", commercialUse: false } });
const ownedVideoItem = (id: string): StashItem => ({ ...FIXTURES.video, id, rights: { ...FIXTURES.video.rights, use: "owned", commercialUse: true } });
const addImg = (doc: ReturnType<typeof createCanvasDoc>, frameId: string, itemId: string) =>
  addLayer(doc, { frameId, itemId, itemKind: "image", media: FIXTURES.image.payload.media, mediaKind: "image", x: 0, y: 0, width: 200, height: 200 }, LOCAL);

function newMake(makeType: "board" | "site" | "clip" | "ad" | "motion") {
  const doc = createCanvasDoc(), frameId = createFrame(doc, { makeType, width: 600, height: 400, x: 0, y: 0 }, LOCAL);
  const makes = ms(), make = makes.ensure({ canvasId: "cv1", frameId, makeType, title: makeType });
  const read = async () => ({ frame: getFrame(doc, frameId)!, children: frameChildren(doc, frameId) });
  return { doc, frameId, make, makes, read, deps: { ...deps(), read, lookup: (id: string) => store().getItem(id) } };
}
function renderClip(make: Make, makes: InstanceType<typeof MakeStore>, tl = timeline(1)) {
  makes.update(make.id, { spec: { timeline: tl } }, { bumpRev: true });
  return makes.addOutput(make.id, { kind: "mp4", media: { root: "store", path: `makes/${make.id}/clip.mp4` }, width: 1920, height: 1080, bytes: 10 });
}
function buildSite(makes: InstanceType<typeof MakeStore>, make: Make, source: string): Make {
  const next = makes.update(make.id, { madeFrom: [{ itemId: source, part: null, role: "media" }] }, { bumpRev: true });
  const pages = [{ path: "/", title: "Home", file: "index.html" }, { path: "/about", title: "About", file: "about.html" }];
  addMakeVersion(store(), make.id, next.rev, "build", { rev: next.rev, kind: "build", createdAt: next.updatedAt, note: "Built 2 pages", pages, bytes: 10, fromRev: null, warnings: [] });
  return next;
}
async function publishMotion(makeId: string, read: () => Promise<{ frame: ReturnType<typeof getFrame>; children: ReturnType<typeof frameChildren> }>, name: string) {
  const s = await read(), path = `makes/${makeId}/${name}.mp4`;
  readyForOutput(ms(), ms().get(makeId)!);
  ms().update(makeId, { spec: { motion: { path, fingerprint: motionFingerprint(s.frame!, s.children) } } });
  return ms().addOutput(makeId, { kind: "mp4", media: { root: "store", path }, width: 600, height: 400, bytes: 10 });
}

describe("saveMake atomicity, rollback, outages, and transactions", () => {
  it("rolls back completely on addSaves or make-update failure, and lands everything on success", async () => {
    const makes = ms(), make = makes.ensure({ canvasId: "cv1", frameId: snap.frame.id, makeType: "ad", title: "Spring ad" }), board = store().createBoard({ title: "Ads" });
    const before = { items: store().listItems().length, make: view(makes.get(make.id)!), files: filesIn(make.id) };

    const s1 = vi.spyOn(store(), "addSaves").mockImplementation(() => { throw new Error("forced addSaves"); });
    try { await expect(saveMake(fixtureScope(), make, { boardIds: [board.id] }, origin, deps())).rejects.toThrow(/forced addSaves/); } finally { s1.mockRestore(); }
    expect([store().listItems().length, store().listSaves(board.id), view(makes.get(make.id)!), filesIn(make.id), makes.madeItemIds()]).toEqual([before.items, [], before.make, before.files, []]);

    const s2 = vi.spyOn(makes, "update").mockImplementation((id, patch, opts) => {
      if (patch.status === "saved") throw new Error("forced make update");
      return MakeStore.prototype.update.call(makes, id, patch, opts);
    });
    try { await expect(saveMake(fixtureScope(), make, {}, origin, { ...deps(), makes })).rejects.toThrow(/make update/); } finally { s2.mockRestore(); }
    expect([store().listItems().length, filesIn(make.id), makes.get(make.id)!.rev]).toEqual([before.items, [], 0]);

    const out = await saveMake(fixtureScope(), make, { boardIds: [board.id] }, origin, deps());
    expect([out.make.status, out.make.itemId, store().listSaves(board.id).map((s) => s.itemId), pngsIn(make.id).length]).toEqual(["saved", out.item.id, [out.item.id], 1]);
  });

  it("handles sync outage (503/fallback), deleted board (400), unused grabbed clip poster cleanup, and store transactions", async () => {
    const outageRead = async () => { throw new CanvasPeerError("sync server timed out"); };
    const e503 = await saveMake(fixtureScope(), newMake("ad").make, { expectFrame: "f".repeat(16) }, origin, { ...deps(), read: outageRead }).catch((e) => e);
    expect(makeErrorResponse(e503).status).toBe(503);

    const { make: m2, makes } = newMake("ad");
    makes.update(m2.id, {}, { bumpRev: true });
    const earlier = makes.addOutput(m2.id, { kind: "png", media: { root: "store", path: `makes/${m2.id}/earlier.png` }, width: 600, height: 400, bytes: 10 });
    expect(((await saveMake(fixtureScope(), earlier, {}, origin, { read: outageRead, link, lookup: () => null })).item.payload as { media: { path: string } }).media.path).toBe(`makes/${m2.id}/earlier.png`);

    const m3 = newMake("ad"), goneBoard = store().createBoard({ title: "Goes away" });
    const e400 = await saveMake(fixtureScope(), m3.make, { boardIds: [goneBoard.id] }, origin, { ...m3.deps, render: async () => (store().deleteBoard(goneBoard.id), render()) }).catch((e) => e);
    expect([e400.status, makeErrorResponse(e400).status]).toEqual([400, 400]);

    const clip = newMake("clip");
    clip.makes.update(clip.make.id, { spec: { timeline: timeline(1) } }, { bumpRev: true });
    clip.makes.addOutput(clip.make.id, { kind: "png", media: { root: "store", path: `makes/${clip.make.id}/still.png` }, width: 1920, height: 1080, bytes: 10, provenance: { fingerprint: "abc", madeFrom: [] } });
    const ready = clip.makes.addOutput(clip.make.id, { kind: "mp4", media: { root: "store", path: `makes/${clip.make.id}/clip.mp4` }, width: 1920, height: 1080, bytes: 10 });
    const rel = `makes/${clip.make.id}/clip-poster-${crypto.randomUUID()}.jpg`, abs = join(dir, "store", "workspaces", "personal", rel);
    const poster = async () => { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, "jpg"); return { poster: { media: { root: "store" as const, path: rel }, width: 1920, height: 1080 }, durationS: 2 }; };
    const saved = await saveMake(fixtureScope(), ready, {}, origin, { ...clip.deps, poster });
    expect([(saved.item.payload as { poster: { path: string } }).poster.path, existsSync(abs)]).toEqual([`makes/${clip.make.id}/still.png`, false]);

    const s = store(), b = s.createBoard({ title: "Tx" });
    expect(() => s.transaction(() => { s.addSaves(b.id, ["i_1", "i_2"]); throw new Error("outer"); })).toThrow(/outer/);
    expect(s.listSaves(b.id)).toEqual([]);
    s.transaction(() => { s.addSaves(b.id, ["i_1"]); expect(() => s.transaction(() => { s.addSaves(b.id, ["i_2"]); throw new Error("inner"); })).toThrow(/inner/); });
    expect(s.listSaves(b.id).map((x) => x.itemId)).toEqual(["i_1"]);
    expect(() => runInTransaction(getIdentityStore().db, (() => Promise.resolve(1)) as never)).toThrow(/synchronous/);
  });
});

describe("overlapping saves, races, clipPoster, and fallback provenance/rights", () => {
  it("handles overlapping exports/saves and stale site/clip/motion races with 409", async () => {
    const site = newMake("site"), built = buildSite(site.makes, site.make, "old-source"), sShot = deferred(), sFin = deferred();
    const sFail = expect(saveMake(fixtureScope(), built, {}, origin, { ...site.deps, render: async ({ url }) => { if (url.endsWith("about.html")) { sShot.resolve(); await sFin.promise; throw new Error("shot failed"); } return render(); } })).rejects.toThrow("shot failed");
    await sShot.promise;
    const { output: sOut } = await exportMake(fixtureScope(), built, { format: "png", scale: 1 }, origin, site.deps);
    sFin.resolve(); await sFail;
    expect(site.makes.get(built.id)?.outputs).toEqual([sOut]);

    const board = newMake("board"), gone = store().createBoard({ title: "Removed" }), bStart = deferred(), bFin = deferred(), now = () => new Date("2026-12-11T20:00:00Z");
    const bFail = expect(saveMake(fixtureScope(), board.make, { boardIds: [gone.id] }, origin, { ...board.deps, now, link: async () => { bStart.resolve(); await bFin.promise; } })).rejects.toMatchObject({ status: 400 });
    await bStart.promise;
    const { output: bOut } = await exportMake(fixtureScope(), board.make, { format: "png", scale: 1 }, origin, { ...board.deps, now });
    store().deleteBoard(gone.id); bFin.resolve(); await bFail;
    expect(board.makes.get(board.make.id)).toMatchObject({ rev: 1, outputs: [bOut], itemId: null });

    const b2 = newMake("board"), fb1 = store().createBoard({ title: "B1" }), fb2 = store().createBoard({ title: "B2" }), beforeItems = store().listItems().length, oStart = deferred(), oFin = deferred();
    const second = saveMake(fixtureScope(), b2.make, { boardIds: [fb2.id] }, origin, { ...b2.deps, now, link: async () => { oStart.resolve(); await oFin.promise; } });
    await oStart.promise;
    const first = await saveMake(fixtureScope(), b2.make, { boardIds: [fb1.id] }, origin, { ...b2.deps, now });
    oFin.resolve();
    const last = await second;
    expect([last.item.id, store().listItems().length, pngsIn(b2.make.id).length]).toEqual([first.item.id, beforeItems + 1, 2]);
    for (const { id } of [fb1, fb2]) expect(store().listSaves(id).map((s) => s.itemId)).toEqual([first.item.id]);

    // Stale site rebuild mid-save -> 409; retry with newer succeeds.
    const site2 = newMake("site"), built2 = buildSite(site2.makes, site2.make, "old"), sb = store().createBoard({ title: "Site2" });
    let newerSite: Make | undefined;
    const staleSite = saveMake(fixtureScope(), built2, { boardIds: [sb.id] }, origin, { ...site2.deps, render: async () => { if (!newerSite) newerSite = buildSite(site2.makes, built2, "new"); return render(); } });
    await expect(staleSite).rejects.toMatchObject({ status: 409, message: "This site changed while it was saving. Save again." });
    expect([pngsIn(built2.id), store().listSaves(sb.id)]).toEqual([[], []]);
    expect((await saveMake(fixtureScope(), newerSite!, { boardIds: [sb.id] }, origin, site2.deps)).item.provenance.madeFrom).toEqual(newerSite?.madeFrom);

    // Concurrent clip edit/recipe, same-rev newer clip render, and clip resave dropping replaced media/fonts.
    for (const change of ["edit", "recipe"] as const) {
      const { make, makes, deps: cd } = newMake("clip"), rendered = renderClip(make, makes), cb = store().createBoard({ title: change });
      const saving = saveMake(fixtureScope(), rendered, { boardIds: [cb.id] }, origin, {
        ...cd, poster: async () => {
          makes.update(make.id, { spec: { timeline: { ...timeline(1), fps: 24 } }, ...(change === "recipe" ? { madeFrom: [{ itemId: "recipe", part: null, role: "recipe" }] } : {}) }, { bumpRev: true });
          return { poster: null, durationS: 2 };
        },
      });
      await expect(saving).rejects.toMatchObject({ status: 409 });
      expect(store().listSaves(cb.id)).toEqual([]);
    }
    const cRace = newMake("clip"), tl = timeline(1), ownedId = tl.segments[0]!.itemId, owned = ownedVideoItem(ownedId);
    const cLookup = (id: string) => (id === ownedId ? owned : store().getItem(id));
    cRace.makes.update(cRace.make.id, { spec: { timeline: tl } }, { bumpRev: true });
    const ca = cRace.makes.addOutput(cRace.make.id, { kind: "mp4", media: { root: "store", path: `makes/${cRace.make.id}/A.mp4` }, width: 1920, height: 1080, bytes: 10 });
    const noPoster = async () => ({ poster: null, durationS: 2 });
    let newerClip = "";
    await expect(saveMake(fixtureScope(), ca, {}, origin, {
      read: cRace.read, lookup: cLookup, poster: async () => {
        const cb = cRace.makes.addOutput(cRace.make.id, { kind: "mp4", media: { root: "store", path: `makes/${cRace.make.id}/B.mp4` }, width: 1920, height: 1080, bytes: 10 });
        newerClip = (await saveMake(fixtureScope(), cb, {}, origin, { read: cRace.read, lookup: cLookup, poster: noPoster })).item.id;
        return noPoster();
      },
    })).rejects.toMatchObject({ status: 409 });
    expect(JSON.stringify(store().getItem(newerClip)!.payload)).toContain("B.mp4");

    const cRep = newMake("clip"), recipe = { itemId: "recipe", part: null, role: "recipe" as const };
    cRep.makes.update(cRep.make.id, { madeFrom: [recipe] });
    const f1 = await saveMake(fixtureScope(), renderClip(cRep.make, cRep.makes, { ...tl, overlays: [{ id: "c", text: "Hi", startS: 0, endS: 1, fontItemId: "old-font", fontSize: 40, color: "#ffffff", position: "bottom" }] }), {}, origin, { ...cRep.deps, poster: noPoster });
    expect(f1.item.provenance.madeFrom).toContainEqual({ itemId: "old-font", part: null, role: "font" });
    const f2 = await saveMake(fixtureScope(), renderClip(cRep.make, cRep.makes, { ...tl, segments: [{ ...tl.segments[0]!, itemId: "replacement" }] }), {}, origin, { ...cRep.deps, poster: noPoster });
    expect([f2.item.id, f2.item.provenance.madeFrom]).toEqual([f1.item.id, [recipe, { itemId: "replacement", part: null, role: "media" }]]);

    // Motion mid-save race (both saved and unsaved newer render).
    for (const saveNewer of [true, false]) {
      const m = newMake("motion"), tid = addText(m.doc, { frameId: m.frameId, text: "A", width: 100, height: 40 }, LOCAL), mb = store().createBoard({ title: `M${saveNewer}` });
      const a = await publishMotion(m.make.id, m.read, "A");
      let newer = "";
      await expect(saveMake(fixtureScope(), a, saveNewer ? {} : { boardIds: [mb.id] }, origin, {
        read: m.read, poster: async () => {
          setText(m.doc, tid, "B", LOCAL);
          const b = await publishMotion(m.make.id, m.read, "B");
          if (saveNewer) newer = (await saveMake(fixtureScope(), b, {}, origin, { read: m.read, poster: noPoster })).item.id;
          return noPoster();
        },
      })).rejects.toBeInstanceOf(MakeSaveError);
      expect([ms().get(m.make.id)!.itemId, JSON.stringify(ms().get(m.make.id)!.spec).includes("B.mp4")]).toEqual([saveNewer ? newer : null, true]);
    }
  });

  it("preserves fallback provenance & rights for ad/board/clip and validates clipPoster", async () => {
    for (const item of [null, restrictedItem(FIXTURES.image), FIXTURES.image] as const) {
      const a = newMake("ad"), c = addImg(a.doc, a.frameId, FIXTURES.image.id);
      const exp = await exportMake(fixtureScope(), a.make, { format: "png", scale: 1 }, origin, { read: a.read, render, link });
      remove(a.doc, [c], LOCAL);
      const done = await saveMake(fixtureScope(), exp.make, {}, origin, { read: a.read, render: offlineRender, lookup: (id) => (id === FIXTURES.image.id ? item : null) });
      expect([done.item.cover?.media, done.item.provenance.madeFrom, done.item.rights.commercialUse, done.item.rights.use])
        .toEqual([exp.output.media, [{ itemId: FIXTURES.image.id, part: null, role: "media" }], false, "educational"]);
    }

    // 404 frame fallback, legacy output without provenance, own-copy export, >MADE_FROM_MAX truncation.
    const f404 = newMake("ad"), restr = restrictedItem(FIXTURES.image);
    addImg(f404.doc, f404.frameId, restr.id);
    const e404 = await exportMake(fixtureScope(), f404.make, { format: "png", scale: 1 }, origin, { read: f404.read, render, link });
    expect((await saveMake(fixtureScope(), e404.make, {}, origin, { read: async () => null, render, lookup: (id) => (id === restr.id ? restr : null) })).item.rights.commercialUse).toBe(false);

    const leg = newMake("ad");
    readyForOutput(ms(), leg.make);
    const legacy = ms().addOutput(leg.make.id, { kind: "png", media: { root: "store", path: `makes/${leg.make.id}/legacy.png` }, width: 600, height: 400, bytes: PNG.byteLength });
    expect((await saveMake(fixtureScope(), legacy, {}, origin, { read: leg.read, render: offlineRender, lookup: () => null })).item.rights).toMatchObject({ commercialUse: false, use: "educational" });

    const own = newMake("ad");
    addText(own.doc, { frameId: own.frameId, text: "Own", width: 200, height: 40 }, LOCAL);
    const eOwn = await exportMake(fixtureScope(), own.make, { format: "png", scale: 1 }, origin, { read: own.read, render, link });
    expect((await saveMake(fixtureScope(), eOwn.make, {}, origin, { read: own.read, render: offlineRender, lookup: () => null })).item.rights).toMatchObject({ use: "owned", commercialUse: true });

    const big = newMake("ad");
    for (let i = 0; i <= MADE_FROM_MAX; i++) addImg(big.doc, big.frameId, `src-${i}`);
    const eBig = await exportMake(fixtureScope(), big.make, { format: "png", scale: 1 }, origin, { read: big.read, render, link });
    expect([eBig.output.provenance, (await saveMake(fixtureScope(), eBig.make, {}, origin, { read: async () => null, render: offlineRender, lookup: () => null })).item.rights.commercialUse]).toEqual([undefined, false]);

    // Restricted palette/layer added after own export stays non-commercial across offline then fresh save.
    const ad = newMake("ad"), pal = restrictedItem(FIXTURES.palette);
    addText(ad.doc, { frameId: ad.frameId, text: "Own", width: 200, height: 40 }, LOCAL);
    await exportMake(fixtureScope(), ad.make, { format: "png", scale: 1 }, origin, { read: ad.read, render, link });
    const comp = buildAdSpec({ frame: { width: 600, height: 400 }, headline: "Own", palette: { itemId: pal.id, colors: ["#111111", "#ffffff"] } });
    const uAd = ms().update(ad.make.id, { spec: comp.spec, madeFrom: comp.madeFrom }, { bumpRev: true });
    const lp = (id: string) => (id === pal.id ? pal : null);
    const offAd = await saveMake(fixtureScope(), uAd, {}, origin, { read: ad.read, render: offlineRender, lookup: lp });
    const freshAd = await saveMake(fixtureScope(), offAd.make, {}, origin, { read: ad.read, render, link, lookup: lp });
    for (const r of [offAd, freshAd]) expect([r.item.provenance.madeFrom?.some((m) => m.itemId === pal.id), r.item.rights.commercialUse]).toEqual([true, false]);

    const bd = newMake("board");
    addText(bd.doc, { frameId: bd.frameId, text: "Own", width: 200, height: 40 }, LOCAL);
    const eBd = await exportMake(fixtureScope(), bd.make, { format: "png", scale: 1 }, origin, { read: bd.read, render, link });
    addImg(bd.doc, bd.frameId, restr.id);
    const li = (id: string) => (id === restr.id ? restr : null);
    const offBd = await saveMake(fixtureScope(), eBd.make, {}, origin, { read: bd.read, render: offlineRender, lookup: li });
    const freshBd = await saveMake(fixtureScope(), offBd.make, {}, origin, { read: bd.read, render, link, lookup: li });
    for (const r of [offBd, freshBd]) expect([r.item.provenance.madeFrom?.some((m) => m.itemId === restr.id), r.item.rights.commercialUse]).toEqual([true, false]);

    // Clip poster provenance (png/jpg) + grabbed poster over legacy poster.
    const tl = timeline(1), ownedId = tl.segments[0]!.itemId, owned = ownedVideoItem(ownedId);
    for (const format of ["png", "jpg"] as const) {
      const c = newMake("clip"), child = addImg(c.doc, c.frameId, restr.id);
      const exp = await exportMake(fixtureScope(), c.make, { format, scale: 1 }, origin, { read: c.read, render, link });
      remove(c.doc, [child], LOCAL);
      const r = renderClip(c.make, c.makes, tl);
      const sv = await saveMake(fixtureScope(), r, {}, origin, { read: c.read, poster: async () => ({ poster: null, durationS: 2 }), lookup: (id) => (id === ownedId ? owned : id === restr.id ? restr : null) });
      expect([sv.item.cover?.media, sv.item.rights.commercialUse]).toEqual([exp.output.media, false]);
      expect(sv.item.provenance.madeFrom).toEqual(expect.arrayContaining([{ itemId: ownedId, part: null, role: "media" }, { itemId: restr.id, part: null, role: "media" }]));
    }
    const c2 = newMake("clip"), lkp = (id: string) => (id === ownedId ? owned : null), lpPath = `makes/${c2.make.id}/legacy-poster.png`;
    c2.makes.update(c2.make.id, { spec: { timeline: tl } }, { bumpRev: true });
    c2.makes.addOutput(c2.make.id, { kind: "png", media: { root: "store", path: lpPath }, width: 600, height: 400, bytes: PNG.byteLength });
    const r2 = c2.makes.addOutput(c2.make.id, { kind: "mp4", media: { root: "store", path: `makes/${c2.make.id}/clip.mp4` }, width: 1920, height: 1080, bytes: 10 });
    const grabbed: MediaRef = { root: "store", path: `makes/${c2.make.id}/grabbed-poster.jpg` };
    const wg = await saveMake(fixtureScope(), r2, {}, origin, { read: c2.read, poster: async () => ({ poster: { media: grabbed, width: 1920, height: 1080 }, durationS: 2 }), lookup: lkp });
    expect([wg.item.cover?.media, wg.item.rights.commercialUse]).toEqual([grabbed, true]);
    const nog = await saveMake(fixtureScope(), wg.make, {}, origin, { read: c2.read, poster: async () => ({ poster: null, durationS: 2 }), lookup: lkp });
    expect([nog.item.cover?.media, nog.item.rights.commercialUse]).toEqual([{ root: "store", path: lpPath }, false]);

    // clipPoster unit checks.
    const video: MakeOutput = { kind: "mp4", media: { root: "store", path: "makes/m1/clip/clip-r2.mp4" }, width: 1920, height: 1080, bytes: 10, rev: 2, createdAt: "2026-12-07T00:00:00Z" };
    const tools = { ffmpeg: "/bin/ffmpeg", ffprobe: "/bin/ffprobe" };
    const probe = vi.fn(async () => ({ durationS: 6.0004, width: 1920, height: 1080, hasVideo: true, hasAudio: true, videoCodec: "h264", audioCodec: "aac", pixelFormat: "yuv420p", formatName: "mp4" }));
    const run = vi.fn(async (_b: string, _a: readonly string[]) => ({ stdout: "", stderr: "" }));
    expect(await clipPoster(video, { tools, mediaHome: "/store", probe: probe as never, run })).toEqual({ durationS: 6, poster: { media: { root: "store", path: "makes/m1/clip/clip-r2-poster.jpg" }, width: 1920, height: 1080 } });
    expect([run.mock.calls[0]![1].includes("file:/store/makes/m1/clip/clip-r2.mp4"), run.mock.calls[0]![1].at(-1), run.mock.calls[0]![1][run.mock.calls[0]![1].indexOf("-i") - 1]]).toEqual([true, "file:/store/makes/m1/clip/clip-r2-poster.jpg", "file"]);
    await clipPoster(video, { tools, mediaHome: "/store", probe: probe as never, run, at: 2.5 });
    await clipPoster(video, { tools, mediaHome: "/store", probe: probe as never, run, at: 60 });
    expect([1, 2].map((i) => run.mock.calls[i]![1][run.mock.calls[i]![1].indexOf("-ss") + 1])).toEqual(["2.50", "5.95"]);
    for (const bad of [
      clipPoster(video, { tools: null }),
      clipPoster(video, { tools, mediaHome: "/store", probe: probe as never, run: async () => { throw new Error("boom"); } }),
      clipPoster({ ...video, media: { root: "store", path: "makes/../../etc/x.mp4" } }, { tools, mediaHome: "/store", probe: probe as never, run }),
      clipPoster({ ...video, media: { root: "library", path: "x.mp4" } }, { tools }),
    ]) expect(await bad).toEqual({ poster: null, durationS: null });
  });
});
