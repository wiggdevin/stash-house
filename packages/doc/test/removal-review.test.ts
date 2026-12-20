import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addText, createCanvasDoc, createFrame, createSection, getNodeSnapshots, groupNodes, nodeRemovalInverseProblem,
  parseNodeRemovalInverse, placeItem, previewRestoreRemovedNodes, remove, removeNodesAutonomously, removeOwnNodes,
  reorder, restoreNodeSnapshots, restoreRemovedNodes, setBounds, setGroup, setLocked, updateProblem,
  type NodeRemovalInverse,
} from "../src/index.ts";
import { beginNodeRemoval } from "../src/removal-inverse.ts";
import { art, arts, cloneDoc, delta, secs, U, valid } from "./helpers.ts";

const A = "agent:owner" as const;
const S = "server" as const;
const own = { ownerAutonomy: true } as const;
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);
const nodesOf = (d: Y.Doc) => canon({ artboards: arts(d).toJSON(), sections: secs(d).toJSON() });
const reload = (d: Y.Doc) => { const r = createCanvasDoc(); Y.applyUpdate(r, Y.encodeStateAsUpdate(d)); return r; };
const stored = (inv: NodeRemovalInverse) => parseNodeRemovalInverse(JSON.parse(JSON.stringify(inv)));
const updates = (d: Y.Doc) => { let n = 0; d.on("update", () => { n++; }); return () => n; };
const codes = (r: { status: string; conflicts?: { code: string; id: string }[] }) => (r.conflicts ?? []).map((x) => `${x.code}:${x.id}`).sort();
const box = (d: Y.Doc, id: string) => { const s = secs(d).get(id)!.toJSON(); return { left: s.left, top: s.top, width: s.width, height: s.height }; };

/** A group whose members include a palette part placed on its own (part set, parent is the group). */
function groupWithPart(origin: typeof U | typeof A = U) {
  const doc = createCanvasDoc();
  const img = placeItem(doc, { itemId: "img", itemKind: "image", x: 0, y: 0 }, origin);
  const part = placeItem(doc, { itemId: "kit-1", itemKind: "design-kit", part: "palette", x: 600, y: 0 }, origin);
  const group = groupNodes(doc, [img, part], "With part", origin);
  return { doc, img, part, group };
}

describe("review: the inverse matches what the removal deleted", () => {
  it("keeps a section's part member out of the cascade, restores it after a normal rollback and after a reload", () => {
    const t = groupWithPart();
    expect(art(t.doc, t.part)).toMatchObject({ parentId: t.group, part: "palette" });
    const was = nodesOf(t.doc);
    const out = removeNodesAutonomously(t.doc, [t.group], A, own);
    expect(out.cascaded).toEqual([]);
    expect(out.inverse.removed).toEqual([t.group]);
    expect(out.inverse.cascaded).toEqual([]);
    expect(out.inverse.nodes.map((s) => s.id)).toEqual([t.group]);
    expect(out.inverse.unparented.map((u) => u.id).sort()).toEqual([t.img, t.part].sort());
    expect(art(t.doc, t.part)).toMatchObject({ parentId: null });
    const saved = JSON.stringify(out.inverse), later = reload(t.doc);
    expect(restoreRemovedNodes(t.doc, out.inverse, S)).toMatchObject({ status: "restored", restored: [t.group] });
    expect(nodesOf(t.doc)).toBe(was);
    expect(restoreRemovedNodes(later, parseNodeRemovalInverse(JSON.parse(saved)), S).status).toBe("restored");
    expect(nodesOf(later)).toBe(was);
    expect(valid(later)).toBeNull();
  });

  it("keeps a surviving locked part member locked under forceUnlocked", () => {
    const t = groupWithPart();
    setLocked(t.doc, [t.part], true, U);
    const out = removeNodesAutonomously(t.doc, [t.group], A, { ownerAutonomy: true, forceUnlocked: true });
    expect(out.removed).toEqual([t.group]);
    expect(art(t.doc, t.part)).toMatchObject({ locked: true, parentId: null });
    expect(out.inverse.unparented.find((u) => u.id === t.part)).toMatchObject({ locked: true });
    expect(restoreRemovedNodes(t.doc, stored(out.inverse), S).status).toBe("restored");
    expect(art(t.doc, t.part)).toMatchObject({ locked: true, parentId: t.group });
  });

  it("records only nodes the removal actually deleted, even when told a survivor would go", () => {
    const t = groupWithPart();
    const rec = beginNodeRemoval(t.doc, [t.group], [t.part]);
    remove(t.doc, [t.group], U);
    const inv = rec.finish();
    expect(nodeRemovalInverseProblem(inv)).toBeNull();
    expect(inv.nodes.map((s) => s.id)).toEqual([t.group]);
    expect(inv.cascaded).toEqual([]);
    expect(inv.unparented.map((u) => u.id).sort()).toEqual([t.img, t.part].sort());
    expect(restoreRemovedNodes(t.doc, inv, S).status).toBe("restored");
  });

  it("removeOwnNodes no longer reports a section's part member as cascaded", () => {
    const t = groupWithPart(A);
    expect(removeOwnNodes(t.doc, [t.group], A)).toEqual({ removed: [t.group], refused: [], cascaded: [] });
    expect(art(t.doc, t.part)).toBeDefined();
  });
});

