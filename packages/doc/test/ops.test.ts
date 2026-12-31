import { explodeProblem } from "../src/ops";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { CANVAS_SPEC, CanvasItemNodeSchema, ITEM_KINDS, WORLD_LIMIT } from "@stash/schema";
import {
  addText, agentCreateSection, agentOrigin, agentPlaceItem, canvasDocName, createCanvasDoc,
  createFrame, createSection, createUndoManager, duplicate, findFreeCentre, FRAME_LABEL_CLEARANCE, placeGenerationPlaceholder, frameChildIds, get,
  getFrame, groupNodes, hasNode, listFrames, listItemNodes, LOCAL, ops, parseDocumentName,
  partsOf, PLACEMENT_GAP, placedSize, placeItemFree, placeItemOnce, removeOwnNodes, reorder,
  root, SERVER, setBounds, setItemParts, setLocked, setParent, showSitePages, slotNodeId,
  subdocName, topLevel, updateProblem, type OpOrigin,
} from "../src/index.ts";
import { art, arts, cloneDoc, placeImg, placeKit, recorder, sync, U, ORIGINS } from "./helpers.ts";

const expectValid = (doc: Y.Doc) => {
  for (const n of ops.listItemNodes(doc)) expect(() => CanvasItemNodeSchema.parse(n)).not.toThrow();
};

describe("doc names & root maps", () => {
  it("creates root maps and round-trips scoped names while rejecting malformed ones", () => {
    const doc = createCanvasDoc();
    expect(doc.share.has("artboards")).toBe(true);
    const r = canvasDocName("west", "same"), sub = subdocName("west", "same", "abcdef12");
    expect(r).toBe("workspace:west:project:same");
    expect(parseDocumentName(r)).toEqual({ name: r, workspaceId: "west", canvasId: "same", subdocGuid: null });
    expect(parseDocumentName(sub)).toEqual({ name: sub, workspaceId: "west", canvasId: "same", subdocGuid: "abcdef12" });
    for (const bad of ["project:same", r + ":extra", r + ":doc:short", "workspace::project:same", r + "\n"]) {
      expect(parseDocumentName(bad)).toBeNull();
    }
  });
});

describe("placeItem", () => {
  it.each(ORIGINS)("writes one node in one transaction with origin %s", (origin) => {
    const doc = createCanvasDoc(), seen = recorder(doc);
    const id = ops.placeItem(doc, { itemId: "savee-abc", itemKind: "image", x: 10, y: 20, cache: { title: "Poster", cover: null, width: 800, height: 1000 } }, origin);
    expect(seen).toEqual([origin]);
    expect(ops.listItemNodes(doc)[0]).toMatchObject({ id, type: "item", itemId: "savee-abc", itemKind: "image", part: null, display: "card", left: 10, top: 20, detachedFrom: null, width: 256, height: 320 });
    expectValid(doc);
  });
  it("uses each kind's default display and stores no payload beyond cache", () => {
    const doc = createCanvasDoc();
    for (const kind of ITEM_KINDS) ops.placeItem(doc, { itemId: `i-${kind}`, itemKind: kind, x: 0, y: 0 }, U);
    const nodes = ops.listItemNodes(doc);
    expect(nodes).toHaveLength(ITEM_KINDS.length);
    for (const n of nodes) { expect(n.display).toBe(CANVAS_SPEC[n.itemKind].defaultDisplay); expect(n).not.toHaveProperty("payload"); }
    expectValid(doc);
  });
  it("rejects bad origins, kinds and parents without writing", () => {
    const doc = createCanvasDoc(), seen = recorder(doc);
    expect(() => ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, "browser" as OpOrigin)).toThrow(/invalid origin/);
    expect(() => ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, "agent:" as OpOrigin)).toThrow(/invalid origin/);
    expect(() => ops.placeItem(doc, { itemId: "x", itemKind: "nope" as never, x: 0, y: 0 }, U)).toThrow(/unknown item kind/);
    expect(() => ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0, parentId: "missing" }, U)).toThrow(/not found/);
    expect(seen).toEqual([]);
    expect(ops.listItemNodes(doc)).toHaveLength(0);
  });
});

