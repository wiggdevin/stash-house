import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addText, createCanvasDoc, createFrame, groupNodes, moveBy, nodeRemovalInverseProblem, parseNodeRemovalInverse, placeItem,
  planCardToLayer, previewRestoreRemovedNodes, removeNodesAutonomously, reorder, restoreRemovedNodes, setBounds, updateProblem,
  type LayerSourceItem, type NodeRemovalInverse,
} from "../src/index.ts";
import { fitBox, groupExtent, parentIndex } from "../src/group-bounds.ts";
import { applySteps, art, arts, cloneDoc, delta, secs, U, valid } from "./helpers.ts";

const A = "agent:owner" as const;
const S = "server" as const;
const own = { ownerAutonomy: true } as const;
const IMAGE: LayerSourceItem = { id: "img", kind: "image", title: "Lemon", cover: null, payload: { media: { root: "store", path: "u/a.jpg" }, width: 1600, height: 1200 } } as never;
const resolveItem = (id: string) => (id === "img" ? IMAGE : null);
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);
const nodesOf = (d: Y.Doc) => canon({ artboards: arts(d).toJSON(), sections: secs(d).toJSON() });
const reload = (d: Y.Doc) => { const r = createCanvasDoc(); Y.applyUpdate(r, Y.encodeStateAsUpdate(d)); return r; };
const stored = (inv: NodeRemovalInverse) => parseNodeRemovalInverse(JSON.parse(JSON.stringify(inv)));
const updates = (d: Y.Doc) => { let n = 0; d.on("update", () => { n++; }); return () => n; };
const codes = (r: { status: string; conflicts?: { code: string; id: string }[] }) => (r.conflicts ?? []).map((x) => `${x.code}:${x.id}`).sort();
const box = (d: Y.Doc, id: string) => { const s = secs(d).get(id)!.toJSON(); return { left: s.left, top: s.top, width: s.width, height: s.height }; };

describe("re-review 2: a restore writes the membership pair", () => {
  it.each([[40, 50], [50, 40]])("a group restore racing a move of its former member into a frame stays valid in both orders (convert on %i, restore on %i)", (convertOn, restoreOn) => {
    const base = createCanvasDoc();
    const frame = createFrame(base, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, U);
    const card = placeItem(base, { itemId: "img", itemKind: "image", x: 4000, y: 0, width: 320, height: 240 }, U);
    const g = groupNodes(base, [card], "G", U);
    const inv = stored(removeNodesAutonomously(base, [g], A, own).inverse);
    const conv = cloneDoc(base, convertOn), rest = cloneDoc(base, restoreOn);
    applySteps(conv, [planCardToLayer(conv, card, frame, IMAGE)]);
    expect(art(conv, card)).toMatchObject({ type: "layer", parentId: frame });
    expect(restoreRemovedNodes(rest, inv, S)).toMatchObject({ status: "restored", reparented: [card] });
    const ends = new Set<string>();
    for (const order of [[conv, rest], [rest, conv]]) {
      const s = cloneDoc(base, 1);
      for (const p of order) { const u = delta(p, base); expect(updateProblem(s, u, { resolveItem })).toBeNull(); Y.applyUpdate(s, u); }
      const n = art(s, card)!;
      expect([JSON.stringify(["layer", frame]), JSON.stringify(["item", g])]).toContain(JSON.stringify([n.type, n.parentId]));
      expect(updateProblem(createCanvasDoc(), Y.encodeStateAsUpdate(s), { resolveItem })).toBeNull();
      ends.add(nodesOf(s));
    }
    expect(ends.size).toBe(1);
  });

  it("still keeps a concurrent reorder of the member, in both orders", () => {
    const base = createCanvasDoc();
    const [m, x] = [0, 900].map((left, k) => placeItem(base, { itemId: `m${k}`, itemKind: "image", x: left, y: 0 }, U)) as [string, string];
    placeItem(base, { itemId: "z", itemKind: "image", x: 1800, y: 0 }, U);
    const g = groupNodes(base, [m, x], "G", U);
    const inv = stored(removeNodesAutonomously(base, [g], A, own).inverse);
    const p40 = cloneDoc(base, 40), p50 = cloneDoc(base, 50);
    reorder(p40, m, "front", U);
    const front = art(p40, m)!.orderIndex;
    expect(restoreRemovedNodes(p50, inv, S).status).toBe("restored");
    for (const order of [[p40, p50], [p50, p40]]) {
      const s = cloneDoc(base, 1);
      for (const p of order) { const u = delta(p, base); expect(updateProblem(s, u)).toBeNull(); Y.applyUpdate(s, u); }
      expect(art(s, m)).toMatchObject({ orderIndex: front, parentId: g, type: "item" });
    }
  });
});

/** A board frame with a text layer, in an auto-fit group. */
function framedText() {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, U);
  const text = addText(doc, { frameId: frame, text: "Title", width: 200, height: 50 }, U);
  const g = groupNodes(doc, [frame], "Board", U);
  return { doc, frame, text, g };
}