describe("review: group boxes come back exactly", () => {
  it("restores a removed auto-fit group at its own box, not a refit of its members", () => {
    const doc = createCanvasDoc();
    const a = placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, width: 300, height: 200 }, U);
    const b = placeItem(doc, { itemId: "b", itemKind: "image", x: 500, y: 0, width: 300, height: 200 }, U);
    const g = groupNodes(doc, [a, b], "G", U);
    setBounds(doc, g, { width: 1600, height: 900 }, U);
    expect(box(doc, g)).toMatchObject({ width: 1600, height: 900 });
    const was = nodesOf(doc), out = removeNodesAutonomously(doc, [g], A, own);
    const later = reload(doc);
    expect(restoreRemovedNodes(later, stored(out.inverse), S).status).toBe("restored");
    expect(box(later, g)).toMatchObject({ width: 1600, height: 900 });
    expect(nodesOf(later)).toBe(was);
  });

  it("puts back the box a removal shrank on a surviving group, and refuses once the group was resized", () => {
    const build = () => {
      const doc = createCanvasDoc();
      const a = placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, width: 300, height: 200 }, U);
      const b = placeItem(doc, { itemId: "b", itemKind: "image", x: 1200, y: 0, width: 300, height: 200 }, U);
      const g = groupNodes(doc, [a, b], "G", U);
      setBounds(doc, g, { width: 1600, height: 900 }, U);
      return { doc, a, b, g };
    };
    const t = build(), was = nodesOf(t.doc), before = box(t.doc, t.g);
    const out = removeNodesAutonomously(t.doc, [t.b], A, own);
    expect(box(t.doc, t.g).width).toBeLessThan(before.width);
    expect(out.inverse.containers).toMatchObject([{ id: t.g, before: { width: 1600, height: 900 } }]);
    expect(restoreRemovedNodes(reload(t.doc), stored(out.inverse), S).status).toBe("restored");
    expect(restoreRemovedNodes(t.doc, stored(out.inverse), S).status).toBe("restored");
    expect(nodesOf(t.doc)).toBe(was);

    const r = build(), removal = removeNodesAutonomously(r.doc, [r.b], A, own);
    setBounds(r.doc, r.g, { width: 2000, height: 1200 }, U);
    const n = updates(r.doc);
    expect(codes(previewRestoreRemovedNodes(r.doc, removal.inverse) as never)).toEqual([`group-changed:${r.g}`]);
    expect(codes(restoreRemovedNodes(r.doc, removal.inverse, S) as never)).toEqual([`group-changed:${r.g}`]);
    expect(n()).toBe(0);
    expect(box(r.doc, r.g)).toMatchObject({ width: 2000, height: 1200 });
  });
});

