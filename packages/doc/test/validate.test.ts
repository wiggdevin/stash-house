import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { FRAME_CHILDREN_MAX, type NodePlan } from "@stash/schema";
import {
  addCard, addCardRow, addText, applySlotPlan, createCanvasDoc, createFrame, createSection,
  createUndoManager, duplicate, findFreeCentre, frameChildIds, frameChildren, groupNodes,
  listFrames, listItemNodes, moveBy, obstacles, ops, pinLivePanel, placeGenerationPlaceholder,
  placeItem, planCardToLayer, remove, renameGroup, reorder, resizeFrame, setDisplay, setLocked,
  setParent, showSitePages, topLevel, updateProblem, type LayerSourceItem,
} from "../src/index.ts";
import { fitBox, groupExtent, parentIndex } from "../src/group-bounds.ts";
import { applySteps, arts, boardFrame, cloneDoc, delta, fillTexts, gateOf, race, secs, U, valid } from "./helpers.ts";

const IMAGE: LayerSourceItem = { id: "syn-img", kind: "image", title: "Synthetic", cover: null, payload: { media: { root: "store", path: "syn/a.jpg" }, width: 1600, height: 1200 } } as never;
const card = (d: Y.Doc, x = 0) => placeItem(d, { itemId: "syn-img", itemKind: "image", x, y: 0, width: 200, height: 100, cache: { title: "Syn", width: 200, height: 100 } }, U);
const node = (d: Y.Doc, id: string) => arts(d).get(id)?.toJSON() as Record<string, any> | undefined;
const toLayer = (d: Y.Doc, id: string, f: string) => applySteps(d, [planCardToLayer(d, id, f, IMAGE)]);
const plan = (n: number): NodePlan[] =>
  Array.from({ length: n }, (_, i) => ({ type: "shape", slot: `ad.s${i}`, x: 0, y: 0, width: 10, height: 10, shape: "rect", style: {} }) as never);

