import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { WORLD_LIMIT } from "@stash/schema";
import {
  addLayer, addShape, addSwatch, addText, createCanvasDoc, createFrame, createUndoManager,
  frameChildren, getFrame, listItemNodes, markMembershipStep, membershipUndoProblem, ops,
  orderMembership, planCardToLayer, planLayerAcross, planLayerToCard, setAnim, setLocked,
  setStyle, trackMembership, updateProblem, type CardDraw, type LayerSourceItem, type MembershipStep,
} from "../src/index.ts";
import { applySteps as apply, arts, cloneDoc, delta, pull, U } from "./helpers.ts";

const media = (path: string) => ({ root: "store" as const, path });
const IMAGE: LayerSourceItem = { id: "img", kind: "image", title: "Lemon", cover: null, payload: { media: media("u/a.jpg"), width: 1600, height: 1200 } } as never;
const VIDEO: LayerSourceItem = { id: "vid", kind: "video", title: "Clip", cover: null, payload: { media: media("u/v.mp4"), poster: media("u/p.jpg"), width: 1920, height: 1080 } } as never;
const MOTION: LayerSourceItem = { id: "mo", kind: "motion", title: "Slide", cover: { media: media("u/m.jpg"), width: 1920, height: 1080 }, payload: { media: null } } as never;
const ALL = [IMAGE, VIDEO, MOTION];
const itemOf = (id: string) => ALL.find((i) => i.id === id) ?? null;
const draw = (item: LayerSourceItem): CardDraw => ({ title: item.title ?? item.id, cover: null, width: 400, height: 300 });
const frame = (doc: Y.Doc, x = 0, makeType = "board", presetId = "board-free") => createFrame(doc, { makeType: makeType as never, presetId, x, y: 0 }, U);
const card = (doc: Y.Doc, item: LayerSourceItem, x = 0.2, width = 321.25) =>
  ops.placeItem(doc, { itemId: item.id, itemKind: item.kind, x, y: 0.7, width, height: 240.5, cache: { title: item.title ?? "" } }, U);
const layer = (doc: Y.Doc, f: string, item = IMAGE, extra: Record<string, unknown> = {}) =>
  addLayer(doc, { frameId: f, itemId: item.id, itemKind: item.kind, media: (item.payload as { media: never }).media ?? item.cover!.media, mediaKind: item.kind === "video" ? "video" : "image", x: 10.5, y: 20.25, width: 300.75, height: 200.5, fit: "contain", role: "background", name: "Lemon", ...extra }, U);
const json = (d: Y.Doc, id: string) => arts(d).get(id)?.toJSON() as Record<string, unknown> | undefined;
const check = (server: Y.Doc, from: Y.Doc) => updateProblem(server, delta(from, server), { resolveItem: itemOf });
const step = (r: MembershipStep | string) => { if (typeof r === "string") throw new Error(r); return r; };
const join = (doc: Y.Doc, id: string, f: string, item = IMAGE) => apply(doc, [planCardToLayer(doc, id, f, item)]);
const eject = (doc: Y.Doc, id: string, item = IMAGE) => apply(doc, [planLayerToCard(doc, id, item, draw(item))]);
const without = (o: Record<string, unknown> | undefined, ...keys: string[]) => Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => !keys.includes(k)));