describe("re-review 2: a former member's layers and parts must still fit the group's restored box", () => {
  it("refuses after a reload when the frame's layer moved to left 5000 without the frame, on preview and restore, with no writes", () => {
    const t = framedText();
    const gBox = box(t.doc, t.g);
    const out = removeNodesAutonomously(t.doc, [t.g], A, own);
    expect(out.inverse.unparented.map((u) => u.id)).toEqual([t.frame]);
    expect(nodeRemovalInverseProblem(out.inverse)).toBeNull();
    const frameWas = canon(art(t.doc, t.frame));
    setBounds(t.doc, t.text, { left: 5000 }, U);
    expect(canon(art(t.doc, t.frame))).toBe(frameWas); // the frame itself did not move
    const later = reload(t.doc), inv = stored(out.inverse);
    // Restoring the recorded box would leave the group too small for what it holds now.
    const index = parentIndex(later); index.set("probe", [t.frame]);
    expect(fitBox(groupExtent(later, "probe", index)!).width).toBeGreaterThan(gBox.width);
    expect(gBox.width).toBe(2480);
    expect(fitBox(groupExtent(later, "probe", index)!).width).toBe(6380);
    const was = nodesOf(later), n = updates(later);
    expect(codes(previewRestoreRemovedNodes(later, inv) as never)).toEqual([`member-changed:${t.frame}`]);
    expect(codes(restoreRemovedNodes(later, inv, S) as never)).toEqual([`member-changed:${t.frame}`]);
    expect(n()).toBe(0);
    expect(nodesOf(later)).toBe(was);
  });

  it("goes ahead after a reload when the layer is back in place, and keeps a box the person set by hand", () => {
    const t = framedText();
    const textLeft = art(t.doc, t.text)!.left as number;
    setBounds(t.doc, t.g, { width: 4000, height: 3000 }, U); // a hand size, larger than the fit
    const hand = box(t.doc, t.g), was = nodesOf(t.doc);
    const out = removeNodesAutonomously(t.doc, [t.g], A, own);
    moveBy(t.doc, [t.text], 3000, 0, U);
    expect(codes(restoreRemovedNodes(reload(t.doc), stored(out.inverse), S) as never)).toEqual([`member-changed:${t.frame}`]);
    setBounds(t.doc, t.text, { left: textLeft }, U);
    const later = reload(t.doc);
    expect(previewRestoreRemovedNodes(later, stored(out.inverse))).toMatchObject({ status: "ready", reparent: [t.frame] });
    expect(restoreRemovedNodes(later, stored(out.inverse), S)).toMatchObject({ status: "restored", reparented: [t.frame] });
    expect(box(later, t.g)).toEqual(hand);
    expect(nodesOf(later)).toBe(was);
    expect(valid(later)).toBeNull();
  });

  it("checks an item member's attached parts the same way, and a layer moved inside the old reach is no conflict", () => {
    const doc = createCanvasDoc();
    const kit = placeItem(doc, { itemId: "kit", itemKind: "design-kit", x: 0, y: 0, parts: ["palette"] }, U);
    const part = placeItem(doc, { itemId: "kit", itemKind: "design-kit", part: "palette", parentId: kit, x: 1200, y: 0 }, U);
    const g = groupNodes(doc, [kit], "Kit", U);
    expect(art(doc, part)?.parentId).toBe(kit);
    const inv = stored(removeNodesAutonomously(doc, [g], A, own).inverse);
    expect(inv.unparented.map((u) => u.id)).toEqual([kit]);
    setBounds(doc, part, { left: 4000 }, U);
    expect(codes(restoreRemovedNodes(reload(doc), inv, S) as never)).toEqual([`member-changed:${kit}`]);
    setBounds(doc, part, { left: 1200 }, U);
    expect(restoreRemovedNodes(reload(doc), inv, S).status).toBe("restored");

    const t = framedText();
    const out = stored(removeNodesAutonomously(t.doc, [t.g], A, own).inverse);
    moveBy(t.doc, [t.text], 10, 10, U); // still inside the frame, so the frame's reach is the same
    expect(restoreRemovedNodes(reload(t.doc), out, S).status).toBe("restored");
  });

  it("refuses a record whose member has no reach", () => {
    const t = framedText();
    const inv = removeNodesAutonomously(t.doc, [t.g], A, own).inverse;
    const { reach: _r, ...bare } = inv.unparented[0]!;
    for (const u of [bare, { ...inv.unparented[0]!, reach: { x0: 0, y0: 0, x1: Number.NaN, y1: 1 } }]) {
      const bad = { ...inv, unparented: [u] };
      expect(nodeRemovalInverseProblem(bad)).toMatch(/reach is not a box/);
      expect(restoreRemovedNodes(t.doc, bad as NodeRemovalInverse, S)).toMatchObject({ status: "refused", conflicts: [{ code: "invalid" }] });
    }
  });
});
