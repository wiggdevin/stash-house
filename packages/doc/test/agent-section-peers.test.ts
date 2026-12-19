import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  agentEnsureSectionOnce, agentPlaceItemOnce, createCanvasDoc, createFrame, deletedNode, placeItem, planCardToLayer,
  remove, removeNodesAutonomously, reorder, restoreRemovedNodes, setBounds, setGroup, slotNodeId, updateProblem,
  type LayerSourceItem,
} from "../src/index.ts";
import { fitBox, groupExtent, parentIndex } from "../src/group-bounds.ts";
import { applySteps, art, arts, cloneDoc, delta, secs, U, valid } from "./helpers.ts";

const A = "agent:owner" as const;
const img = (itemId: string) => ({ itemId, itemKind: "image" as const, cache: { title: itemId, width: 800, height: 600 } });
/** A default-size card (256 wide), as in the review's numbers. */
const card = (itemId: string) => ({ itemId, itemKind: "image" as const });
const sectionId = (scope: string, name: string) => slotNodeId(scope, `section\u0000${name}`, 0);
const slot = (scope: string, key: string) => slotNodeId(scope, `${key}\u0000null`, 0);
const updates = (d: Y.Doc) => { let n = 0; d.on("update", () => { n++; }); return () => n; };
const box = (d: Y.Doc, id: string) => { const s = secs(d).get(id)!.toJSON(); return { left: s.left, top: s.top, width: s.width, height: s.height }; };
const fitted = (d: Y.Doc, id: string) => fitBox(groupExtent(d, id, parentIndex(d))!);
const holds = (d: Y.Doc, sid: string, ids: readonly string[]) => {
  const s = box(d, sid);
  return ids.every((id) => {
    const n = art(d, id)!;
    return n.left - n.width / 2 >= s.left - s.width / 2 && n.left + n.width / 2 <= s.left + s.width / 2
      && n.top - n.height / 2 >= s.top - s.height / 2 && n.top + n.height / 2 <= s.top + s.height / 2;
  });
};
/** Canonical (key-sorted) JSON: a map's key order follows the order updates arrived in. */
const state = (d: Y.Doc) => JSON.stringify({ a: arts(d).toJSON(), s: secs(d).toJSON() }, (_k, x) =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);
/** Merges the peers' updates into a fresh copy of base in the given order, checking each against the sync gate. */
function merged(base: Y.Doc, peers: Y.Doc[]): Y.Doc {
  const s = cloneDoc(base, 1);
  for (const p of peers) { const u = delta(p, base); expect(updateProblem(s, u)).toBeNull(); Y.applyUpdate(s, u); }
  return s;
}

describe("agentEnsureSectionOnce keeps a peer's concurrent reorder", () => {
  it.each(["create", "join"] as const)("on %s: client 40 brings the first of three items to front while client 50 groups it, in both orders", (mode) => {
    const base = createCanvasDoc();
    const [i1, i2] = [0, 700, 1400].map((x, k) => placeItem(base, { itemId: `i${k + 1}`, itemKind: "image", x, y: 0 }, A)) as [string, string, string];
    const id = sectionId("op-order", mode);
    if (mode === "join") agentEnsureSectionOnce(base, id, { name: "Set", nodeIds: [i2] }, A);
    const p40 = cloneDoc(base, 40), p50 = cloneDoc(base, 50);
    reorder(p40, i1, "front", U);
    const front = art(p40, i1)!.orderIndex as string;
    expect(front > (art(base, i1)!.orderIndex as string)).toBe(true);
    expect(agentEnsureSectionOnce(p50, id, { name: "Set", nodeIds: [i1] }, A)).toMatchObject({ status: mode === "create" ? "created" : "joined", added: [i1] });
    expect(art(p50, i1)!.orderIndex).toBe(art(base, i1)!.orderIndex);
    const finals = [p40, p50].map(() => "");
    for (const [k, order] of [[p40, p50], [p50, p40]].entries()) {
      const s = merged(base, order);
      expect(art(s, i1)).toMatchObject({ orderIndex: front, parentId: id });
      expect(valid(s)).toBeNull();
      finals[k] = state(s);
    }
    expect(finals[0]).toBe(finals[1]);
  });

  it.each([[10, 20], [20, 10]])("still resolves to one peer's whole membership against a concurrent move into a frame (clients %i and %i)", (ca, cb) => {
    const IMAGE: LayerSourceItem = { id: "img", kind: "image", title: "Lemon", cover: null, payload: { media: { root: "store", path: "u/a.jpg" }, width: 1600, height: 1200 } } as never;
    for (const mode of ["create", "join"] as const) {
      const base = createCanvasDoc();
      const frame = createFrame(base, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, U);
      const card = placeItem(base, { itemId: "img", itemKind: "image", x: 3000, y: 0, width: 320, height: 240 }, A);
      const id = sectionId("op-membership", mode);
      if (mode === "join") agentEnsureSectionOnce(base, id, { name: "Set", nodeIds: [placeItem(base, { itemId: "x", itemKind: "image", x: 6000, y: 0 }, A)] }, A);
      const a = cloneDoc(base, ca), b = cloneDoc(base, cb);
      applySteps(a, [planCardToLayer(a, card, frame, IMAGE)]);
      agentEnsureSectionOnce(b, id, { name: "Set", nodeIds: [card] }, A);
      const results = new Set<string>();
      for (const order of [[a, b], [b, a]]) {
        const s = cloneDoc(base, 1);
        for (const p of order) { const u = delta(p, base); expect(updateProblem(s, u, { resolveItem: (x) => (x === "img" ? IMAGE : null) })).toBeNull(); Y.applyUpdate(s, u); }
        const n = art(s, card)!;
        results.add(JSON.stringify([n.type, n.parentId]));
      }
      expect(results.size).toBe(1);
      expect([JSON.stringify(["layer", frame]), JSON.stringify(["item", id])]).toContain([...results][0]);
    }
  });
});