describe("in-place card/layer membership & round trips", () => {
  it("moves card into frame in place, keeps stack order & world-limit coords, undoes cleanly, and refuses invalid cards/frames", () => {
    const doc = createCanvasDoc(), f = frame(doc), c = card(doc, IMAGE), before = json(doc, c), um = createUndoManager(doc, U);
    join(doc, c, f);
    expect(listItemNodes(doc)).toHaveLength(0);
    expect(frameChildren(doc, f).map((n) => n.id)).toEqual([c]);
    expect(json(doc, c)).toMatchObject({ type: "layer", parentId: f, left: 0.2, top: 0.7, width: 321.25, height: 240.5, fit: "cover", role: null, media: media("u/a.jpg"), mediaKind: "image" });
    um.undo(); expect(json(doc, c)).toEqual(before);
    for (const kind of ["palette", "design-kit", "brand-guideline", "font-family", "link", "prompt", "recipe", "editing-tactic", "site-template"]) {
      const nc = ops.placeItem(doc, { itemId: `x-${kind}`, itemKind: kind as never, x: 0, y: 0, cache: { title: kind } }, U);
      expect(planCardToLayer(doc, nc, f, { id: `x-${kind}`, kind } as never)).toMatch(/stays a card/);
    }
    expect(planCardToLayer(doc, c, f, undefined)).toMatch(/still loading/);
    expect(planCardToLayer(doc, c, f, null)).toMatch(/gone/);
    expect(planCardToLayer(doc, c, f, VIDEO)).toMatch(/does not match/);
    expect(planCardToLayer(doc, c, f, IMAGE, 400)).toMatch(/full/);
    setLocked(doc, [f], true, U); expect(planCardToLayer(doc, c, f, IMAGE)).toMatch(/frame is locked/);
    setLocked(doc, [f], false, U); setLocked(doc, [c], true, U); expect(planCardToLayer(doc, c, f, IMAGE)).toMatch(/locked/);
    const d2 = createCanvasDoc(), f2 = frame(d2, WORLD_LIMIT - 1200);
    const bot = card(d2, IMAGE, WORLD_LIMIT - 100), top = card(d2, IMAGE, WORLD_LIMIT, 321);
    apply(d2, [step(planCardToLayer(d2, top, f2, IMAGE)), step(planCardToLayer(d2, bot, f2, IMAGE, 1))]);
    expect(frameChildren(d2, f2).map((n) => n.id)).toEqual([bot, top]);
    expect(json(d2, top)?.left).toBe(WORLD_LIMIT);
  });
  it.each([IMAGE, VIDEO, MOTION])("round trips card -> layer -> card -> layer keeping fields (%s)", (item) => {
    const doc = createCanvasDoc(), f = frame(doc), c = card(doc, item);
    ops.setView(doc, c, item.kind === "image" ? { viewCrop: "1:1" } : { viewTrimIn: 1.5 }, U);
    ops.setDisplay(doc, c, "card", U);
    const asCard = json(doc, c);
    join(doc, c, f, item);
    setStyle(doc, [c], { fit: "contain", role: "background", opacity: 0.5, radius: 20 }, U);
    arts(doc).get(c)!.set("angle", 20);
    const asLayer = json(doc, c);
    eject(doc, c, item);
    expect(without(json(doc, c), "orderIndex", "cache", "angle", "fit", "role", "opacity", "radius", "media", "mediaKind")).toEqual(without(asCard, "orderIndex", "cache", "angle"));
    join(doc, c, f, item);
    expect(without(json(doc, c), "orderIndex", "cache")).toEqual(without(asLayer, "orderIndex", "cache"));
  });
  it("preserves part/scale/box on layer -> card -> layer, refuses unsupported layer fields/kinds/flipped/damaged keys", () => {
    const doc = createCanvasDoc(), f = frame(doc);
    const vidAsset = { ...VIDEO, assets: [{ kind: "video", media: media("u/a0.mp4"), poster: media("u/a0.jpg"), width: 640, height: 360 }] } as LayerSourceItem;
    const l = addLayer(doc, { frameId: f, itemId: vidAsset.id, itemKind: "video", part: "assets[0]", media: media("u/a0.jpg"), mediaKind: "image", x: 1.5, y: 2.25, width: 99.5, height: 50.25, fit: "fill", role: "component", name: "Poster" }, U);
    setStyle(doc, [l], { opacity: 0.3, radius: 7 }, U);
    arts(doc).get(l)!.set("angle", -12.5); arts(doc).get(l)!.set("scaleX", 1.5); arts(doc).get(l)!.set("scaleY", 0.75);
    const before = json(doc, l);
    apply(doc, [step(planLayerToCard(doc, l, vidAsset, draw(vidAsset)))]);
    expect(json(doc, l)).toMatchObject({ type: "item", part: "assets[0]", parentId: null, display: "card", scaleX: 1.5, scaleY: 0.75 });
    ops.setView(doc, l, { viewTrimIn: 2 }, U);
    apply(doc, [step(planCardToLayer(doc, l, f, vidAsset))]);
    expect(without(json(doc, l), "orderIndex", "cache", "display", "viewTrimIn")).toEqual(without(before, "orderIndex"));
    arts(doc).get(l)!.set("scaleX", -1);
    expect(planLayerToCard(doc, l, vidAsset, draw(vidAsset))).toMatch(/flipped/);
    const scr = frame(doc, 0, "app-screen", "app-iphone"), other = frame(doc, 3000, "app-screen", "app-iphone");
    const clip = frame(doc, 6000, "clip", "clip-wide"), mo = frame(doc, 9000, "motion", "motion-wide");
    const anim = layer(doc, mo); setAnim(doc, anim, [{ prop: "opacity", t: 0, dur: 0.6, from: 0, to: 1, ease: "easeOutExpo" }], U);
    const link = layer(doc, scr); arts(doc).get(link)!.set("linkTo", other);
    const trimmed = layer(doc, clip, VIDEO); arts(doc).get(trimmed)!.set("trimIn", 1);
    const cover = layer(doc, scr, MOTION, { part: "cover" });
    const text = addText(doc, { frameId: scr, text: "Hi", x: 0, y: 0, width: 100, height: 40 }, U);
    const shape = addShape(doc, { frameId: scr, shape: "rect", x: 0, y: 0, width: 50, height: 50 }, U);
    const swatch = addSwatch(doc, { frameId: scr, hex: "#ff0000", x: 60, y: 0, width: 50, height: 50 }, U);
    const plain = layer(doc, scr);
    expect(planLayerToCard(doc, anim, IMAGE, draw(IMAGE))).toMatch(/motion steps/);
    expect(planLayerToCard(doc, link, IMAGE, draw(IMAGE))).toMatch(/links to a screen/);
    expect(planLayerToCard(doc, trimmed, VIDEO, draw(VIDEO))).toMatch(/video trims/);
    expect(planLayerToCard(doc, cover, MOTION, draw(MOTION))).toMatch(/part cover has no card view/);
    expect(planLayerToCard(doc, text, null, null)).toMatch(/text layer has no library item/);
    expect(planLayerToCard(doc, shape, null, null)).toMatch(/shape layer has no library item/);
    expect(planLayerToCard(doc, swatch, null, null)).toMatch(/swatch layer has no library item/);
    expect(planLayerToCard(doc, plain, null, null)).toMatch(/its library item is gone/);
    expect(planLayerToCard(doc, plain, VIDEO, draw(VIDEO))).toMatch(/does not match/);
    eject(doc, plain);
    const replaced = { ...IMAGE, payload: { ...(IMAGE.payload as object), media: media("u/new.jpg") } } as LayerSourceItem;
    expect(planCardToLayer(doc, plain, f, replaced)).toMatch(/no longer its library item's/);
    join(doc, plain, f);
    expect(json(doc, plain)?.media).toEqual(media("u/a.jpg"));
    const dBad = createCanvasDoc(), fb = frame(dBad), cb = card(dBad, IMAGE), s = step(planCardToLayer(dBad, cb, fb, IMAGE));
    arts(dBad).get(fb)!.set("orderIndex", "zz~~");
    expect(orderMembership(dBad, [s])).toMatch(/order keys are damaged/);
  });
});

describe("concurrent peer membership & undo guard", () => {
  it("converges on one node when two peers join into two frames, preserves peer field edits, and handles eject vs move-across", () => {
    const base = createCanvasDoc(), f = frame(base), g = frame(base, 4000), c = card(base, IMAGE);
    const a = cloneDoc(base), b = cloneDoc(base), server = cloneDoc(base);
    join(a, c, f); join(b, c, g);
    for (const p of [a, b]) { expect(check(server, p)).toBeNull(); Y.applyUpdate(server, delta(p, server)); }
    pull(a, server); pull(b, server);
    expect(json(a, c)).toEqual(json(b, c));
    expect(frameChildren(a, f).length + frameChildren(a, g).length).toBe(1);
    const b2 = createCanvasDoc(), f2 = frame(b2), l = layer(b2, f2);
    const pa = cloneDoc(b2), pb = cloneDoc(b2), srv2 = cloneDoc(b2), um = createUndoManager(pa, U);
    eject(pa, l); setStyle(pb, [l], { fit: "fill", opacity: 0.25 }, U);
    for (const p of [pb, pa]) { expect(check(srv2, p)).toBeNull(); Y.applyUpdate(srv2, delta(p, srv2)); }
    pull(pa, srv2);
    expect(json(pa, l)).toMatchObject({ type: "item", fit: "fill", opacity: 0.25 });
    um.undo();
    expect(json(pa, l)).toMatchObject({ type: "layer", parentId: f2, fit: "fill", opacity: 0.25 });
    expect(check(srv2, pa)).toBeNull();
    for (const ejectFirst of [true, false]) {
      const b3 = createCanvasDoc(), fa = frame(b3), fb = frame(b3, 4000), l3 = layer(b3, fa);
      const x = cloneDoc(b3), y = cloneDoc(b3), s3 = cloneDoc(b3);
      eject(x, l3); apply(y, [step(planLayerAcross(y, l3, fb))]);
      for (const p of ejectFirst ? [x, y] : [y, x]) { expect(check(s3, p)).toBeNull(); Y.applyUpdate(s3, delta(p, s3)); }
      const n = json(s3, l3)!;
      expect([[n.type, n.parentId]]).toSatisfy((v: unknown[][]) => [["item", null], ["layer", fb]].some((w) => JSON.stringify(w) === JSON.stringify(v[0])));
    }
  });
  it.each([[2_000_000_001, 1_000_000_001], [1_000_000_001, 2_000_000_001]])("guards concurrent join undo regardless of clientID winner (%i vs %i)", (ca, cb) => {
    const base = createCanvasDoc(), f = frame(base), g = frame(base, 4000), c = card(base, IMAGE);
    const a = cloneDoc(base, ca), b = cloneDoc(base, cb), server = cloneDoc(base), um = createUndoManager(a, U);
    trackMembership(um);
    const s = step(planCardToLayer(a, c, f, IMAGE)); apply(a, [s]); markMembershipStep(um, [s]);
    join(b, c, g);
    for (const d of [a, b]) { expect(check(server, d)).toBeNull(); Y.applyUpdate(server, delta(d, server)); }
    pull(a, server);
    const won = json(a, c)!.parentId === f, problem = membershipUndoProblem(a, um, "undo");
    if (won) {
      expect(problem).toMatch(/someone else moved it at the same time/);
      um.undo(); expect(check(server, a)).toMatch(/type|parentId|orderIndex/);
    } else {
      expect(problem).toBeNull();
      const before = JSON.stringify(a.getMap("artboards").toJSON());
      um.undo(); expect(JSON.stringify(a.getMap("artboards").toJSON())).toBe(before);
    }
  });
  it("guards undo after frame delete, peer move, popped overwritten step, missing resolver item, and concurrent frame delete", () => {
    const base = createCanvasDoc(), f = frame(base), g = frame(base, 4000), l = layer(base, f), c = card(base, IMAGE, 1400);
    const a = cloneDoc(base, 11), b = cloneDoc(base, 22), server = cloneDoc(base, 33), um = createUndoManager(a, U);
    trackMembership(um);
    const s = step(planLayerToCard(a, l, IMAGE, draw(IMAGE))); apply(a, [s]); markMembershipStep(um, [s]); um.stopCapturing();
    ops.moveNodes(a, [c], 50, 40, U); um.stopCapturing();
    Y.applyUpdate(server, delta(a, server)); pull(b, server);
    ops.deleteNodes(b, [f], U); ops.moveNodes(b, [c], 60, 30, U);
    Y.applyUpdate(server, delta(b, server)); pull(a, server);
    const before = JSON.stringify(a.getMap("artboards").toJSON());
    expect(membershipUndoProblem(a, um, "undo")).toMatch(/frame was deleted/);
    expect(JSON.stringify(a.getMap("artboards").toJSON())).toBe(before);
    expect(check(server, a)).toBeNull();
    // Redo works; peer move blocks undo; missing resolver item blocks undo; concurrent frame delete drops ejected node.
    const d2 = createCanvasDoc(), f2 = frame(d2), g2 = frame(d2, 4000), c2 = card(d2, IMAGE);
    const pa = cloneDoc(d2), pb = cloneDoc(d2), u2 = createUndoManager(pa, U); trackMembership(u2);
    const s2 = step(planCardToLayer(pa, c2, f2, IMAGE)); apply(pa, [s2]); markMembershipStep(u2, [s2]);
    expect(membershipUndoProblem(pa, u2, "undo")).toBeNull(); u2.undo();
    expect(membershipUndoProblem(pa, u2, "redo")).toBeNull(); u2.redo();
    pull(pb, pa); apply(pb, [step(planLayerAcross(pb, c2, g2))]); pull(pa, pb);
    expect(membershipUndoProblem(pa, u2, "undo")).toMatch(/moved by someone else/);
    const d3 = createCanvasDoc(), f3 = frame(d3), l3 = layer(d3, f3), u3 = createUndoManager(d3, U); trackMembership(u3);
    const s3 = step(planLayerToCard(d3, l3, IMAGE, draw(IMAGE))); apply(d3, [s3]); markMembershipStep(u3, [s3]); u3.stopCapturing();
    expect(membershipUndoProblem(d3, u3, "undo", { resolveItem: () => null })).toMatch(/library item is gone/);
    expect(membershipUndoProblem(d3, u3, "undo", { resolveItem: itemOf })).toBeNull();
    const d4 = createCanvasDoc(), f4 = frame(d4), l4 = layer(d4, f4), x = cloneDoc(d4), y = cloneDoc(d4);
    eject(x, l4); ops.deleteNodes(y, [f4], U); Y.applyUpdate(x, delta(y, d4));
    expect(json(x, l4)).toBeUndefined();
    expect(getFrame(x, f4)).toBeNull();
    void g;
  });
});