describe("review: a different node at a recorded id is refused", () => {
  it("refuses a former member replaced by another item at the same id", () => {
    const doc = createCanvasDoc();
    const m1 = placeItem(doc, { itemId: "m1", itemKind: "image", x: 0, y: 0 }, U);
    const m2 = placeItem(doc, { itemId: "m2", itemKind: "image", x: 600, y: 0 }, U);
    const g = groupNodes(doc, [m1, m2], "G", U);
    const out = removeNodesAutonomously(doc, [g], A, own);
    const impostor = { ...getNodeSnapshots(doc, [m1])[0]!, data: { ...getNodeSnapshots(doc, [m1])[0]!.data, itemId: "other" } };
    remove(doc, [m1], U);
    restoreNodeSnapshots(doc, [impostor], U);
    const n = updates(doc);
    expect(codes(restoreRemovedNodes(doc, out.inverse, S) as never)).toEqual([`member-replaced:${m1}`]);
    expect(n()).toBe(0);
    expect(art(doc, m1)?.parentId).toBeNull();
  });

  it("refuses a parent frame recreated at the same id, but accepts the same frame put back by an earlier undo", () => {
    const build = () => {
      const doc = createCanvasDoc();
      const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
      const l1 = addText(doc, { frameId: frame, text: "One", width: 200, height: 50 }, U);
      addText(doc, { frameId: frame, text: "Two", width: 200, height: 50 }, U);
      return { doc, frame, l1 };
    };
    const t = build(), layer = removeNodesAutonomously(t.doc, [t.l1], A, own);
    const snap = getNodeSnapshots(t.doc, [t.frame])[0]!;
    remove(t.doc, [t.frame], U);
    restoreNodeSnapshots(t.doc, [{ ...snap, data: { ...snap.data, name: "Another frame" } }], U);
    expect(codes(restoreRemovedNodes(t.doc, layer.inverse, S) as never)).toEqual([`parent-replaced:${t.l1}`]);
    expect(art(t.doc, t.l1)).toBeUndefined();

    const c = build(), was = nodesOf(c.doc);
    const first = removeNodesAutonomously(c.doc, [c.l1], A, own);
    const second = removeNodesAutonomously(c.doc, [c.frame], A, own);
    expect(restoreRemovedNodes(c.doc, stored(second.inverse), S).status).toBe("restored");
    expect(restoreRemovedNodes(c.doc, stored(first.inverse), S).status).toBe("restored");
    expect(nodesOf(c.doc)).toBe(was);
  });
});

describe("review: a restore writes only what the removal changed", () => {
  it("keeps a concurrent reorder of a former member in both Yjs orders", () => {
    const base = createCanvasDoc();
    const a1 = placeItem(base, { itemId: "a1", itemKind: "image", x: 0, y: 0 }, U);
    const a2 = placeItem(base, { itemId: "a2", itemKind: "image", x: 600, y: 0 }, U);
    placeItem(base, { itemId: "solo", itemKind: "image", x: 3000, y: 0 }, U);
    const g = groupNodes(base, [a1, a2], "G", U);
    const inv = JSON.stringify(removeNodesAutonomously(base, [g], A, own).inverse);
    const finals: string[] = [];
    const left = cloneDoc(base, 40), right = cloneDoc(base, 50);
    reorder(left, a2, "front", U);
    const moved = art(left, a2)!.orderIndex;
    expect(moved).not.toBe(art(base, a2)!.orderIndex);
    expect(restoreRemovedNodes(right, parseNodeRemovalInverse(JSON.parse(inv)), S).status).toBe("restored");
    const ul = delta(left, base), ur = delta(right, base);
    for (const order of [[ul, ur], [ur, ul]]) {
      const s = cloneDoc(base, 1);
      for (const u of order) { expect(updateProblem(s, u)).toBeNull(); Y.applyUpdate(s, u); }
      expect(art(s, a2)).toMatchObject({ orderIndex: moved, parentId: g });
      expect(art(s, a1)?.parentId).toBe(g);
      expect(valid(s)).toBeNull();
      finals.push(nodesOf(s));
    }
    expect(finals[0]).toBe(finals[1]);
  });
});