describe("slot-plan, auto-fit group refits & parent/placeholder rules", () => {
  it("applySlotPlan refuses locked or over-cap frames atomically", () => {
    const doc = createCanvasDoc(), f = boardFrame(doc);
    applySlotPlan(doc, f, "ad.", "#ffffff", plan(2), U);
    const before = frameChildren(doc, f).map((n) => n.id);
    setLocked(doc, [f], true, U);
    expect(() => applySlotPlan(doc, f, "ad.", "#000000", plan(3), U)).toThrow(/locked/);
    expect(frameChildren(doc, f).map((n) => n.id)).toEqual(before);
    setLocked(doc, [f], false, U);
    fillTexts(doc, f, FRAME_CHILDREN_MAX - 2);
    const fullIds = frameChildIds(doc, f);
    expect(() => applySlotPlan(doc, f, "ad.", "#000000", plan(3), U)).toThrow(/most is/);
    expect(frameChildIds(doc, f)).toEqual(fullIds);
    expect(applySlotPlan(doc, f, "ad.", "#000000", plan(2), U).added).toBe(2);
  });
  it("resizeFrame, setDisplay & showSitePages refit auto-fit groups; placeItem validates parents", () => {
    const fitted = (d: Y.Doc, g: string) => {
      const s = secs(d).get(g)!.toJSON();
      expect({ left: s.left, top: s.top, width: s.width, height: s.height }).toEqual(fitBox(groupExtent(d, g, parentIndex(d))!));
    };
    const d1 = createCanvasDoc(), f1 = createFrame(d1, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U), g1 = groupNodes(d1, [f1, card(d1, 3000)], "G", U);
    resizeFrame(d1, f1, { presetId: "ad-story" }, U); fitted(d1, g1);
    const d2 = createCanvasDoc(), c2 = card(d2), g2 = groupNodes(d2, [c2, card(d2, 3000)], "G", U);
    setDisplay(d2, c2, "sheet", U); fitted(d2, g2);
    const d3 = createCanvasDoc(), ow = createFrame(d3, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: `m_${"a".repeat(32)}` }, U), g3 = groupNodes(d3, [ow], "G", U);
    expect(showSitePages(d3, ow, [{ path: "index", title: "Home" }, { path: "about", title: "About" }], U)).toHaveLength(1);
    fitted(d3, g3);
    const d4 = createCanvasDoc();
    const note = addCard(d4, { cardKind: "note", x: 0, y: 0 }, U);
    const panel = pinLivePanel(d4, { libraryId: "syn-lib", version: 1, source: "export default 1", targetIds: [], x: 900, y: 0 }, U);
    const text = addText(d4, { frameId: boardFrame(d4, 3000), text: "Syn", width: 10, height: 10 }, U);
    for (const parentId of [note, panel, text]) expect(() => placeItem(d4, { itemId: "syn-img", itemKind: "image", x: 0, y: 0, parentId }, U)).toThrow(/parent must be a section or an item/);
    const host = card(d4, 6000), g4 = groupNodes(d4, [card(d4, 9000)], "G", U);
    for (const parentId of [host, g4]) expect(gateOf(d4, (d) => void placeItem(d, { itemId: "syn-img", itemKind: "image", x: 0, y: 0, parentId }, U))).toBeNull();
  });
  it("remove/setParent race with frame move cleanly, duplicate skips placeholders and preserves group member stack order", () => {
    const b1 = createCanvasDoc(), c1 = card(b1), f1 = boardFrame(b1, 3000), g1 = groupNodes(b1, [c1, card(b1, 600)], "G", U);
    race(b1, (d) => remove(d, [g1], U), (d) => toLayer(d, c1, f1), (m, gate) => {
      expect(gate).toBeNull(); expect(valid(m)).toBeNull();
      expect([`layer:${f1}`, "item:null"]).toContain(`${node(m, c1)!.type}:${node(m, c1)!.parentId}`);
    });
    const b2 = createCanvasDoc(), c2 = card(b2), f2 = boardFrame(b2, 3000), g2 = groupNodes(b2, [card(b2, 600)], "G", U);
    race(b2, (d) => setParent(d, [c2], g2, U), (d) => toLayer(d, c2, f2), (m, gate) => {
      expect(gate).toBeNull(); expect(valid(m)).toBeNull();
      expect([`layer:${f2}`, `item:${g2}`]).toContain(`${node(m, c2)!.type}:${node(m, c2)!.parentId}`);
    });
    const browser = { resolveItem: (id: string) => (id === "syn-img" ? IMAGE : null), allowMissingGeneratedItem: () => false };
    const b3 = createCanvasDoc();
    const ph = placeGenerationPlaceholder(b3, { itemId: "u_" + "b".repeat(32), jobId: "g_" + "1".repeat(32), name: "gen", width: 100, height: 100 }, "agent:chat");
    const kid = placeItem(b3, { itemId: "syn-img", itemKind: "image", x: 0, y: 0, parentId: ph }, U);
    const c3 = card(b3, 3000), g3 = groupNodes(b3, [ph, c3], "G", U);
    expect(gateOf(b3, (d) => expect(duplicate(d, [ph, c3], U)).toHaveLength(1), browser)).toBeNull();
    expect(gateOf(b3, (d) => void duplicate(d, [ph, kid, c3], U), browser)).toBeNull();
    expect(gateOf(b3, (d) => void duplicate(d, [g3], U), browser)).toBeNull();
    const d4 = createCanvasDoc(), [a, b, c] = [card(d4), card(d4, 50), card(d4, 100)];
    const g4 = groupNodes(d4, [a, b, c], "G", U), [copy] = duplicate(d4, [g4], U);
    const kids = [...arts(d4).values()].map((m) => m.toJSON()).filter((n) => n.parentId === copy);
    const keys = [a, b, c].map((id) => kids.find((k) => k.left === node(d4, id)!.left + 50)!.orderIndex as string);
    expect(keys[0]! < keys[1]! && keys[1]! < keys[2]!).toBe(true);
  });
});

