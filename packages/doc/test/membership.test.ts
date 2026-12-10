/**
 * N4 fix 1 (review of 21390cd, B1 B3 B4 B6 B8 B2): a card joins a frame, and a layer leaves one, in place. Same id,
 * same Y.Map, every field both shapes can hold kept; fields one shape cannot carry refuse the move.
 */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addLayer,
  addShape,
  addSwatch,
  addText,
  applyMembership,
  createCanvasDoc,
  createFrame,
  createUndoManager,
  frameChildren,
  getFrame,
  listItemNodes,
  markMembershipStep,
  membershipUndoProblem,
  ops,
  orderMembership,
  planCardToLayer,
  planLayerAcross,
  planLayerToCard,
  setAnim,
  setLocked,
  setStyle,
  trackMembership,
  updateProblem,
  LOCAL,
  type CardDraw,
  type LayerSourceItem,
  type MembershipStep,
} from "../src/index.ts";
import { WORLD_LIMIT } from "@stash/schema";

const U = LOCAL;
const media = (path: string) => ({ root: "store" as const, path });
const IMAGE: LayerSourceItem = { id: "img", kind: "image", title: "Lemon", cover: null, payload: { media: media("u/a.jpg"), width: 1600, height: 1200 } } as never;
const VIDEO: LayerSourceItem = { id: "vid", kind: "video", title: "Clip", cover: null, payload: { media: media("u/v.mp4"), poster: media("u/p.jpg"), width: 1920, height: 1080 } } as never;
const MOTION: LayerSourceItem = { id: "mo", kind: "motion", title: "Slide", cover: { media: media("u/m.jpg"), width: 1920, height: 1080 }, payload: { media: null } } as never;
const KIT: LayerSourceItem = { id: "kit", kind: "palette", title: "Kit", cover: null, payload: { swatches: [{ hex: "#ff0000" }] } } as never;
const ALL = [IMAGE, VIDEO, MOTION, KIT];
const itemOf = (id: string) => ALL.find((i) => i.id === id) ?? null;
const draw = (item: LayerSourceItem): CardDraw => ({ title: item.title ?? item.id, cover: null, width: 400, height: 300 });

const frame = (doc: Y.Doc, x = 0, makeType = "board", presetId = "board-free") => createFrame(doc, { makeType: makeType as never, presetId, x, y: 0 }, U);
const card = (doc: Y.Doc, item: LayerSourceItem, x = 0.2, width = 321.25) =>
  ops.placeItem(doc, { itemId: item.id, itemKind: item.kind, x, y: 0.7, width, height: 240.5, cache: { title: item.title ?? "" } }, U);
const layer = (doc: Y.Doc, f: string, item = IMAGE, extra: Record<string, unknown> = {}) =>
  addLayer(doc, { frameId: f, itemId: item.id, itemKind: item.kind, media: (item.payload as { media: never }).media ?? item.cover!.media, mediaKind: item.kind === "video" ? "video" : "image", x: 10.5, y: 20.25, width: 300.75, height: 200.5, fit: "contain", role: "background", name: "Lemon", ...extra }, U);
const json = (d: Y.Doc, id: string) => d.getMap<Y.Map<unknown>>("artboards").get(id)?.toJSON() as Record<string, unknown> | undefined;
const peer = (d: Y.Doc) => {
  const v = new Y.Doc();
  Y.applyUpdate(v, Y.encodeStateAsUpdate(d));
  return v;
};
const delta = (d: Y.Doc, base: Y.Doc) => Y.encodeStateAsUpdate(d, Y.encodeStateVector(base));
const check = (server: Y.Doc, from: Y.Doc) => updateProblem(server, delta(from, server), { resolveItem: itemOf });
const step = (r: MembershipStep | string) => {
  if (typeof r === "string") throw new Error(r);
  return r;
};
const apply = (doc: Y.Doc, steps: MembershipStep[]) => {
  const plan = orderMembership(doc, steps);
  if (typeof plan === "string") throw new Error(plan);
  applyMembership(doc, plan, U);
};
const join = (doc: Y.Doc, id: string, f: string, item = IMAGE) => apply(doc, [step(planCardToLayer(doc, id, f, item))]);
const eject = (doc: Y.Doc, id: string, item = IMAGE) => apply(doc, [step(planLayerToCard(doc, id, item, draw(item)))]);
const without = (o: Record<string, unknown> | undefined, ...keys: string[]) => Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => !keys.includes(k)));