describe("review: incomplete records are refused without writes", () => {
  it("requires a container record for every outside parent and complete metadata on every record", () => {
    const doc = createCanvasDoc();
    const m1 = placeItem(doc, { itemId: "m1", itemKind: "image", x: 0, y: 0 }, U);
    const m2 = placeItem(doc, { itemId: "m2", itemKind: "image", x: 600, y: 0 }, U);
    const stay = groupNodes(doc, [m1, m2], "Stay", U);
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 4000, y: 0 }, U);
    const l1 = addText(doc, { frameId: frame, text: "One", width: 200, height: 50 }, U);
    const inv = removeNodesAutonomously(doc, [m2, l1], A, own).inverse;
    expect(nodeRemovalInverseProblem(inv)).toBeNull();
    const c0 = inv.containers.find((c) => c.id === stay)!, cf = inv.containers.find((c) => c.id === frame)!;
    const z = "0".repeat(14), { key: _k, ...noKey } = c0;
    const broken: [unknown, RegExp][] = [
      [{ ...inv, containers: inv.containers.filter((c) => c.id !== frame) }, new RegExp(`parent ${frame} of a removed node has no container record`)],
      [{ ...inv, containers: [{ ...c0, ref: undefined }, cf] }, /ref, sum or key is missing/],
      [{ ...inv, containers: [{ ...c0, sum: "nope" }, cf] }, /ref, sum or key is missing/],
      [{ ...inv, containers: [{ ...c0, key: null }, cf] }, /ref, sum or key is missing/],
      [{ ...inv, containers: [noKey, cf] }, /container entry is not/],
      [{ ...inv, containers: [c0, { ...cf, before: c0.before }] }, /only a group keeps a box from before/],
      [{ ...inv, containers: [c0, { ...cf, map: null }] }, /was gone has no parentId/],
      [{ ...inv, containers: [{ ...c0, before: { left: 0 } }, cf] }, /before is not a box/],
      [{ ...inv, containers: [{ ...c0, before: null }, cf] }, /before is not a box/],
      [{ ...inv, containers: [c0, { ...cf, box: null }] }, /box is not a box/],
      [{ ...inv, containers: [{ ...c0, locked: true }, cf] }, /a locked group is never refit/],
      [{ ...inv, containers: [...inv.containers, { id: "loose", map: "sections", parentId: null, locked: false, ref: "1:1", sum: z, key: z, box: c0.box, before: c0.before, reach: c0.reach, reachBefore: c0.reachBefore }] }, /not a parent or an ancestor/],
      [{ ...inv, nodes: inv.nodes.map((s) => (s.id === m2 ? { ...s, data: { ...s.data, parentId: 7 } } : s)) }, /parentId is not a node id/],
    ];
    const n = updates(doc);
    for (const [value, why] of broken) {
      expect(nodeRemovalInverseProblem(value)).toMatch(why);
      expect(restoreRemovedNodes(doc, value as NodeRemovalInverse, S)).toMatchObject({ status: "refused", conflicts: [{ code: "invalid" }] });
      expect(previewRestoreRemovedNodes(doc, value as NodeRemovalInverse)).toMatchObject({ status: "refused" });
    }
    expect(n()).toBe(0);
    expect(restoreRemovedNodes(doc, inv, S).status).toBe("restored");
  });

  it("records a parent that was already gone, and refuses once something lives at its id", () => {
    const base = createCanvasDoc();
    const x = placeItem(base, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const sec = createSection(base, { left: 0, top: 0, name: "S" }, U);
    const secSnap = getNodeSnapshots(base, [sec]);
    const a = cloneDoc(base, 10), b = cloneDoc(base, 20);
    remove(a, [sec], U);
    setGroup(b, [x], sec, U);
    const doc = cloneDoc(base, 30);
    Y.applyUpdate(doc, delta(a, base)); Y.applyUpdate(doc, delta(b, base));
    expect(art(doc, x)?.parentId).toBe(sec);
    expect(secs(doc).has(sec)).toBe(false);
    const out = removeNodesAutonomously(doc, [x], A, own);
    expect(out.inverse.containers).toEqual([{ id: sec, map: null, parentId: null, locked: false, ref: null, sum: null, key: null, box: null, before: null, reach: null, reachBefore: null }]);
    const clean = reload(doc);
    expect(restoreRemovedNodes(clean, stored(out.inverse), S).status).toBe("restored");
    expect(art(clean, x)?.parentId).toBe(sec);
    restoreNodeSnapshots(doc, secSnap, U);
    expect(codes(restoreRemovedNodes(doc, out.inverse, S) as never)).toEqual([`parent-replaced:${x}`]);
  });

  it("checks the live lock of every recorded parent and member", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    const l1 = addText(doc, { frameId: frame, text: "One", width: 200, height: 50 }, U);
    const m1 = placeItem(doc, { itemId: "m1", itemKind: "image", x: 3000, y: 0 }, U);
    const g = groupNodes(doc, [m1], "G", U);
    const inv = removeNodesAutonomously(doc, [l1, g], A, own).inverse;
    setLocked(doc, [frame, m1], true, U);
    expect(codes(restoreRemovedNodes(doc, inv, S) as never)).toEqual([`member-locked:${m1}`, `parent-locked:${l1}`].sort());
    setLocked(doc, [frame, m1], false, U);
    expect(restoreRemovedNodes(doc, inv, S).status).toBe("restored");
  });
});