describe("moveNodes, resizeNode, setBounds, setView, setDisplay", () => {
  it.each(ORIGINS)("moves and resizes with origin %s", (origin) => {
    const doc = createCanvasDoc();
    const a = placeImg(doc, "a", 40, 50, SERVER);
    const seen = recorder(doc);
    ops.moveNodes(doc, [a], 5, -7, origin);
    expect(seen).toEqual([origin]);
    expect(art(doc, a)).toMatchObject({ left: 45, top: 43 });
    ops.resizeNode(doc, a, 400, 300, origin);
    expect(art(doc, a)).toMatchObject({ left: 45, top: 43, width: 400, height: 300 });
    expect(() => ops.resizeNode(doc, a, 0, 10, origin)).toThrow();
    expect(() => ops.resizeNode(doc, "missing", 10, 10, origin)).toThrow(/not found/);
    expectValid(doc);
  });
  it("moves attached parts with their source and setBounds skips locked nodes", () => {
    const doc = createCanvasDoc(), k = placeKit(doc);
    const parts = ops.explode(doc, k, U);
    const before = parts.map((p) => art(doc, p)!.left);
    ops.moveNodes(doc, [k], 100, 0, U);
    expect(parts.map((p) => art(doc, p)!.left)).toEqual(before.map((l) => l + 100));
    const b0 = art(doc, k)!;
    setLocked(doc, [k], true, U);
    setBounds(doc, k, { left: b0.left + 50, width: b0.width + 50 }, U);
    expect(art(doc, k)).toMatchObject({ left: b0.left, width: b0.width });
  });
  it.each(ORIGINS)("setView writes/clears allowed keys with origin %s", (origin) => {
    const doc = createCanvasDoc();
    const v = ops.placeItem(doc, { itemId: "v", itemKind: "video", x: 0, y: 0 }, SERVER);
    const seen = recorder(doc);
    ops.setView(doc, v, { viewTrimIn: 1.5, viewLoop: true }, origin);
    expect(seen).toEqual([origin]);
    expect(art(doc, v)).toMatchObject({ viewTrimIn: 1.5, viewLoop: true });
    ops.setView(doc, v, { viewLoop: undefined }, origin);
    expect(art(doc, v)).not.toHaveProperty("viewLoop");
    expectValid(doc);
  });
  it("setView validates per-kind keys, rejects invalid patches and merges concurrent edits", () => {
    const doc = createCanvasDoc();
    const img = placeImg(doc, "i"), font = ops.placeItem(doc, { itemId: "f", itemKind: "font-family", x: 0, y: 0 }, U);
    const seen = recorder(doc);
    expect(() => ops.setView(doc, img, { viewTrimIn: 1 }, U)).toThrow(/not allowed for image/);
    expect(() => ops.setView(doc, img, { viewcrop: 1 } as never, U)).toThrow(/not a view key/);
    expect(() => ops.setView(doc, img, { title: "x" } as never, U)).toThrow(/not a view key/);
    expect(() => ops.setView(doc, font, { viewFontSize: Number.NaN }, U)).toThrow(/finite/);
    expect(() => ops.setView(doc, font, { viewSampleText: () => 1 }, U)).toThrow(/JSON/);
    expect(() => ops.setView(doc, img, {}, U)).toThrow(/empty/);
    expect(() => ops.setView(doc, img, { viewCrop: { x: 0 } }, "nobody" as OpOrigin)).toThrow(/invalid origin/);
    expect(seen).toEqual([]);
    ops.setView(doc, font, { viewSampleText: "Hamburgefonstiv", viewAxes: { wght: 600 } }, "agent:claude");
    expect(art(doc, font)).toMatchObject({ viewSampleText: "Hamburgefonstiv", viewAxes: { wght: 600 } });
    for (const kind of ITEM_KINDS) {
      const id = ops.placeItem(doc, { itemId: kind, itemKind: kind, x: 0, y: 0 }, U);
      for (const key of CANVAS_SPEC[kind].viewKeys) expect(() => ops.setView(doc, id, { [key]: 1 }, U)).not.toThrow();
      expect(() => ops.setView(doc, id, { viewNotAKey: 1 }, U)).toThrow();
    }
    const a = createCanvasDoc(), b = createCanvasDoc();
    const v = ops.placeItem(a, { itemId: "v", itemKind: "video", x: 0, y: 0 }, U);
    sync(a, b);
    ops.setView(a, v, { viewTrimIn: 2 }, U);
    ops.setView(b, v, { viewTrimOut: 9 }, "agent:bot");
    sync(a, b);
    expect(art(a, v)).toMatchObject({ viewTrimIn: 2, viewTrimOut: 9 });
    expect(art(b, v)).toMatchObject({ viewTrimIn: 2, viewTrimOut: 9 });
  });
  it.each(ORIGINS)("setDisplay switches card/sheet with origin %s and refuses locked cards", (origin) => {
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, cache: { title: "a", cover: null, width: 800, height: 1000 } }, SERVER);
    const seen = recorder(doc);
    ops.setDisplay(doc, id, "sheet", origin);
    expect(seen).toEqual([origin]);
    expect(art(doc, id)).toMatchObject({ display: "sheet", width: 480, height: 600 });
    ops.setDisplay(doc, id, "card", origin);
    expect(art(doc, id)).toMatchObject({ display: "card", width: 256, height: 320 });
    expect(() => ops.setDisplay(doc, id, "huge" as never, origin)).toThrow();
    setLocked(doc, [id], true, U);
    expect(() => ops.setDisplay(doc, id, "sheet", U)).toThrow(`${id} is locked`);
    expect(art(doc, id)).toMatchObject({ display: "card", width: 256, height: 320 });
    setLocked(doc, [id], false, U);
    ops.setDisplay(doc, id, "sheet", U);
    setLocked(doc, [id], true, U);
    expect(() => ops.setDisplay(doc, id, "card", U)).toThrow(`${id} is locked`);
    expectValid(doc);
  });
});