describe("card into a frame, in place", () => {
  it("keeps the id and the exact box, and undoes back to the same card", () => {
    const doc = createCanvasDoc();
    const f = frame(doc);
    const c = card(doc, IMAGE);
    const before = json(doc, c);
    const um = createUndoManager(doc, U);
    join(doc, c, f);
    expect(listItemNodes(doc)).toHaveLength(0);
    expect(frameChildren(doc, f).map((n) => n.id)).toEqual([c]);
    expect(json(doc, c)).toMatchObject({ type: "layer", parentId: f, left: 0.2, top: 0.7, width: 321.25, height: 240.5, fit: "cover", role: null, media: media("u/a.jpg"), mediaKind: "image" });
    um.undo();
    expect(json(doc, c)).toEqual(before);
  });

  it("refuses palette, design-kit, brand-guideline and font cards, and every other non-media kind", () => {
    const doc = createCanvasDoc();
    const f = frame(doc);
    for (const kind of ["palette", "design-kit", "brand-guideline", "font-family", "link", "prompt", "recipe", "editing-tactic", "site-template"]) {
      const c = ops.placeItem(doc, { itemId: `x-${kind}`, itemKind: kind as never, x: 0, y: 0, cache: { title: kind } }, U);
      expect(planCardToLayer(doc, c, f, { id: `x-${kind}`, kind } as never)).toMatch(/stays a card; only images, videos, GIFs and motion join a frame/);
    }
  });

  it("refuses with a reason when the item is loading, gone or another one, or the frame cannot take it", () => {
    const doc = createCanvasDoc();
    const f = frame(doc);
    const c = card(doc, IMAGE);
    expect(planCardToLayer(doc, c, f, undefined)).toMatch(/still loading/);
    expect(planCardToLayer(doc, c, f, null)).toMatch(/gone/);
    expect(planCardToLayer(doc, c, f, VIDEO)).toMatch(/does not match/);
    expect(planCardToLayer(doc, c, f, IMAGE, 400)).toMatch(/full/);
    setLocked(doc, [f], true, U);
    expect(planCardToLayer(doc, c, f, IMAGE)).toMatch(/frame is locked/);
    setLocked(doc, [f], false, U);
    setLocked(doc, [c], true, U);
    expect(planCardToLayer(doc, c, f, IMAGE)).toMatch(/locked/);
  });

  it("puts several nodes on top in their prior stack order, not the click order", () => {
    const doc = createCanvasDoc();
    const f = frame(doc);
    const bottom = card(doc, IMAGE);
    const top = card(doc, IMAGE);
    apply(doc, [step(planCardToLayer(doc, top, f, IMAGE)), step(planCardToLayer(doc, bottom, f, IMAGE, 1))]);
    expect(frameChildren(doc, f).map((n) => n.id)).toEqual([bottom, top]);
  });

  it("moves two cards at the world limit together, unrounded (review B4)", () => {
    const doc = createCanvasDoc();
    const f = frame(doc, WORLD_LIMIT - 1200);
    const ok = card(doc, IMAGE, WORLD_LIMIT - 100);
    const edge = card(doc, IMAGE, WORLD_LIMIT, 321);
    apply(doc, [step(planCardToLayer(doc, ok, f, IMAGE)), step(planCardToLayer(doc, edge, f, IMAGE, 1))]);
    expect(frameChildren(doc, f).map((n) => n.id).sort()).toEqual([ok, edge].sort());
    expect(json(doc, edge)?.left).toBe(WORLD_LIMIT);
  });
});

