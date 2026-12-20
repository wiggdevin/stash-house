import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  createCanvasDoc, groupNodes, moveBy, nodeRemovalInverseProblem, parseNodeRemovalInverse, placeItem, previewRestoreRemovedNodes,
  refitStaleGroups, remove, removeNodesAutonomously, restoreRemovedNodes, staleGroupsAfterUpdate, updateProblem,
  type NodeRemovalInverse,
} from "../src/index.ts";
import { arts, cloneDoc, delta, secs, U, valid } from "./helpers.ts";

// Review of 3fd5b15 (independent Astra on the Studio), findings 1 and 2 at the document level. Finding 2's repair on
// the sync server and finding 3 are covered in apps/sync (merge-refit and stale-removal-nested).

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
const width = (d: Y.Doc, id: string) => secs(d).get(id)?.get("width");

/** Preview and restore both refuse with these conflicts, and neither writes to the document. */
function refusedWithoutWrites(doc: Y.Doc, inv: NodeRemovalInverse, want: string[]) {
  const before = nodesOf(doc), sv = Y.encodeStateVector(doc), n = updates(doc);
  const preview = previewRestoreRemovedNodes(doc, inv), res = restoreRemovedNodes(doc, inv, S);
  expect([preview.status, res.status]).toEqual(["refused", "refused"]);
  expect(codes(preview as never)).toEqual([...want].sort());
  expect(codes(res as never)).toEqual([...want].sort());
  expect(n()).toBe(0);
  expect(nodesOf(doc)).toBe(before);
  expect(Y.encodeStateVector(doc)).toEqual(sv);
  return res;
}