describe("explode, detach, delete, undo & duplicate", () => {
  it.each(ORIGINS)("explodes design-kit with origin %s, stays idempotent, and cascades delete", (origin) => {
    const doc = createCanvasDoc(), k = placeKit(doc), seen = recorder(doc);
    const parts = ops.explode(doc, k, origin);
    expect(seen).toEqual([origin]);
    expect(parts).toHaveLength(5);
    const nodes = partsOf(doc, k);
    expect(nodes.map((n) => n.part)).toEqual(["palette", "prompt", "typefaces[0]", "assets[0]", "assets[1]"]);
    for (const n of nodes) {
      expect(n).toMatchObject({ itemId: "refero-style-linear", itemKind: "design-kit", parentId: k, detachedFrom: null, display: "card" });
      expect(n.left - n.width / 2).toBeGreaterThan(160);
    }
    expect(ops.explode(doc, k, origin)).toEqual(parts);
    expect(ops.listItemNodes(doc)).toHaveLength(6);
    expectValid(doc);
    ops.deleteNodes(doc, [k], U);
    expect(ops.listItemNodes(doc)).toHaveLength(0);
  });
  it("explodes brand-guideline/site-template, refuses non-explodable or partless nodes", () => {
    const doc = createCanvasDoc();
    const bg = ops.placeItem(doc, { itemId: "bg", itemKind: "brand-guideline", x: 0, y: 0, parts: ["palette", "pages[0]"] }, U);
    const st = ops.placeItem(doc, { itemId: "st", itemKind: "site-template", x: 0, y: 0, parts: ["prompt"] }, U);
    expect(ops.explode(doc, bg, U)).toHaveLength(2);
    expect(ops.explode(doc, st, U)).toHaveLength(1);
    const img = ops.placeItem(doc, { itemId: "img", itemKind: "image", x: 0, y: 0, parts: ["palette"] }, U);
    expect(() => ops.explode(doc, img, U)).toThrow(/image cards do not split into parts/);
    expect(explodeProblem({ type: "item", itemKind: "made-up-kind" } as never)).toMatch(/^cards of this kind do not split into parts/);
    const bare = ops.placeItem(doc, { itemId: "bare", itemKind: "design-kit", x: 0, y: 0 }, U);
    expect(() => ops.explode(doc, bare, U)).toThrow(/no parts/);
    setItemParts(doc, bare, ["palette", "bad part!"], SERVER);
    expect(ops.explode(doc, bare, U)).toHaveLength(1);
  });
  it.each(ORIGINS)("detaches with origin %s, decouples from source, and refuses invalid detaches", (origin) => {
    const doc = createCanvasDoc(), k = placeKit(doc), ids = ops.explode(doc, k, U);
    const seen = recorder(doc);
    const copy = ops.detach(doc, ids[0]!, origin);
    expect(seen).toEqual([origin]);
    expect(copy).not.toBe(ids[0]);
    expect(art(doc, ids[0]!)).toBeUndefined();
    expect(art(doc, copy)).toMatchObject({ detachedFrom: k, parentId: null, part: "palette", itemId: "refero-style-linear" });
    expectValid(doc);
    const left = art(doc, copy)!.left;
    ops.moveNodes(doc, [k], 50, 0, U);
    expect(art(doc, copy)!.left).toBe(left);
    expect(() => ops.detach(doc, ids[2]!, U)).toThrow(/not detachable/);
    expect(() => ops.detach(doc, k, U)).toThrow(/not a part/);
    expect(() => ops.detach(doc, copy, U)).toThrow(/already detached/);
    ops.deleteNodes(doc, [k], U);
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([copy]);
  });
  it.each(ORIGINS)("deleteNodes with origin %s, listItemNodes order, undo origin isolation", (origin) => {
    const doc = createCanvasDoc();
    const a = placeImg(doc, "a", 0, 0, SERVER), b = ops.placeItem(doc, { itemId: "b", itemKind: "link", x: 0, y: 0 }, SERVER);
    const seen = recorder(doc);
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([a, b]);
    expect(seen).toEqual([]);
    ops.deleteNodes(doc, [a], origin);
    expect(seen).toEqual([origin]);
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([b]);
    const um = createUndoManager(doc, U);
    const mine = placeImg(doc, "mine", 0, 0, U);
    um.stopCapturing();
    const theirs = placeImg(doc, "theirs", 0, 0, "agent:claude");
    um.undo();
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([b, theirs]);
    expect(mine).not.toBe(theirs);
  });
  it("duplicate keeps item ref, refuses legacy subdocGuid atomically, and stays inside WORLD_LIMIT with frame layers", () => {
    const doc = createCanvasDoc(), first = placeImg(doc, "a"), legacy = placeImg(doc, "legacy");
    const [copy] = duplicate(doc, [first], U);
    expect(art(doc, copy!)).toMatchObject({ itemId: "a", left: 50, top: 50 });
    expectValid(doc);
    const guid = "12345678-1234-1234-1234-123456789abc";
    doc.transact(() => arts(doc).get(legacy)!.set("subdocGuid", guid), SERVER);
    const before = cloneDoc(doc);
    expect(() => duplicate(doc, [first, legacy], U)).toThrow(/legacy body/);
    expect(updateProblem(before, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(before)), { subdocExists: (g) => g === guid })).toBeNull();
    expect(Y.encodeStateVector(doc)).toEqual(Y.encodeStateVector(before));
    // World-edge frame and grouped-frame duplicate keep layer offsets and pass the sync gate.
    for (const [x, grouped] of [[WORLD_LIMIT - 500, false], [WORLD_LIMIT - 500, true], [WORLD_LIMIT - 1500, false]] as const) {
      const base = createCanvasDoc();
      const f = createFrame(base, { makeType: "ad", presetId: "custom", x, y: 0, width: 1080, height: 1080, name: "Edge" }, U);
      const t1 = addText(base, { frameId: f, text: "One", x: 400, y: 100, width: 10, height: 10 }, U);
      const t2 = addText(base, { frameId: f, text: "Two", x: 980, y: 100, width: 10, height: 10 }, U);
      const target = grouped ? groupNodes(base, [f], "G", U) : f;
      const p = cloneDoc(base, 7);
      const [dup] = duplicate(p, [target], U);
      const fc = grouped ? [...arts(p).entries()].find(([, m]) => m.get("type") === "frame" && m.get("parentId") === dup)![0] : dup!;
      const [c1, c2] = frameChildIds(p, fc);
      expect([art(p, c1!)!.left - getFrame(p, fc)!.left, art(p, c2!)!.left - getFrame(p, fc)!.left])
        .toEqual([art(p, t1)!.left - getFrame(p, f)!.left, art(p, t2)!.left - getFrame(p, f)!.left]);
      expect(Math.max(getFrame(p, fc)!.left, art(p, c1!)!.left, art(p, c2!)!.left)).toBeLessThanOrEqual(WORLD_LIMIT);
      expect(updateProblem(base, Y.encodeStateAsUpdate(p, Y.encodeStateVector(base)))).toBeNull();
    }
  });
  it("showSitePages puts views at root when owner's group was deleted by a peer", () => {
    const doc = createCanvasDoc();
    const owner = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: `m_${"d".repeat(32)}` }, U);
    const g = groupNodes(doc, [owner], "Syn group", U);
    doc.getMap("sections").delete(g);
    expect(getFrame(doc, owner)!.parentId).toBe(g);
    const ids = showSitePages(doc, owner, [{ path: "index", title: "Home" }, { path: "about", title: "About" }], U);
    expect(ids).toHaveLength(1);
    expect(getFrame(doc, ids[0]!)!.parentId).toBeNull();
  });
});