describe("sync gate hardening: order keys, __proto__, nested Y types, retyped frames & future kinds", () => {
  it("validates item/section orderIndex updates while tolerating legacy stored bad keys", () => {
    const base = createCanvasDoc(), c = card(base), other = card(base, 600), g = groupNodes(base, [card(base, 1200)], "G", U);
    expect(gateOf(base, (d) => arts(d).get(c)!.set("orderIndex", "~"))).toMatch(/orderIndex is not a valid ordering key/);
    expect(gateOf(base, (d) => secs(d).get(g)!.set("orderIndex", "~"))).toMatch(/orderIndex is not a valid ordering key/);
    expect(valid(base)).toBeNull();
    const undoGate = (doc: Y.Doc, ids: string[]) => {
      const d = cloneDoc(doc, 30), um = createUndoManager(d, U);
      remove(d, ids, U);
      const srv = cloneDoc(doc, 1);
      expect(updateProblem(srv, delta(d, doc))).toBeNull();
      Y.applyUpdate(srv, delta(d, doc));
      const sv = Y.encodeStateVector(d);
      um.undo();
      return updateProblem(srv, Y.encodeStateAsUpdate(d, sv));
    };
    expect(undoGate(base, [c])).toBeNull();
    expect(undoGate(base, [g])).toBeNull();
    arts(base).get(c)!.set("orderIndex", "~");
    secs(base).get(g)!.set("orderIndex", "~");
    expect(gateOf(base, (d) => moveBy(d, [c], 10, 10, U))).toBeNull();
    expect(gateOf(base, (d) => moveBy(d, [other], 10, 10, U))).toBeNull();
    expect(gateOf(base, (d) => remove(d, [c], U))).toBeNull();
    expect(gateOf(base, (d) => reorder(d, other, "front", U))).toBeNull();
    expect(gateOf(base, (d) => moveBy(d, [g], 10, 10, U))).toBeNull();
    expect(gateOf(base, (d) => renameGroup(d, g, "Renamed", U))).toBeNull();
    expect(undoGate(base, [c])).toMatch(/orderIndex is not a valid ordering key/);
  });
  it("refuses __proto__, nested shared types in non-row keys, and frames retyped in place", () => {
    const base = createCanvasDoc();
    const panel = pinLivePanel(base, { libraryId: "syn-lib", version: 1, source: "export default 1", targetIds: [], x: 0, y: 0 }, U);
    const ch = addCard(base, { cardKind: "checklist", x: 900, y: 0 }, U), row = addCardRow(base, ch, { text: "r" }, U);
    expect(gateOf(base, (d) => arts(d).get(panel)!.set("__proto__", "x"))).toMatch(/__proto__/);
    expect(gateOf(base, (d) => (arts(d).get(ch)!.get(`row_${row}`) as Y.Map<unknown>).set("__proto__", "x"))).toMatch(/__proto__/);
    expect(gateOf(base, (d) => arts(d).get(panel)!.set("left", 40))).toBeNull();
    expect(gateOf(base, (d) => (arts(d).get(ch)!.get(`row_${row}`) as Y.Map<unknown>).set("done", true))).toBeNull();
    expect(gateOf(base, (d) => void addCardRow(d, ch, { text: "r2" }, U))).toBeNull();
    const f = boardFrame(base, 3000);
    addText(base, { frameId: f, text: "Syn", width: 10, height: 10 }, U);
    expect(gateOf(base, (d) => {
      const m = arts(d).get(f)!;
      d.transact(() => {
        for (const k of [...m.keys()]) if (!["id", "type", "name", "orderIndex", "parentId", "left", "top", "width", "height", "scaleX", "scaleY", "angle", "visible", "locked"].includes(k)) m.delete(k);
        m.set("type", "canvas-card"); m.set("cardKind", "note"); m.set("title", ""); m.set("body", "");
      });
    })).toMatch(/parentId must be a frame/);
    const fFull = boardFrame(base, 6000);
    fillTexts(base, fFull, FRAME_CHILDREN_MAX);
    expect(gateOf(base, (d) => {
      const proto = arts(d).get(frameChildIds(d, fFull)[0]!)!.toJSON() as Record<string, unknown>, m = new Y.Map<unknown>();
      d.transact(() => {
        arts(d).set("syn-extra", m);
        for (const [k, v] of Object.entries({ ...proto, id: "syn-extra", orderIndex: "a0zz" })) m.set(k, k === "type" ? new Y.Text(String(v)) : v);
      });
    })).not.toBeNull();
  });
  it("tolerates unknown future node kinds on reads/ops and refuses only updates touching them", () => {
    const doc = createCanvasDoc(), m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({ id: "fx1", type: "future-kind", name: "Future", orderIndex: "a0", parentId: null, left: 0, top: 0, width: 200, height: 120, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, extra: { nested: [1, 2] } })) m.set(k, v);
    doc.getMap("artboards").set("fx1", m);
    expect(gateOf(doc, (p) => void ops.placeItem(p, { itemId: "i1", itemKind: "image", x: 400, y: 0, cache: { title: "Img", width: 100, height: 100 } }, U))).toBeNull();
    expect(gateOf(doc, (p) => arts(p).get("fx1")!.set("left", 50))).toMatch(/unknown node type/);
    const item = ops.placeItem(doc, { itemId: "i1", itemKind: "image", x: 400, y: 0, cache: { title: "Img", width: 100, height: 100 } }, U);
    expect(listItemNodes(doc).map((n) => n.id)).toEqual([item]);
    expect(listFrames(doc)).toEqual([]);
    expect(obstacles(doc).map((b) => b.id)).toContain("fx1");
    expect(() => findFreeCentre(doc, { near: { x: 0, y: 0 }, width: 100, height: 100 })).not.toThrow();
    expect(topLevel(doc)).toHaveLength(2);
    expect(() => reorder(doc, item, "back", U)).not.toThrow();
    expect(() => reorder(doc, "fx1", "front", U)).toThrow();
    const sec = createSection(doc, { left: 0, top: 0, width: 2000, height: 2000, name: "S" }, U);
    expect(() => moveBy(doc, [sec], 10, 10, U)).not.toThrow();
    expect(() => duplicate(doc, ["fx1"], U)).not.toThrow();
    remove(doc, ["fx1"], U);
    expect(doc.getMap("artboards").has("fx1")).toBe(false);
  });
});
