import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  agentPlaceItem, createCanvasDoc, getNodeSnapshots, groupNodes, moveBy, nodeRemovalInverseProblem, parseNodeRemovalInverse,
  placeItem, previewRestoreRemovedNodes, removeNodesAutonomously, replaceItemNode, restoreNodeSnapshots,
  restoreRemovedNodes, setGroup, setLocked, updateProblem,
  type NodeRemovalInverse,
} from "../src/index.ts";
import { art, arts, cloneDoc, delta, secs, U, valid } from "./helpers.ts";

const A = "agent:owner" as const;
const S = "server" as const;
const own = { ownerAutonomy: true } as const;
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);
const nodesOf = (d: Y.Doc) => canon({ artboards: arts(d).toJSON(), sections: secs(d).toJSON() });
const reload = (d: Y.Doc) => { const r = createCanvasDoc(); Y.applyUpdate(r, Y.encodeStateAsUpdate(d)); return r; };
const json = (inv: NodeRemovalInverse) => parseNodeRemovalInverse(JSON.parse(JSON.stringify(inv)));
const updates = (d: Y.Doc) => { let n = 0; d.on("update", () => { n++; }); return () => n; };
const codes = (r: { conflicts?: { code: string; id: string }[] }) => (r.conflicts ?? []).map((x) => `${x.code}:${x.id}`).sort();
const width = (d: Y.Doc, id: string) => secs(d).get(id)!.get("width");
const OTHER = { itemId: "other", itemKind: "image", cache: { title: "Other", cover: null, width: 300, height: 300 } } as const;

/** Preview and restore both refuse with these conflicts, and neither writes to the document. */
function refusedWithoutWrites(doc: Y.Doc, inv: NodeRemovalInverse, want: string[]) {
  const before = nodesOf(doc), n = updates(doc);
  const preview = previewRestoreRemovedNodes(doc, inv), res = restoreRemovedNodes(doc, inv, S);
  expect([preview.status, res.status]).toEqual(["refused", "refused"]);
  expect(codes(preview as never)).toEqual([...want].sort());
  expect(codes(res as never)).toEqual([...want].sort());
  expect(n()).toBe(0);
  expect(nodesOf(doc)).toBe(before);
  return res;
}
/** Restores, then a repeat on the reloaded canvas writes nothing. */
function restoresThenRepeats(doc: Y.Doc, inv: NodeRemovalInverse) {
  expect(restoreRemovedNodes(doc, inv, S).status).toBe("restored");
  expect(valid(doc)).toBeNull();
  const again = reload(doc), n = updates(again);
  expect(previewRestoreRemovedNodes(again, inv)).toEqual({ status: "already-restored" });
  expect(restoreRemovedNodes(again, inv, S)).toEqual({ status: "already-restored", restored: [], reparented: [] });
  expect(n()).toBe(0);
}

