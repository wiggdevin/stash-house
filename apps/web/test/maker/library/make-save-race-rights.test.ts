// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { addLayer, addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, remove, setText } from "@stash/doc";
import { buildAdSpec } from "@stash/maker/ad";
import { ExportUnavailableError } from "@stash/maker/export";
import type { MediaRef, StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { timeline } from "../clip/fixtures";

const dir = mkdtempSync(join(tmpdir(), "stash-save-race-rights-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { fixtureScope } = await import("../../fixture-store");
const { getStore, MakeStore } = await import("@stash/data");
const { motionFingerprint } = await import("@/maker/motion/fingerprint");
const { MakeSaveError, saveMake } = await import("@/library/server/export/make-save");
const { exportMake, readyForOutput } = await import("@/library/server/export/make-export");
const { MADE_FROM_MAX } = await import("@/library/server/export/make-save");

const scope = fixtureScope("save-check");
const store = getStore(scope);
const ms = new MakeStore(store);
const base = "http://127.0.0.1:6002";

afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function setup(makeType: "motion" | "ad" | "board" | "clip") {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType, width: 600, height: 400, x: 0, y: 0 }, LOCAL);
  const make = ms.ensure({ canvasId: "save-check", frameId, makeType, title: makeType });
  const read = async () => ({ frame: getFrame(doc, frameId)!, children: frameChildren(doc, frameId) });
  return { doc, frameId, make, read };
}

const restrictedItem = (item: StashItem): StashItem => ({
  ...item,
  rights: { ...item.rights, use: "educational", commercialUse: false },
});

const ownedVideoItem = (id: string): StashItem => ({
  ...FIXTURES.video,
  id,
  rights: { ...FIXTURES.video.rights, use: "owned", commercialUse: true },
});

describe("motion save race (A-04)", () => {
  it("a late Save of A must not replace B after the newer motion render and save", async () => {
    const { doc, frameId, make, read } = setup("motion");
    const id = addText(doc, { frameId, text: "A", width: 100, height: 40 }, LOCAL);
    const publish = async (name: string) => {
      const snap = await read();
      const path = `makes/${make.id}/${name}.mp4`;
      const fingerprint = motionFingerprint(snap.frame, snap.children);
      readyForOutput(ms, ms.get(make.id)!);
      ms.update(make.id, { spec: { motion: { path, fingerprint } } });
      return ms.addOutput(make.id, { kind: "mp4", media: { root: "store", path }, width: 600, height: 400, bytes: 10 });
    };
    const a = await publish("A");
    const poster = async () => ({ poster: null, durationS: 1 });
    let newer = "";
    const old = saveMake(scope, a, {}, base, {
      read,
      poster: async () => {
        setText(doc, id, "B", LOCAL);
        const b = await publish("B");
        const saved = await saveMake(scope, b, {}, base, { read, poster });
        newer = saved.item.id;
        expect(JSON.stringify(saved.item.payload)).toContain("B.mp4");
        return poster();
      },
    });
    await expect(old).rejects.toBeInstanceOf(MakeSaveError);
    await expect(old).rejects.toMatchObject({ status: 409 });
    const linked = ms.get(make.id)!;
    expect(linked.itemId).toBe(newer);
    expect(JSON.stringify(linked.spec)).toContain("B.mp4");
    expect(JSON.stringify(store.getItem(newer)!.payload)).toContain("B.mp4");
  });

  it("refuses a stale motion save with 409 when a newer render publishes mid-save (even before B is saved)", async () => {
    const { doc, frameId, make, read } = setup("motion");
    const id = addText(doc, { frameId, text: "v1", width: 100, height: 40 }, LOCAL);
    const board = store.createBoard({ title: "Motion board" });
    const publish = async (name: string) => {
      const snap = await read();
      const path = `makes/${make.id}/${name}.mp4`;
      const fingerprint = motionFingerprint(snap.frame, snap.children);
      readyForOutput(ms, ms.get(make.id)!);
      ms.update(make.id, { spec: { motion: { path, fingerprint } } });
      return ms.addOutput(make.id, { kind: "mp4", media: { root: "store", path }, width: 600, height: 400, bytes: 10 });
    };
    const v1 = await publish("v1");
    let v2Path = "";
    const stale = saveMake(scope, v1, { boardIds: [board.id] }, base, {
      read,
      poster: async () => {
        setText(doc, id, "v2", LOCAL);
        const v2 = await publish("v2");
        v2Path = (v2.spec as { motion: { path: string } }).motion.path;
        return { poster: null, durationS: 1 };
      },
    });
    await expect(stale).rejects.toMatchObject({ status: 409 });
    expect(ms.get(make.id)!.itemId).toBeNull();
    expect(JSON.stringify(ms.get(make.id)!.spec)).toContain(v2Path);
    expect(store.listSaves(board.id)).toEqual([]);
  });
});

describe("fallback ad export provenance and rights (A-05)", () => {
  const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const okRender = async () => ({ bytes: PNG, contentType: "image/png", blocked: [] });
  const offlineRender = async () => {
    throw new ExportUnavailableError("offline");
  };

  it("fallback ad PNG should retain the restricted source that was present at export", async () => {
    const { doc, frameId, make, read } = setup("ad");
    const image = FIXTURES.image;
    const child = addLayer(doc, { frameId, itemId: image.id, itemKind: "image", media: image.payload.media, mediaKind: "image", x: 0, y: 0, width: 200, height: 200 }, LOCAL);
    const a = await exportMake(scope, make, { format: "png", scale: 1 }, base, { read, render: okRender, link: async () => undefined });
    remove(doc, [child], LOCAL);
    const done = await saveMake(scope, a.make, {}, base, { read, render: offlineRender, lookup: () => null });
    expect(done.item.cover?.media).toEqual(a.output.media);
    expect(done.item.provenance.madeFrom).toEqual([{ itemId: image.id, part: null, role: "media" }]);
    expect(done.make.madeFrom).toEqual([{ itemId: image.id, part: null, role: "media" }]);
    expect(done.item.rights.commercialUse).toBe(false);
  });

  it("fallback ad PNG without recorded provenance never claims commercial use", async () => {
    const { make, read } = setup("ad");
    readyForOutput(ms, make);
    const legacy = ms.addOutput(make.id, { kind: "png", media: { root: "store", path: `makes/${make.id}/legacy.png` }, width: 600, height: 400, bytes: PNG.byteLength });
    const done = await saveMake(scope, legacy, {}, base, { read, render: offlineRender, lookup: () => null });
    expect(done.item.cover?.media).toEqual(legacy.outputs.at(-1)!.media);
    expect(done.item.rights.commercialUse).toBe(false);
    expect(done.item.rights.use).toBe("educational");
  });

  it("fallback ad PNG recorded with no sources keeps owned commercial rights", async () => {
    const { doc, frameId, make, read } = setup("ad");
    addText(doc, { frameId, text: "Own copy", width: 200, height: 40 }, LOCAL);
    const a = await exportMake(scope, make, { format: "png", scale: 1 }, base, { read, render: okRender, link: async () => undefined });
    expect(a.output.provenance?.madeFrom).toEqual([]);
    const done = await saveMake(scope, a.make, {}, base, { read, render: offlineRender, lookup: () => null });
    expect(done.item.cover?.media).toEqual(a.output.media);
    expect(done.item.provenance.madeFrom).toEqual([]);
    expect(done.item.rights.use).toBe("owned");
    expect(done.item.rights.commercialUse).toBe(true);
  });

  it("fallback when frame is missing (404) retains export-time provenance and restricted rights", async () => {
    const { doc, frameId, make, read } = setup("ad");
    const restricted = { ...FIXTURES.image, rights: { ...FIXTURES.image.rights, use: "educational" as const, commercialUse: false } };
    addLayer(doc, { frameId, itemId: restricted.id, itemKind: "image", media: restricted.payload.media, mediaKind: "image", x: 0, y: 0, width: 200, height: 200 }, LOCAL);
    const a = await exportMake(scope, make, { format: "png", scale: 1 }, base, { read, render: okRender, link: async () => undefined });
    const done = await saveMake(scope, a.make, {}, base, { read: async () => null, render: okRender, lookup: (id) => (id === restricted.id ? restricted : null) });
    expect(done.item.cover?.media).toEqual(a.output.media);
    expect(done.item.provenance.madeFrom).toEqual([{ itemId: restricted.id, part: null, role: "media" }]);
    expect(done.item.rights.commercialUse).toBe(false);
    expect(done.item.rights.use).toBe("educational");
  });

  it("export exceeding MADE_FROM_MAX sources omits truncated provenance so fallback never claims commercial use", async () => {
    const { doc, frameId, make, read } = setup("ad");
    for (let i = 0; i <= MADE_FROM_MAX; i++) {
      addLayer(doc, { frameId, itemId: `src-${i}`, itemKind: "image", media: FIXTURES.image.payload.media, mediaKind: "image", x: 0, y: 0, width: 10, height: 10 }, LOCAL);
    }
    const a = await exportMake(scope, make, { format: "png", scale: 1 }, base, { read, render: okRender, link: async () => undefined });
    expect(a.output.provenance).toBeUndefined();
    const done = await saveMake(scope, a.make, {}, base, { read: async () => null, render: offlineRender, lookup: () => null });
    expect(done.item.rights.commercialUse).toBe(false);
  });

  it("ad composed with restricted palette after own export keeps palette source across offline then fresh save", async () => {
    const { doc, frameId, make, read } = setup("ad");
    addText(doc, { frameId, text: "Own headline", width: 200, height: 40 }, LOCAL);
    const exported = await exportMake(scope, make, { format: "png", scale: 1 }, base, { read, render: okRender, link: async () => undefined });
    const palette = restrictedItem(FIXTURES.palette);
    const composed = buildAdSpec({ frame: { width: 600, height: 400 }, headline: "Own headline", palette: { itemId: palette.id, colors: ["#111111", "#ffffff"] } });
    const updated = ms.update(make.id, { spec: composed.spec, madeFrom: composed.madeFrom }, { bumpRev: true });
    const lookup = (id: string) => (id === palette.id ? palette : null);
    const offline = await saveMake(scope, updated, {}, base, { read, render: offlineRender, lookup });
    expect(offline.item.cover?.media).toEqual(exported.output.media);
    expect(offline.item.provenance.madeFrom).toContainEqual({ itemId: palette.id, part: null, role: "palette" });
    expect(offline.make.madeFrom).toContainEqual({ itemId: palette.id, part: null, role: "palette" });
    expect(offline.item.rights.commercialUse).toBe(false);
    const fresh = await saveMake(scope, offline.make, {}, base, { read, render: okRender, link: async () => undefined, lookup });
    expect(fresh.item.provenance.madeFrom).toContainEqual({ itemId: palette.id, part: null, role: "palette" });
    expect(fresh.make.madeFrom).toContainEqual({ itemId: palette.id, part: null, role: "palette" });
    expect(fresh.item.rights.commercialUse).toBe(false);
  });

  it("board with restricted layer added after own export keeps layer source across offline then fresh save", async () => {
    const { doc, frameId, make, read } = setup("board");
    addText(doc, { frameId, text: "Own board", width: 200, height: 40 }, LOCAL);
    const exported = await exportMake(scope, make, { format: "png", scale: 1 }, base, { read, render: okRender, link: async () => undefined });
    const restricted = restrictedItem(FIXTURES.image);
    addLayer(doc, { frameId, itemId: restricted.id, itemKind: "image", media: FIXTURES.image.payload.media, mediaKind: "image", x: 0, y: 0, width: 200, height: 200 }, LOCAL);
    const lookup = (id: string) => (id === restricted.id ? restricted : null);
    const offline = await saveMake(scope, exported.make, {}, base, { read, render: offlineRender, lookup });
    expect(offline.item.cover?.media).toEqual(exported.output.media);
    expect(offline.item.provenance.madeFrom).toContainEqual({ itemId: restricted.id, part: null, role: "media" });
    expect(offline.make.madeFrom).toContainEqual({ itemId: restricted.id, part: null, role: "media" });
    expect(offline.item.rights.commercialUse).toBe(false);
    const fresh = await saveMake(scope, offline.make, {}, base, { read, render: okRender, link: async () => undefined, lookup });
    expect(fresh.item.provenance.madeFrom).toContainEqual({ itemId: restricted.id, part: null, role: "media" });
    expect(fresh.make.madeFrom).toContainEqual({ itemId: restricted.id, part: null, role: "media" });
    expect(fresh.item.rights.commercialUse).toBe(false);
  });

  it("offline fallback ad PNG with a resolved restricted source retains source and non-commercial rights", async () => {
    const { doc, frameId, make, read } = setup("ad");
    const restricted = restrictedItem(FIXTURES.image);
    const child = addLayer(doc, { frameId, itemId: restricted.id, itemKind: "image", media: FIXTURES.image.payload.media, mediaKind: "image", x: 0, y: 0, width: 200, height: 200 }, LOCAL);
    const exported = await exportMake(scope, make, { format: "png", scale: 1 }, base, { read, render: okRender, link: async () => undefined });
    remove(doc, [child], LOCAL);
    const lookup = vi.fn((id: string) => (id === restricted.id ? restricted : null));
    const done = await saveMake(scope, exported.make, {}, base, { read, render: offlineRender, lookup });
    expect(lookup).toHaveBeenCalledWith(restricted.id);
    expect(done.item.cover?.media).toEqual(exported.output.media);
    expect(done.item.provenance.madeFrom).toEqual([{ itemId: restricted.id, part: null, role: "media" }]);
    expect(done.item.rights.use).toBe("educational");
    expect(done.item.rights.commercialUse).toBe(false);
  });

  it("an owned source with commercialUse false keeps the saved make reference-only (was a known gap)", async () => {
    const { doc, frameId, make, read } = setup("ad");
    expect(FIXTURES.image.rights.use).toBe("owned");
    expect(FIXTURES.image.rights.commercialUse).toBe(false);
    const child = addLayer(doc, { frameId, itemId: FIXTURES.image.id, itemKind: "image", media: FIXTURES.image.payload.media, mediaKind: "image", x: 0, y: 0, width: 200, height: 200 }, LOCAL);
    const exported = await exportMake(scope, make, { format: "png", scale: 1 }, base, { read, render: okRender, link: async () => undefined });
    remove(doc, [child], LOCAL);
    const done = await saveMake(scope, exported.make, {}, base, { read, render: offlineRender, lookup: (id) => (id === FIXTURES.image.id ? FIXTURES.image : null) });
    expect(done.item.provenance.madeFrom).toEqual([{ itemId: FIXTURES.image.id, part: null, role: "media" }]);
    // Saving never upgrades rights: an owned source counts as allowed only when its own commercialUse is true.
    expect(done.item.rights.use).toBe("educational");
    expect(done.item.rights.commercialUse).toBe(false);
  });
});

describe("clip poster provenance and same-rev render race", () => {
  const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const okRender = async () => ({ bytes: PNG, contentType: "image/png", blocked: [] });

  it.each(["png", "jpg"] as const)("clip with restricted %s poster retains restricted source and non-commercial rights", async (format) => {
    const { doc, frameId, make, read } = setup("clip");
    const tl = timeline(1);
    const ownedId = tl.segments[0]!.itemId;
    const owned = ownedVideoItem(ownedId);
    const restricted = restrictedItem(FIXTURES.image);
    const child = addLayer(doc, { frameId, itemId: restricted.id, itemKind: "image", media: FIXTURES.image.payload.media, mediaKind: "image", x: 0, y: 0, width: 200, height: 200 }, LOCAL);
    const exported = await exportMake(scope, make, { format, scale: 1 }, base, { read, render: okRender, link: async () => undefined });
    remove(doc, [child], LOCAL);
    ms.update(make.id, { spec: { timeline: tl } }, { bumpRev: true });
    const rendered = ms.addOutput(make.id, { kind: "mp4", media: { root: "store", path: `makes/${make.id}/clip.mp4` }, width: 1920, height: 1080, bytes: 10 });
    const lookup = (id: string) => (id === ownedId ? owned : id === restricted.id ? restricted : null);
    const saved = await saveMake(scope, rendered, {}, base, { read, poster: async () => ({ poster: null, durationS: 2 }), lookup });
    expect(saved.item.cover?.media).toEqual(exported.output.media);
    expect(saved.item.provenance.madeFrom).toContainEqual({ itemId: ownedId, part: null, role: "media" });
    expect(saved.item.provenance.madeFrom).toContainEqual({ itemId: restricted.id, part: null, role: "media" });
    expect(saved.item.rights.commercialUse).toBe(false);
  });

  it("clip with legacy poster without provenance prefers grabbed poster, or applies unknown-source restriction when grab fails", async () => {
    const { make, read } = setup("clip");
    const tl = timeline(1);
    const ownedId = tl.segments[0]!.itemId;
    const owned = ownedVideoItem(ownedId);
    const lookup = (id: string) => (id === ownedId ? owned : null);
    ms.update(make.id, { spec: { timeline: tl } }, { bumpRev: true });
    const legacyPath = `makes/${make.id}/legacy-poster.png`;
    ms.addOutput(make.id, { kind: "png", media: { root: "store", path: legacyPath }, width: 600, height: 400, bytes: PNG.byteLength });
    const rendered = ms.addOutput(make.id, { kind: "mp4", media: { root: "store", path: `makes/${make.id}/clip.mp4` }, width: 1920, height: 1080, bytes: 10 });

    const grabbedMedia: MediaRef = { root: "store", path: `makes/${make.id}/grabbed-poster.jpg` };
    const withGrab = await saveMake(scope, rendered, {}, base, {
      read,
      poster: async () => ({ poster: { media: grabbedMedia, width: 1920, height: 1080 }, durationS: 2 }),
      lookup,
    });
    expect(withGrab.item.cover?.media).toEqual(grabbedMedia);
    expect(withGrab.item.rights.commercialUse).toBe(true);

    const withoutGrab = await saveMake(scope, withGrab.make, {}, base, {
      read,
      poster: async () => ({ poster: null, durationS: 2 }),
      lookup,
    });
    expect(withoutGrab.item.cover?.media).toEqual({ root: "store", path: legacyPath });
    expect(withoutGrab.item.rights.commercialUse).toBe(false);
    expect(withoutGrab.item.rights.use).toBe("educational");
  });

  it("late Save of clip A must not replace B after a newer render at the same revision", async () => {
    const { make, read } = setup("clip");
    const tl = timeline(1);
    const ownedId = tl.segments[0]!.itemId;
    const owned = ownedVideoItem(ownedId);
    const lookup = (id: string) => (id === ownedId ? owned : store.getItem(id));
    ms.update(make.id, { spec: { timeline: tl } }, { bumpRev: true });
    const a = ms.addOutput(make.id, { kind: "mp4", media: { root: "store", path: `makes/${make.id}/A.mp4` }, width: 1920, height: 1080, bytes: 10 });
    const poster = async () => ({ poster: null, durationS: 2 });
    let newer = "";
    const old = saveMake(scope, a, {}, base, {
      read,
      lookup,
      poster: async () => {
        const b = ms.addOutput(make.id, { kind: "mp4", media: { root: "store", path: `makes/${make.id}/B.mp4` }, width: 1920, height: 1080, bytes: 10 });
        expect(b.rev).toBe(a.rev);
        const saved = await saveMake(scope, b, {}, base, { read, lookup, poster });
        newer = saved.item.id;
        expect(JSON.stringify(saved.item.payload)).toContain("B.mp4");
        return poster();
      },
    });
    await expect(old).rejects.toBeInstanceOf(MakeSaveError);
    await expect(old).rejects.toMatchObject({ status: 409 });
    expect(ms.get(make.id)!.itemId).toBe(newer);
    expect(JSON.stringify(store.getItem(newer)!.payload)).toContain("B.mp4");
  });
});