describe("finding 1: a replay after the restored node was removed again", () => {
  it("records the Yjs id of each removed node, and refuses a record without it", () => {
    const doc = createCanvasDoc();
    const x = placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const ref = (() => { const m = arts(doc).get(x) as unknown as { _item: { id: { client: number; clock: number } } }; return `${m._item.id.client}:${m._item.id.clock}`; })();
    const inv = json(removeNodesAutonomously(doc, [x], A, own).inverse);
    expect(inv.nodes).toEqual([expect.objectContaining({ id: x, ref })]);
    const { ref: _drop, ...bare } = inv.nodes[0]!;
    expect(nodeRemovalInverseProblem({ ...inv, nodes: [bare] })).toBe(`node ${x}: ref is missing`);
  });

  it.each(["reloaded", "same document"] as const)("restore, a person's later removal, then the original record again (%s): refused, and the removal stays", (where) => {
    const doc = createCanvasDoc();
    const x = placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const inv = json(removeNodesAutonomously(doc, [x], A, own).inverse);
    expect(restoreRemovedNodes(doc, inv, S).status).toBe("restored");
    expect(arts(doc).has(x)).toBe(true);
    remove(doc, [x], U); // the person removes it again; the receipt was never marked done
    const d = where === "reloaded" ? reload(doc) : doc;
    refusedWithoutWrites(d, inv, [`node-removed-again:${x}`]);
    expect(arts(d).has(x)).toBe(false);
    const again = reload(d);
    refusedWithoutWrites(again, inv, [`node-removed-again:${x}`]);
  });

  it("refuses the same way for a removed group with its members, and after two peers both restored it", () => {
    const base = createCanvasDoc();
    const x = placeItem(base, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = placeItem(base, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(base, [x, z], "G", U);
    const inv = json(removeNodesAutonomously(base, [g], A, own).inverse);
    const p1 = cloneDoc(base, 61), p2 = cloneDoc(base, 62);
    expect(restoreRemovedNodes(p1, inv, S).status).toBe("restored");
    expect(restoreRemovedNodes(p2, inv, S).status).toBe("restored");
    const merged = cloneDoc(base, 63);
    Y.applyUpdate(merged, delta(p1, base));
    Y.applyUpdate(merged, delta(p2, base));
    expect(secs(merged).has(g)).toBe(true);
    expect(restoreRemovedNodes(reload(merged), inv, S).status).toBe("already-restored");
    remove(merged, [g], U);
    refusedWithoutWrites(reload(merged), inv, [`node-removed-again:${g}`]);
  });

  it("still restores a first time after a reload, and a record made on another canvas is refused", () => {
    const doc = createCanvasDoc();
    const x = placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const inv = json(removeNodesAutonomously(doc, [x], A, own).inverse);
    const d = reload(doc);
    expect(previewRestoreRemovedNodes(d, inv).status).toBe("ready");
    expect(restoreRemovedNodes(d, inv, S).status).toBe("restored");
    expect(restoreRemovedNodes(reload(d), inv, S).status).toBe("already-restored");
    refusedWithoutWrites(createCanvasDoc(), inv, [`node-removed-again:${x}`]);
  });
});

/** The only group G holds X at 0 and Z at 1000 (1336 wide); the agent removes G, so both members are ungrouped. */
function removedGroup() {
  const base = createCanvasDoc();
  const x = placeItem(base, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
  const z = placeItem(base, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
  const g = groupNodes(base, [x, z], "G", U);
  expect(width(base, g)).toBe(1336);
  const inv = json(removeNodesAutonomously(base, [g], A, own).inverse);
  expect(secs(base).size).toBe(0); // no auto-fit group is left on the canvas
  return { base, x, z, g, inv };
}
/** Client 50 restores G while client 40 moves the ungrouped X to -4000; both reach a third copy in `order`. */
function restoreRacesMove(order: "move first" | "restore first") {
  const t = removedGroup();
  const p50 = cloneDoc(t.base, 50), p40 = cloneDoc(t.base, 40);
  expect(restoreRemovedNodes(p50, t.inv, S).status).toBe("restored");
  moveBy(p40, [t.x], -4000, 0, U);
  const merged = cloneDoc(t.base, 1), steps: { before: Y.Doc; after: Y.Doc }[] = [];
  for (const p of order === "move first" ? [p40, p50] : [p50, p40]) {
    const u = delta(p, t.base);
    expect(updateProblem(merged, u)).toBeNull();
    const before = cloneDoc(merged, 2);
    Y.applyUpdate(merged, u);
    steps.push({ before, after: merged });
  }
  expect(width(merged, t.g)).toBe(1336); // the restore's box, around members that now span 5336
  return { ...t, merged, steps };
}

describe("finding 2: the only group restored while a member moves", () => {
  it.each(["move first", "restore first"] as const)("%s: the merged box misses X, the update that makes it is named, and the repair fits 5336", (order) => {
    const t = restoreRacesMove(order);
    const last = t.steps.at(-1)!;
    expect(staleGroupsAfterUpdate(last.before, last.after)).toEqual([t.g]);
    expect(refitStaleGroups(t.merged, S)).toEqual([t.g]);
    expect(width(t.merged, t.g)).toBe(5336);
    expect(arts(t.merged).get(t.x)!.get("left")).toBe(arts(t.base).get(t.x)!.get("left") as number - 4000); // the peer's move is kept
    expect(valid(t.merged)).toBeNull();
  });

  it.each(["move first", "restore first"] as const)("%s: a replay of the record is refused, with the stale box and with the repaired one", (order) => {
    const t = restoreRacesMove(order);
    refusedWithoutWrites(reload(t.merged), t.inv, [`group-changed:${t.g}`]);
    refitStaleGroups(t.merged, S);
    refusedWithoutWrites(reload(t.merged), t.inv, [`group-changed:${t.g}`, `node-exists:${t.g}`]);
  });

  it("a replay after an undisturbed restore is still already-restored", () => {
    const t = removedGroup();
    const p = cloneDoc(t.base, 50);
    expect(restoreRemovedNodes(p, t.inv, S).status).toBe("restored");
    expect(restoreRemovedNodes(reload(p), t.inv, S)).toEqual({ status: "already-restored", restored: [], reparented: [] });
  });
});