/** A surviving auto-fit group G of X at x 0 and Z at x 1000 (1336 wide), and Y outside it at x 5000. */
function survivor() {
  const base = createCanvasDoc();
  const x = placeItem(base, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
  const z = placeItem(base, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
  const y = placeItem(base, { itemId: "y", itemKind: "image", x: 5000, y: 0 }, U);
  const g = groupNodes(base, [x, z], "G", U);
  expect(width(base, g)).toBe(1336);
  return { base, x, y, z, g };
}
/** Client 50 removes Z while client 40 makes `edit`; both updates pass the sync gate, merged in `order`. */
function mergedRemoval(t: ReturnType<typeof survivor>, edit: (d: Y.Doc) => void, order: "remove first" | "edit first") {
  const p50 = cloneDoc(t.base, 50), p40 = cloneDoc(t.base, 40);
  const inv = json(removeNodesAutonomously(p50, [t.z], A, own).inverse);
  expect(width(p50, t.g)).toBe(336);
  edit(p40);
  const merged = cloneDoc(t.base, 1);
  for (const p of order === "remove first" ? [p50, p40] : [p40, p50]) {
    const u = delta(p, t.base);
    expect(updateProblem(merged, u)).toBeNull();
    Y.applyUpdate(merged, u);
  }
  return { inv, merged };
}

describe("Astra 8145039 #1: a surviving group's old box goes back only while its members take the same space", () => {
  it("records the space the surviving group's members take after the removal", () => {
    const t = survivor();
    const inv = json(removeNodesAutonomously(t.base, [t.z], A, own).inverse);
    expect(inv.containers).toEqual([expect.objectContaining({ id: t.g, map: "sections", reach: { x0: -128, y0: -160, x1: 128, y1: 160 } })]);
    expect(inv.containers[0]!.before).toMatchObject({ width: 1336 });
    expect(inv.containers[0]!.box).toMatchObject({ width: 336 });
  });

  it.each([
    ["remove first", true], ["remove first", false], ["edit first", true], ["edit first", false],
  ] as const)("refuses after a peer put Y at 5000 in the group (%s, Y locked: %s), and restores once Y is out", (order, lock) => {
    const t = survivor();
    const { inv, merged } = mergedRemoval(t, (d) => { setGroup(d, [t.y], t.g, U); }, order);
    // This removal's own refit wins the box, so the group is 336 wide while Y sits in it at 5000.
    expect(width(merged, t.g)).toBe(336);
    expect(art(merged, t.y)!.parentId).toBe(t.g);
    if (lock) setLocked(merged, [t.y], true, U);
    const r = reload(merged);
    const res = refusedWithoutWrites(r, inv, [`group-changed:${t.g}`]);
    expect(res).toMatchObject({ conflicts: [{ detail: expect.stringMatching(/take other space than after the removal/) }] });
    expect(width(r, t.g)).toBe(336);

    if (lock) setLocked(r, [t.y], false, U);
    setGroup(r, [t.y], null, U);
    expect(width(r, t.g)).toBe(336);
    restoresThenRepeats(r, inv);
    expect(width(r, t.g)).toBe(1336);
    expect([art(r, t.x)!.parentId, art(r, t.z)!.parentId, art(r, t.y)!.parentId]).toEqual([t.g, t.g, null]);
  });

  it.each(["remove first", "edit first"] as const)("refuses after a peer moved X to -4000 (%s), and restores once X is back", (order) => {
    const t = survivor();
    const { inv, merged } = mergedRemoval(t, (d) => moveBy(d, [t.x], -4000, 0, U), order);
    expect(width(merged, t.g)).toBe(336);
    expect(art(merged, t.x)!.left).toBe(-4000);
    const r = reload(merged);
    refusedWithoutWrites(r, inv, [`group-changed:${t.g}`]);
    moveBy(r, [t.x], 4000, 0, U);
    restoresThenRepeats(r, inv);
    expect(width(r, t.g)).toBe(1336);
  });

  it("refuses when a peer took X out of the group, and goes ahead when a peer added a card within the members' space", () => {
    const out = survivor();
    const taken = mergedRemoval(out, (d) => { setGroup(d, [out.x], null, U); }, "remove first");
    refusedWithoutWrites(reload(taken.merged), taken.inv, [`group-changed:${out.g}`]);

    const t = survivor();
    const w = placeItem(t.base, { itemId: "w", itemKind: "image", x: 0, y: 0 }, U);
    const { inv, merged } = mergedRemoval(t, (d) => { setGroup(d, [w], t.g, U); }, "remove first");
    const r = reload(merged);
    restoresThenRepeats(r, inv);
    expect(width(r, t.g)).toBe(1336);
    expect([t.x, t.z, w].map((id) => art(r, id)!.parentId)).toEqual([t.g, t.g, t.g]);
  });

  it("refuses a record whose refit group has no reach or a malformed one, and a frame entry with one", () => {
    const t = survivor();
    const frameDoc = createCanvasDoc();
    const inv = removeNodesAutonomously(t.base, [t.z], A, own).inverse;
    const c = inv.containers[0]!;
    expect(nodeRemovalInverseProblem(inv)).toBeNull();
    for (const [value, why] of [
      [{ ...inv, containers: [{ ...c, reach: null }] }, /a group the removal refit has no reach/],
      [{ ...inv, containers: [{ ...c, reach: { x0: 0 } }] }, /reach is not a box/],
      [{ ...inv, containers: [(({ reach: _r, ...rest }) => rest)(c)] }, /container entry is not/],
      [{ ...inv, containers: [{ ...c, reach: { ...c.reach!, x1: c.reach!.x1 + 1 } }] }, /does not match its digest/],
    ] as const) {
      expect(nodeRemovalInverseProblem(value)).toMatch(why);
      refusedWithoutWrites(t.base, value as never, ["invalid:"]);
    }
    const f = removeNodesAutonomously(frameDoc, [], A, own).inverse;
    expect(nodeRemovalInverseProblem({ ...f, containers: [{ ...c, map: "artboards", before: null }] })).toMatch(/only a group keeps a box from before the removal and its members' reach/);
  });
});

describe("Astra 8145039 #3: already restored only when the members and parents are the same nodes", () => {
  it("refuses when the group came back another way around a member replaced in place, on preview and restore, after a reload", () => {
    const doc = createCanvasDoc();
    const m = placeItem(doc, { itemId: "m", itemKind: "image", x: 0, y: 0, width: 300, height: 300 }, U);
    const g = groupNodes(doc, [m], "G", U);
    const gSnap = getNodeSnapshots(doc, [g]);
    const inv = json(removeNodesAutonomously(doc, [g], A, own).inverse);
    replaceItemNode(doc, m, OTHER, U);
    restoreNodeSnapshots(doc, gSnap, U);
    setGroup(doc, [m], g, U);
    expect(art(doc, m)).toMatchObject({ itemId: "other", parentId: g });
    expect(secs(doc).get(g)!.toJSON()).toEqual(gSnap[0]!.data);
    const res = refusedWithoutWrites(reload(doc), inv, [`member-replaced:${m}`]);
    expect(res).toMatchObject({ conflicts: [{ detail: expect.stringContaining(g) }] });
  });

  it("refuses when a parent item was replaced by another item at its id, whether the child came back through this record or another way", () => {
    /** replaceItemNode refuses an item that holds others, so a peer's delete and put of another item at the id stands in. */
    const swap = (doc: Y.Doc, id: string) => {
      const [s] = getNodeSnapshots(doc, [id]);
      doc.transact(() => { arts(doc).delete(id); });
      restoreNodeSnapshots(doc, [{ ...s!, data: { ...s!.data, itemId: "other", cache: OTHER.cache } }], U);
    };
    for (const way of ["record", "snapshot"] as const) {
      const doc = createCanvasDoc();
      const p = placeItem(doc, { itemId: "p", itemKind: "image", x: 0, y: 0, width: 300, height: 300 }, U);
      const c = agentPlaceItem(doc, { itemId: "c", itemKind: "image", x: 600, y: 0, parentId: p }, A);
      const cSnap = getNodeSnapshots(doc, [c]);
      const inv = json(removeNodesAutonomously(doc, [c], A, own).inverse);
      expect(inv.containers.map((x) => x.id)).toEqual([p]);
      if (way === "record") expect(restoreRemovedNodes(doc, inv, S).status).toBe("restored");
      swap(doc, p);
      if (way === "snapshot") restoreNodeSnapshots(doc, cSnap, U);
      expect(valid(doc)).toBeNull();
      refusedWithoutWrites(reload(doc), inv, [`parent-replaced:${c}`]);
    }
  });

  it("still reports already-restored after a real restore, a reload, and a group put back as an identical copy", () => {
    const t = survivor();
    const inv = json(removeNodesAutonomously(t.base, [t.z], A, own).inverse);
    restoresThenRepeats(t.base, inv);
    const g = reload(t.base), snap = getNodeSnapshots(g, [t.g]);
    g.transact(() => { secs(g).delete(t.g); });
    restoreNodeSnapshots(g, snap, U);
    expect(width(g, t.g)).toBe(1336);
    const n = updates(g);
    expect(restoreRemovedNodes(g, inv, S)).toEqual({ status: "already-restored", restored: [], reparented: [] });
    expect(n()).toBe(0);

    const doc = createCanvasDoc();
    const [a, b] = [0, 400].map((x, i) => placeItem(doc, { itemId: `m${i}`, itemKind: "image", x, y: 0 }, U)) as [string, string];
    const grp = groupNodes(doc, [a, b], "Pair", U);
    const pair = json(removeNodesAutonomously(doc, [grp], A, own).inverse);
    restoresThenRepeats(doc, pair);
  });
});