describe("agentEnsureSectionOnce repairs a group two peers made at once", () => {
  it("a retry, with or without node ids, refits the group to hold both peers' members, and a repeat then writes nothing", () => {
    for (const [ia, ib] of [[10, 20], [20, 10]] as const) {
      for (const retryWith of [[], "both"] as const) {
        const base = createCanvasDoc(), id = sectionId("op-split", "Set");
        const a = cloneDoc(base, ia), b = cloneDoc(base, ib);
        const left = agentPlaceItemOnce(a, slot("op-split", "a"), { ...card("a"), x: 0, y: 0 }, A).id;
        agentEnsureSectionOnce(a, id, { name: "Set", nodeIds: [left] }, A);
        const right = agentPlaceItemOnce(b, slot("op-split", "b"), { ...card("b"), x: 3000, y: 0 }, A).id;
        agentEnsureSectionOnce(b, id, { name: "Set", nodeIds: [right] }, A);
        for (const order of [[a, b], [b, a]]) {
          const s = merged(base, order);
          expect([art(s, left)!.parentId, art(s, right)!.parentId]).toEqual([id, id]);
          expect(box(s, id).width).toBe(336); // one peer's bounds won
          expect(holds(s, id, [left, right])).toBe(false);
          const peer = cloneDoc(s, 30), other = cloneDoc(s, 31);
          expect(agentEnsureSectionOnce(peer, id, { name: "Set", nodeIds: retryWith === "both" ? [left, right] : [] }, A)).toEqual({ id, status: "joined", added: [] });
          expect(box(peer, id)).toEqual(fitted(peer, id));
          expect(box(peer, id).width).toBe(3336);
          expect(holds(peer, id, [left, right])).toBe(true);
          expect(updateProblem(other, delta(peer, other))).toBeNull();
          Y.applyUpdate(other, delta(peer, other));
          expect(state(other)).toBe(state(peer));
          const n = updates(peer), sv = Y.encodeStateVector(peer);
          expect(agentEnsureSectionOnce(peer, id, { name: "Set", nodeIds: [left, right] }, A)).toEqual({ id, status: "joined", added: [] });
          expect(agentEnsureSectionOnce(peer, id, { name: "Set", nodeIds: [] }, A)).toEqual({ id, status: "joined", added: [] });
          expect(n()).toBe(0);
          expect(Y.encodeStateVector(peer)).toEqual(sv);
          expect(valid(peer)).toBeNull();
        }
      }
    }
  });

  it("covers partial placement: peers that each placed part of the operation, an id not placed yet, and a retry that finishes it", () => {
    const run = (d: Y.Doc, keys: string[], id: string) => d.transact(() => {
      const ids = keys.map((k) => agentPlaceItemOnce(d, slot("op-part", k), { ...img(k), x: Number(k.slice(1)) * 1500, y: 0 }, A).id);
      return agentEnsureSectionOnce(d, id, { name: "Spread", nodeIds: ids }, A);
    }, A);
    const all = ["i0", "i1", "i2"].map((k) => slot("op-part", k));
    for (const [ia, ib] of [[10, 20], [20, 10]] as const) {
      const finals = new Set<string>(); // both delivery orders end the same
      const base = createCanvasDoc(), id = sectionId("op-part", "Spread");
      const a = cloneDoc(base, ia), b = cloneDoc(base, ib);
      run(a, ["i0", "i1"], id);
      run(b, ["i1", "i2"], id);
      for (const order of [[a, b], [b, a]]) {
        const s = merged(base, order);
        expect(all.map((n) => art(s, n)?.parentId)).toEqual([id, id, id]);
        expect(secs(s).size).toBe(1);
        expect(holds(s, id, all)).toBe(false);
        expect(run(s, ["i0", "i1", "i2"], id)).toEqual({ id, status: "joined", added: [] });
        expect(holds(s, id, all)).toBe(true);
        expect(box(s, id)).toEqual(fitted(s, id));
        expect(valid(s)).toBeNull();
        finals.add(state(s));
      }
      expect(finals.size).toBe(1);
    }

    // An id that is not placed yet is refused before any write; once it is placed, a retry adds it.
    const doc = createCanvasDoc(), id = sectionId("op-late", "Set");
    const first = agentPlaceItemOnce(doc, slot("op-late", "a"), { ...img("a"), x: 0, y: 0 }, A).id;
    agentEnsureSectionOnce(doc, id, { name: "Set", nodeIds: [first] }, A);
    const late = slot("op-late", "b"), n = updates(doc);
    expect(() => agentEnsureSectionOnce(doc, id, { name: "Set", nodeIds: [first, late] }, A)).toThrow(/not found/);
    expect(n()).toBe(0);
    agentPlaceItemOnce(doc, late, { ...img("b"), x: 2500, y: 0 }, A);
    expect(agentEnsureSectionOnce(doc, id, { name: "Set", nodeIds: [late] }, A)).toEqual({ id, status: "joined", added: [late] });
    expect(holds(doc, id, [first, late])).toBe(true);
    expect(box(doc, id)).toEqual(fitted(doc, id));
  });

  it("leaves a group alone when auto-fit is off or the person made it larger by hand, and does not pull back a member taken out", () => {
    const doc = createCanvasDoc(), id = sectionId("op-hand", "Set");
    const [p, q] = [0, 2000].map((x, k) => agentPlaceItemOnce(doc, slot("op-hand", `k${k}`), { ...img(`k${k}`), x, y: 0 }, A).id) as [string, string];
    agentEnsureSectionOnce(doc, id, { name: "Set", nodeIds: [p, q] }, A);
    // Larger by hand: it still holds the members, so a retry writes nothing.
    setBounds(doc, id, { width: box(doc, id).width + 900, height: box(doc, id).height + 300 }, U);
    let n = updates(doc);
    expect(agentEnsureSectionOnce(doc, id, { name: "Set", nodeIds: [] }, A)).toEqual({ id, status: "joined", added: [] });
    expect(n()).toBe(0);
    // Auto-fit off: even a box that no longer holds the members is kept.
    doc.transact(() => secs(doc).get(id)!.set("autoFitEnabled", false), U);
    setBounds(doc, id, { width: 50, height: 50 }, U);
    const kept = box(doc, id);
    n = updates(doc);
    expect(agentEnsureSectionOnce(doc, id, { name: "Set", nodeIds: [p, q] }, A)).toEqual({ id, status: "joined", added: [] });
    expect(n()).toBe(0);
    expect(box(doc, id)).toEqual(kept);
    // Auto-fit on again, a member taken out by the person stays out, and the group fits what is left.
    doc.transact(() => secs(doc).get(id)!.set("autoFitEnabled", true), U);
    setGroup(doc, [p], null, U);
    expect(agentEnsureSectionOnce(doc, id, { name: "Set", nodeIds: [] }, A)).toEqual({ id, status: "joined", added: [] });
    expect(art(doc, p)?.parentId).toBeNull();
    expect(box(doc, id)).toEqual(fitted(doc, id));
    expect(holds(doc, id, [q])).toBe(true);
  });
});

describe("deletedNode", () => {
  it("tells a slot the person deleted from one never filled, also after a reload, until the node is put back", () => {
    const doc = createCanvasDoc(), s1 = slot("op-del", "a"), never = slot("op-del", "never");
    agentPlaceItemOnce(doc, s1, { ...img("a"), x: 0, y: 0 }, A);
    expect(deletedNode(doc, s1)).toBe(false);
    expect(deletedNode(doc, never)).toBe(false);
    expect(deletedNode(doc, 42)).toBe(false);
    const inv = removeNodesAutonomously(doc, [s1], A, { ownerAutonomy: true }).inverse;
    expect(deletedNode(doc, s1)).toBe(true);
    const later = createCanvasDoc();
    Y.applyUpdate(later, Y.encodeStateAsUpdate(doc));
    expect(deletedNode(later, s1)).toBe(true);
    expect(deletedNode(later, never)).toBe(false);
    expect(restoreRemovedNodes(later, inv, "server").status).toBe("restored");
    expect(deletedNode(later, s1)).toBe(false);
    remove(later, [s1], U);
    expect(deletedNode(later, s1)).toBe(true);
  });
});