describe("round trips keep every field both shapes hold (review B6, B8)", () => {
  for (const item of [IMAGE, VIDEO, MOTION]) {
    it(`card → layer → card → layer, ${item.kind}`, () => {
      const doc = createCanvasDoc();
      const f = frame(doc);
      const c = card(doc, item);
      ops.setView(doc, c, item.kind === "image" ? { viewCrop: "1:1" } : { viewTrimIn: 1.5 }, U);
      ops.setDisplay(doc, c, "card", U);
      const asCard = json(doc, c);
      join(doc, c, f, item);
      setStyle(doc, [c], { fit: "contain", role: "background", opacity: 0.5, radius: 20 }, U);
      doc.getMap<Y.Map<unknown>>("artboards").get(c)!.set("angle", 20);
      const asLayer = json(doc, c);
      eject(doc, c, item);
      // Back as a card: every card field as it was (the draw cache is rebuilt from the item, the angle is the layer's).
      expect(without(json(doc, c), "orderIndex", "cache", "angle", "fit", "role", "opacity", "radius", "media", "mediaKind")).toEqual(without(asCard, "orderIndex", "cache", "angle"));
      join(doc, c, f, item);
      expect(without(json(doc, c), "orderIndex", "cache")).toEqual(without(asLayer, "orderIndex", "cache"));
    });
  }

  it("layer → card → layer keeps part, crop, fit, role, opacity, radius, angle, name and the exact box", () => {
    const doc = createCanvasDoc();
    const f = frame(doc);
    const item = { ...VIDEO, assets: [{ kind: "video", media: media("u/a0.mp4"), poster: media("u/a0.jpg"), width: 640, height: 360 }] } as LayerSourceItem;
    const l = addLayer(doc, { frameId: f, itemId: item.id, itemKind: "video", part: "assets[0]", media: media("u/a0.jpg"), mediaKind: "image", x: 1.5, y: 2.25, width: 99.5, height: 50.25, fit: "fill", role: "component", name: "Poster" }, U);
    setStyle(doc, [l], { opacity: 0.3, radius: 7 }, U);
    doc.getMap<Y.Map<unknown>>("artboards").get(l)!.set("angle", -12.5);
    const before = json(doc, l);
    apply(doc, [step(planLayerToCard(doc, l, item, draw(item)))]);
    expect(json(doc, l)).toMatchObject({ type: "item", part: "assets[0]", parentId: null, display: "card" });
    ops.setView(doc, l, { viewTrimIn: 2 }, U);
    apply(doc, [step(planCardToLayer(doc, l, f, item))]);
    expect(without(json(doc, l), "orderIndex", "cache", "display", "viewTrimIn")).toEqual(without(before, "orderIndex"));
    expect(json(doc, l)?.viewTrimIn).toBe(2);
  });

  it("refuses a layer with motion steps, a link, trims or a cover part, and a text layer, leaving it as it was", () => {
    const doc = createCanvasDoc();
    const screen = frame(doc, 0, "app-screen", "app-iphone");
    const other = frame(doc, 3000, "app-screen", "app-iphone");
    const clip = frame(doc, 6000, "clip", "clip-wide");
    const motion = frame(doc, 9000, "motion", "motion-wide");
    const anim = layer(doc, motion);
    setAnim(doc, anim, [{ prop: "opacity", t: 0, dur: 0.6, from: 0, to: 1, ease: "easeOutExpo" }], U);
    const link = layer(doc, screen);
    // A hotspot link as a screen make writes it (setLink also needs both screens in one make).
    doc.getMap<Y.Map<unknown>>("artboards").get(link)!.set("linkTo", other);
    const trimmed = layer(doc, clip, VIDEO);
    doc.getMap<Y.Map<unknown>>("artboards").get(trimmed)!.set("trimIn", 1);
    const cover = layer(doc, screen, MOTION, { part: "cover" });
    const text = addText(doc, { frameId: screen, text: "Hi", x: 0, y: 0, width: 100, height: 40 }, U);
    const plain = layer(doc, screen);
    const before = [anim, link, trimmed, cover, text].map((id) => json(doc, id));
    expect(planLayerToCard(doc, anim, IMAGE, draw(IMAGE))).toMatch(/motion steps/);
    expect(planLayerToCard(doc, link, IMAGE, draw(IMAGE))).toMatch(/links to a screen/);
    expect(planLayerToCard(doc, trimmed, VIDEO, draw(VIDEO))).toMatch(/video trims/);
    expect(planLayerToCard(doc, cover, MOTION, draw(MOTION))).toMatch(/part cover has no card view/);
    expect(planLayerToCard(doc, text, null, null)).toMatch(/text layer has no library item/);
    expect(planLayerToCard(doc, plain, null, draw(IMAGE))).toMatch(/gone/);
    // The web has no draw cache for a gone item: still "gone", not "loading" (Sol probe, fix 1).
    expect(planLayerToCard(doc, plain, null, null)).toMatch(/its library item is gone/);
    expect(planLayerToCard(doc, plain, VIDEO, draw(VIDEO))).toMatch(/does not match/);
    expect([anim, link, trimmed, cover, text].map((id) => json(doc, id))).toEqual(before);
    // Without those fields the same layers go: an app-screen layer, and a clip's video layer.
    eject(doc, plain);
    const clean = layer(doc, clip, VIDEO);
    eject(doc, clean, VIDEO);
    expect(listItemNodes(doc).map((n) => n.id).sort()).toEqual([plain, clean].sort());
  });
});