describe("placement & placeItemOnce", () => {
  type Rect = { id: string; left: number; top: number; right: number; bottom: number };
  const rects = (doc: Y.Doc): Rect[] => ops.listItemNodes(doc).map((n) => ({
    id: n.id, left: n.left - (n.width * n.scaleX) / 2, top: n.top - (n.height * n.scaleY) / 2,
    right: n.left + (n.width * n.scaleX) / 2, bottom: n.top + (n.height * n.scaleY) / 2,
  }));
  const expectNoOverlap = (doc: Y.Doc, placed: string[], grow = 0) => {
    const rs = rects(doc);
    for (const a of rs.filter((r) => placed.includes(r.id))) {
      for (const b of rs) if (a.id !== b.id) {
        expect(a.left - grow < b.right + grow && a.right + grow > b.left - grow && a.top - grow < b.bottom + grow && a.bottom + grow > b.top - grow).toBe(false);
      }
    }
  };
  const at = (doc: Y.Doc, x: number, y: number, width = 256, height = 320) =>
    ops.placeItem(doc, { itemId: `i-${x}-${y}`, itemKind: "image", x, y, width, height, cache: { title: "fixed" } }, U);
  it("answers fast without overlap on 1500 nodes", () => {
    const doc = createCanvasDoc();
    for (let i = 0; i < 1500; i++) at(doc, (i % 40) * 300, Math.floor(i / 40) * 360);
    const t0 = Date.now(), c = findFreeCentre(doc, { near: { x: 0, y: 0 }, width: 256, height: 320 });
    expect(Date.now() - t0).toBeLessThan(3000);
    expectNoOverlap(doc, [ops.placeItem(doc, { itemId: "n", itemKind: "image", x: c.x, y: c.y, width: 256, height: 320, cache: { title: "n" } }, U)]);
  }, 30_000);
  it("keeps free spots, avoids edge/section overlap, packs 40 mixed cards with gap, and sizes properly", () => {
    const doc = createCanvasDoc();
    at(doc, 2000, 2000);
    expect(findFreeCentre(doc, { near: { x: 0, y: 0 }, width: 100, height: 100 })).toEqual({ x: 0, y: 0 });
    at(doc, 200, 0, 256, 320);
    const id = placeItemFree(doc, { itemId: "new", itemKind: "image", x: 0, y: 0, width: 256, height: 320, cache: { title: "new" } }, U);
    expectNoOverlap(doc, [id]);
    expect(art(doc, id)!.left !== 0 || art(doc, id)!.top !== 0).toBe(true);
    const d2 = createCanvasDoc();
    at(d2, 0, 0, 300, 200); at(d2, 150, 120, 256, 320); at(d2, -260, 60, 180, 400); at(d2, 40, -300, 400, 250);
    const sizes = [[256, 320], [320, 180], [120, 120], [400, 300], [200, 500]] as const;
    const placed = Array.from({ length: 40 }, (_, i) => placeItemFree(d2, { itemId: `p${i}`, itemKind: "image", x: (i % 3) * 30, y: (i % 2) * 40, width: sizes[i % 5]![0], height: sizes[i % 5]![1], cache: { title: `p${i}` } }, U));
    expect(ops.listItemNodes(d2)).toHaveLength(44);
    expectNoOverlap(d2, placed, PLACEMENT_GAP / 2 - 0.001);
    const d3 = createCanvasDoc();
    createSection(d3, { left: 0, top: 0, width: 600, height: 400 }, U);
    expect(findFreeCentre(d3, { near: { x: 0, y: 150 }, width: 100, height: 100 })).toEqual({ x: 0, y: 200 + PLACEMENT_GAP + 50 });
    expect(placedSize({ cache: { width: 1600, height: 1000 } })).toEqual({ width: 320, height: 200 });
    expect(placedSize({ width: 5, height: 900 })).toEqual({ width: 16, height: 900 });
  });
  it("placeItemOnce writes once, converges across peers, finds a free spot, and refuses bad ids", () => {
    const inp = { itemId: "syn-1", itemKind: "image" as const, x: 0, y: 0 }, id = slotNodeId("syn-op", "syn-1");
    const a = createCanvasDoc(), b = createCanvasDoc();
    expect(placeItemOnce(a, id, inp, U)).toEqual({ id, written: true });
    expect(placeItemOnce(a, id, { ...inp, x: 900 }, U)).toEqual({ id, written: false });
    expect(hasNode(a, id)).toBe(true);
    placeItemOnce(b, id, { ...inp, x: 500 }, U);
    sync(a, b);
    expect(listItemNodes(a)).toHaveLength(1);
    expect(listItemNodes(b)).toEqual(listItemNodes(a));
    placeItemOnce(a, "syn-node-2", inp, U);
    const [n1, n2] = listItemNodes(a);
    expect(n1!.left === n2!.left && n1!.top === n2!.top).toBe(false);
    expect(() => placeItemOnce(a, "bad id!", inp, U)).toThrow(/bad node id/);
  });
});