describe("two peers (review B1, B3)", () => {
  it("moving the same card into two frames converge to exactly one node", () => {
    const base = createCanvasDoc();
    const f = frame(base);
    const g = frame(base, 4000);
    const c = card(base, IMAGE);
    const a = peer(base),
      b = peer(base),
      server = peer(base);
    join(a, c, f);
    join(b, c, g);
    expect(check(server, a)).toBeNull();
    Y.applyUpdate(server, delta(a, server));
    expect(check(server, b)).toBeNull();
    Y.applyUpdate(server, delta(b, server));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(server));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(server));
    expect(json(a, c)).toEqual(json(b, c));
    expect(frameChildren(a, f).length + frameChildren(a, g).length).toBe(1);
    expect(listItemNodes(a)).toHaveLength(0);
  });

  it("a peer's field edit survives the move, both ways", () => {
    const base = createCanvasDoc();
    const f = frame(base);
    const l = layer(base, f);
    const a = peer(base),
      b = peer(base);
    eject(a, l);
    setStyle(b, [l], { fit: "fill", opacity: 0.25 }, U);
    Y.applyUpdate(a, delta(b, base));
    Y.applyUpdate(b, delta(a, base));
    expect(json(a, l)).toEqual(json(b, l));
    expect(json(a, l)).toMatchObject({ type: "item", fit: "fill", opacity: 0.25 });
  });

  it("local undo after a peer edit leaves a document the validator accepts", () => {
    const base = createCanvasDoc();
    const f = frame(base);
    const l = layer(base, f);
    const a = peer(base),
      b = peer(base),
      server = peer(base);
    const um = createUndoManager(a, U);
    eject(a, l);
    setStyle(b, [l], { fit: "fill", opacity: 0.25 }, U);
    expect(check(server, b)).toBeNull();
    Y.applyUpdate(server, delta(b, server));
    expect(check(server, a)).toBeNull();
    Y.applyUpdate(server, delta(a, server));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(server));
    um.undo();
    expect(json(a, l)).toMatchObject({ type: "layer", parentId: f, fit: "fill", opacity: 0.25 });
    expect(check(server, a)).toBeNull();
  });

  // Sol probe 1, fix 1: whichever peer wins the race, the loser's and the winner's guarded undo leave a valid document.
  // Yjs empties a key it cannot restore past a peer's concurrent write, so the winner's undo must be refused.
  for (const [ca, cb] of [[2_000_000_001, 1_000_000_001], [1_000_000_001, 2_000_000_001]] as const) {
    it(`undo after two peers joined the same card into two frames is refused or valid (client ids ${ca > cb ? "a > b" : "a < b"})`, () => {
      const base = createCanvasDoc();
      const f = frame(base);
      const g = frame(base, 4000);
      const c = card(base, IMAGE);
      const fresh = (id: number) => {
        const v = new Y.Doc();
        v.clientID = id;
        Y.applyUpdate(v, Y.encodeStateAsUpdate(base));
        return v;
      };
      const a = fresh(ca),
        b = fresh(cb),
        server = peer(base);
      const um = createUndoManager(a, U);
      trackMembership(um);
      const s = step(planCardToLayer(a, c, f, IMAGE));
      apply(a, [s]);
      markMembershipStep(um, [s]);
      join(b, c, g);
      for (const d of [a, b]) {
        expect(check(server, d)).toBeNull();
        Y.applyUpdate(server, delta(d, server));
      }
      Y.applyUpdate(a, Y.encodeStateAsUpdate(server));
      const won = json(a, c)!.parentId === f;
      const problem = membershipUndoProblem(a, um, "undo");
      // The loser's step was fully overwritten: Yjs takes no step for it (it pops past it), so there is nothing to refuse.
      if (won) expect(problem).toMatch(/someone else moved it at the same time/);
      else {
        expect(problem).toBeNull();
        const before = JSON.stringify(a.getMap("artboards").toJSON());
        um.undo();
        expect(JSON.stringify(a.getMap("artboards").toJSON())).toBe(before);
      }
      // Unguarded, the winner's undo is what the guard prevents: the key is emptied and the server rejects it.
      if (won) {
        um.undo();
        expect(check(server, a)).toMatch(/type|parentId|orderIndex/);
      }
    });
  }

  for (const order of ["eject first", "across first"]) {
    it(`one peer ejects while another moves the layer to a third frame: one whole membership wins (${order})`, () => {
      const base = createCanvasDoc();
      const f = frame(base);
      const g = frame(base, 4000);
      const l = layer(base, f);
      const a = peer(base),
        b = peer(base),
        server = peer(base);
      eject(a, l);
      apply(b, [step(planLayerAcross(b, l, g))]);
      const [first, second] = order === "eject first" ? [a, b] : [b, a];
      expect(check(server, first)).toBeNull();
      Y.applyUpdate(server, delta(first, server));
      expect(check(server, second)).toBeNull();
      Y.applyUpdate(server, delta(second, server));
      const n = json(server, l)!;
      expect([JSON.stringify([n.type, n.parentId])]).toSatisfy((v: string[]) => [JSON.stringify(["item", null]), JSON.stringify(["layer", g])].includes(v[0]!));
    });
  }
});