describe("reorder & locked parts (N2a)", () => {
  const cards = (d: Y.Doc) => ops.listItemNodes(d).map((n) => n.id);
  const frames = (d: Y.Doc) => listFrames(d).map((f) => f.id);
  const key = (d: Y.Doc, id: string) => art(d, id)!.orderIndex as string;
  const f = (d: Y.Doc, x = 0) => createFrame(d, { makeType: "ad", presetId: "ad-square", x, y: 0 }, U);
  it("reorders cards and frames within their own bands, preserves layer order, and skips end-of-stack no-ops", () => {
    const doc = createCanvasDoc();
    const a = placeImg(doc, "a", 0), fr = f(doc, 2000), t1 = addText(doc, { frameId: fr, text: "1", width: 100, height: 40 }, U), t2 = addText(doc, { frameId: fr, text: "2", width: 100, height: 40 }, U), b = placeImg(doc, "b", 400), c = placeImg(doc, "c", 800);
    reorder(doc, a, "forward", U); expect(cards(doc)).toEqual([b, a, c]);
    reorder(doc, a, "backward", U); expect(cards(doc)).toEqual([a, b, c]);
    reorder(doc, a, "front", U); expect(cards(doc)).toEqual([b, c, a]);
    reorder(doc, a, "back", U); expect(cards(doc)).toEqual([a, b, c]);
    reorder(doc, c, "backward", U); expect(cards(doc)).toEqual([a, c, b]);
    const kb = key(doc, b), seen = recorder(doc);
    reorder(doc, b, "front", U); reorder(doc, b, "forward", U); reorder(doc, a, "back", U); reorder(doc, a, "backward", U);
    expect(seen).toEqual([]);
    expect(key(doc, b)).toBe(kb);
    const f2 = f(doc, 4000), f3 = f(doc, 6000);
    reorder(doc, fr, "forward", U); expect(frames(doc)).toEqual([f2, fr, f3]);
    reorder(doc, f3, "back", U); expect(frames(doc)).toEqual([f3, f2, fr]);
    reorder(doc, f3, "front", U); expect(frames(doc)).toEqual([f2, fr, f3]);
    reorder(doc, fr, "front", U);
    expect(frameChildIds(doc, fr)).toEqual([t1, t2]);
    expect(() => reorder(doc, t1, "front", U)).toThrow(/frame layer/);
    setLocked(doc, [a, f2], true, U);
    expect(() => reorder(doc, a, "front", U)).toThrow(/locked/);
    expect(() => reorder(doc, f2, "front", U)).toThrow(/locked/);
    reorder(doc, b, "back", U);
    expect(cards(doc)[0]).toBe(b);
  });
  it("repairs tied or missing orderIndex keys, keeps open ends to one write, and supports undo", () => {
    const doc = createCanvasDoc();
    const a = placeImg(doc, "a", 0), fr = f(doc, 2000), t1 = addText(doc, { frameId: fr, text: "1", width: 100, height: 40 }, U), t2 = addText(doc, { frameId: fr, text: "2", width: 100, height: 40 }, U), b = placeImg(doc, "b", 400), c = placeImg(doc, "c", 800);
    doc.transact(() => arts(doc).get(fr)!.set("orderIndex", key(doc, c)), U);
    reorder(doc, a, "forward", U);
    expect(cards(doc)).toEqual([b, a, c]);
    doc.transact(() => arts(doc).get(c)!.set("orderIndex", key(doc, a)), U);
    reorder(doc, b, "forward", U);
    expect(cards(doc)[1]).toBe(b);
    expect(new Set(topLevel(doc).map((n) => n.orderIndex)).size).toBe(topLevel(doc).length);
    expect(key(doc, t1) < key(doc, t2)).toBe(true);
    // Missing orderIndex on a neighbour forces whole-stack rewrite; open end does not rewrite neighbours.
    const dMiss = createCanvasDoc();
    const [m1, m2, m3] = [placeImg(dMiss, "m1", 0), placeImg(dMiss, "m2", 400), placeImg(dMiss, "m3", 800)];
    const mid = [m1, m2, m3].sort()[1]!;
    doc.transact(() => arts(dMiss).get(mid)!.delete("orderIndex"), U);
    const ordered = cards(dMiss);
    reorder(dMiss, ordered[0]!, "forward", U);
    expect(cards(dMiss).every((id) => typeof key(dMiss, id) === "string" && key(dMiss, id).length > 0)).toBe(true);
    const d2 = createCanvasDoc(), [x, y] = [placeImg(d2, "x", 0), placeImg(d2, "y", 400)], ky = key(d2, y);
    const um = createUndoManager(d2, U);
    reorder(d2, x, "front", U);
    expect(cards(d2)).toEqual([y, x]);
    expect(key(d2, y)).toBe(ky);
    um.undo(); expect(cards(d2)).toEqual([x, y]);
    um.stopCapturing();
    setLocked(d2, [x], true, U); expect(art(d2, x)!.locked).toBe(true);
    um.undo(); expect(art(d2, x)!.locked).toBe(false);
  });
  it("refuses deleting a kit with a locked part (doc & agent), while dissolving a section holding a locked part keeps the part", () => {
    const d = createCanvasDoc(), agent = agentOrigin("chat");
    const k = agentPlaceItem(d, { itemId: "kit", itemKind: "design-kit", parts: ["palette"] }, agent);
    const [p] = ops.explode(d, k, agent);
    setLocked(d, [p!], true, U);
    ops.deleteNodes(d, [k], U);
    expect(cards(d).sort()).toEqual([k, p].sort());
    expect(removeOwnNodes(d, [k], agent)).toEqual({ removed: [], refused: [k], cascaded: [] });
    const sec = agentCreateSection(d, { name: "Keep" }, agent);
    setParent(d, [p!], sec, agent);
    expect(removeOwnNodes(d, [sec], agent)).toMatchObject({ removed: [sec], refused: [] });
    expect(d.getMap("sections").has(sec)).toBe(false);
    expect(art(d, p!)).toMatchObject({ parentId: null, locked: true });
    const sec2 = createSection(d, { left: 0, top: 0 }, U);
    setParent(d, [p!], sec2, U);
    ops.deleteNodes(d, [sec2], U);
    expect(d.getMap("sections").has(sec2)).toBe(false);
    expect(art(d, p!)).toMatchObject({ parentId: null, locked: true });
    const k2 = agentPlaceItem(d, { itemId: "kit2", itemKind: "design-kit", parts: ["palette"] }, agent);
    const [p2] = ops.explode(d, k2, agent);
    setLocked(d, [p2!], true, U);
    expect(removeOwnNodes(d, [k2], agent)).toEqual({ removed: [], refused: [k2], cascaded: [] });
    setLocked(d, [p2!], false, U);
    expect(removeOwnNodes(d, [k2], agent)).toEqual({ removed: [k2], refused: [], cascaded: [p2] });
    expect(cards(d).sort()).toEqual([k, p].sort());
  });
});

describe("findFreeCentre around frame titles", () => {
  const scene = () => {
    const doc = createCanvasDoc();
    createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    return doc;
  };
  const card = { width: 300, height: 200 };

  it("keeps a card clear of the title above a frame, only when asked", () => {
    const near = { x: 0, y: -540 - 100 - PLACEMENT_GAP };
    expect(findFreeCentre(scene(), { near, ...card })).toEqual(near);
    const moved = findFreeCentre(scene(), { near, ...card, labels: "card" });
    expect(moved).not.toEqual(near);
    const overlapsX = Math.abs(moved.x) < 540 + 150;
    expect(!overlapsX || moved.y + 100 <= -540 - FRAME_LABEL_CLEARANCE || moved.y - 100 >= 540).toBe(true);
  });

  it("moves an agent's placeholder off a title and leaves the user's where asked", () => {
    const x = 0, y = -720, input = { itemId: "u_x", jobId: "g_x", name: "n", width: 320, height: 320, x, y };
    const user = scene(), agent = scene();
    const u = placeGenerationPlaceholder(user, input, SERVER), a = placeGenerationPlaceholder(agent, input, agentOrigin("chat"));
    expect(art(user, u)).toMatchObject({ left: x, top: y });
    expect(art(agent, a)!.top).not.toBe(y);
  });

  it("ignores the part of a layer that hangs outside its frame, where it is clipped", () => {
    const doc = createCanvasDoc(), frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    addText(doc, { frameId: frame, x: 2000, y: 0, width: 400, height: 200, text: "layer" }, U);
    // Where the layer's box is: 2000 from the frame's left edge, well outside it.
    const near = { x: -540 + 2000 + 200, y: -540 + 100 };
    expect(findFreeCentre(doc, { near, width: 300, height: 200, labels: "frame" })).toEqual(near);
    expect(findFreeCentre(doc, { near, width: 300, height: 200 })).not.toEqual(near);
  });

  it("gives a new frame room for its own title below what is there", () => {
    const near = { x: 0, y: 540 + 540 + PLACEMENT_GAP };
    expect(findFreeCentre(scene(), { near, width: 1080, height: 1080, labels: "card" })).toEqual(near);
    const moved = findFreeCentre(scene(), { near, width: 1080, height: 1080, labels: "frame" });
    expect(Math.abs(moved.x) >= 1080 || Math.abs(moved.y) >= 1080 + FRAME_LABEL_CLEARANCE).toBe(true);
  });
});