describe("undo of a membership change after a peer's change (review B2)", () => {
  const tracked = (doc: Y.Doc) => {
    const um = createUndoManager(doc, U);
    trackMembership(um);
    return um;
  };

  it("a layer whose frame was deleted since stays a card, and the document stays valid", () => {
    const base = createCanvasDoc();
    const f = frame(base);
    const l = layer(base, f);
    const a = peer(base),
      b = peer(base),
      server = peer(base);
    const um = tracked(a);
    const s = step(planLayerToCard(a, l, IMAGE, draw(IMAGE)));
    apply(a, [s]);
    markMembershipStep(um, [s]);
    Y.applyUpdate(b, delta(a, base));
    ops.deleteNodes(b, [f], U);
    Y.applyUpdate(server, Y.encodeStateAsUpdate(a));
    Y.applyUpdate(server, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    expect(membershipUndoProblem(a, um, "undo")).toMatch(/frame was deleted, so it stays a card/);
    expect(json(a, l)?.type).toBe("item");
    expect(check(server, a)).toBeNull();
  });

  it("refuses to undo a join a peer has since moved to another frame, and redo after an undo works", () => {
    const base = createCanvasDoc();
    const f = frame(base);
    const g = frame(base, 4000);
    const c = card(base, IMAGE);
    const a = peer(base),
      b = peer(base);
    const um = tracked(a);
    const s = step(planCardToLayer(a, c, f, IMAGE));
    apply(a, [s]);
    markMembershipStep(um, [s]);
    expect(membershipUndoProblem(a, um, "undo")).toBeNull();
    um.undo();
    expect(json(a, c)?.type).toBe("item");
    expect(membershipUndoProblem(a, um, "redo")).toBeNull();
    um.redo();
    expect(json(a, c)).toMatchObject({ type: "layer", parentId: f });
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    apply(b, [step(planLayerAcross(b, c, g))]);
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    expect(membershipUndoProblem(a, um, "undo")).toMatch(/moved by someone else/);
  });

  it("a truly concurrent delete of the source frame removes the ejected node with the frame (identity model)", () => {
    const base = createCanvasDoc();
    const f = frame(base);
    const l = layer(base, f);
    const a = peer(base),
      b = peer(base);
    eject(a, l);
    ops.deleteNodes(b, [f], U);
    Y.applyUpdate(a, delta(b, base));
    expect(json(a, l)).toBeUndefined();
    expect(getFrame(a, f)).toBeNull();
  });
});

describe("plan order", () => {
  it("refuses instead of throwing when the order keys are damaged", () => {
    const doc = createCanvasDoc();
    const f = frame(doc);
    const c = card(doc, IMAGE);
    const s = step(planCardToLayer(doc, c, f, IMAGE));
    doc.getMap<Y.Map<unknown>>("artboards").get(f)!.set("orderIndex", "zz~~");
    expect(orderMembership(doc, [s])).toMatch(/order keys are damaged/);
    expect(json(doc, c)?.type).toBe("item");
  });
});

describe("scale convention and native layers (review W1, B7)", () => {
  it("keeps a small, scaled layer's own box and scales both ways, and refuses a flipped one", () => {
    const doc = createCanvasDoc();
    const f = frame(doc);
    const l = layer(doc, f, IMAGE, { width: 8, height: 6.5 });
    const map = doc.getMap<Y.Map<unknown>>("artboards").get(l)!;
    map.set("scaleX", 1.5);
    map.set("scaleY", 0.75);
    const box = (id: string) => (({ left, top, width, height, scaleX, scaleY }) => ({ left, top, width, height, scaleX, scaleY }))(json(doc, id) as never);
    const before = box(l);
    eject(doc, l);
    // No card minimum and no folding the scale into the size: the card holds the layer's exact box and scales.
    expect(box(l)).toEqual(before);
    join(doc, l, f);
    expect(box(l)).toEqual(before);
    map.set("scaleX", -1);
    expect(planLayerToCard(doc, l, IMAGE, draw(IMAGE))).toMatch(/flipped/);
    expect(json(doc, l)?.type).toBe("layer");
  });

  it("refuses to take a shape or a swatch layer out of its frame, leaving it as it was", () => {
    const doc = createCanvasDoc();
    const f = frame(doc);
    const shape = addShape(doc, { frameId: f, shape: "rect", x: 0, y: 0, width: 50, height: 50 }, U);
    const swatch = addSwatch(doc, { frameId: f, hex: "#ff0000", x: 60, y: 0, width: 50, height: 50 }, U);
    const before = [shape, swatch].map((id) => json(doc, id));
    expect(planLayerToCard(doc, shape, null, null)).toMatch(/a shape layer has no library item/);
    expect(planLayerToCard(doc, swatch, null, null)).toMatch(/a swatch layer has no library item/);
    expect([shape, swatch].map((id) => json(doc, id))).toEqual(before);
  });
});

/** N4 fix 2 (Sol verify of 04e5fca): the undo guard judges the real step, with the item resolver; no media swap. */
describe("undo guard and rejoin (N4 fix 2)", () => {
  const fork = (d: Y.Doc, id: number) => {
    const v = createCanvasDoc();
    v.clientID = id;
    Y.applyUpdate(v, Y.encodeStateAsUpdate(d));
    return v;
  };
  const world = (d: Y.Doc) => JSON.stringify(d.getMap("artboards").toJSON());

  it("judges the step Yjs performs when it pops past a top step a peer fully overwrote (BLOCK 2)", () => {
    const seed = createCanvasDoc();
    const f = frame(seed);
    const l = layer(seed, f);
    const c = card(seed, IMAGE, 1400);
    const a = fork(seed, 11),
      b = fork(seed, 22),
      server = fork(seed, 33);
    const um = createUndoManager(a, U);
    trackMembership(um);
    const s = step(planLayerToCard(a, l, IMAGE, draw(IMAGE)));
    apply(a, [s]);
    markMembershipStep(um, [s]);
    um.stopCapturing();
    // An unmarked top step that a peer then overwrites in full: Yjs skips it and undoes the membership step below.
    ops.moveNodes(a, [c], 50, 40, U);
    um.stopCapturing();
    Y.applyUpdate(server, delta(a, server));
    Y.applyUpdate(b, delta(server, b));
    ops.deleteNodes(b, [f], U);
    ops.moveNodes(b, [c], 60, 30, U);
    Y.applyUpdate(server, delta(b, server));
    Y.applyUpdate(a, delta(server, a));
    const before = world(a);
    expect(membershipUndoProblem(a, um, "undo")).toMatch(/its frame was deleted/);
    // Refused: the document and both stacks stay as they were.
    expect(world(a)).toBe(before);
    expect(um.undoStack.length).toBe(2);
    expect(json(a, l)?.type).toBe("item");
  });

  it("refuses an undo that would bind a library item the resolver no longer has (BLOCK 3)", () => {
    const d = createCanvasDoc();
    const f = frame(d);
    const l = layer(d, f);
    const um = createUndoManager(d, U);
    trackMembership(um);
    const s = step(planLayerToCard(d, l, IMAGE, draw(IMAGE)));
    apply(d, [s]);
    markMembershipStep(um, [s]);
    um.stopCapturing();
    expect(membershipUndoProblem(d, um, "undo", { resolveItem: () => null })).toMatch(/library item is gone/);
    expect(membershipUndoProblem(d, um, "undo", { resolveItem: itemOf })).toBeNull();
  });

  it("refuses a rejoin whose kept media is no longer the item's, instead of drawing other media (WARN 7)", () => {
    const d = createCanvasDoc();
    const f = frame(d);
    const l = layer(d, f);
    eject(d, l);
    const replaced = { ...IMAGE, payload: { ...(IMAGE.payload as object), media: media("u/new.jpg") } } as LayerSourceItem;
    expect(planCardToLayer(d, l, f, replaced)).toMatch(/no longer its library item's/);
    // The item as it was still takes it back, with its own media.
    join(d, l, f);
    expect(json(d, l)?.media).toEqual(media("u/a.jpg"));
  });
});
