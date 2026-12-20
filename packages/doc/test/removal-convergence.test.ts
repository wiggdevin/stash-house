import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  createCanvasDoc, groupNodes, moveBy, parseNodeRemovalInverse, placeItem, remove, removeNodesAutonomously,
  restoreRemovedNodes, setGroup, updateProblem, type NodeRemovalInverse,
} from "../src/index.ts";
import { art, arts, cloneDoc, delta, secs, sync, U, valid } from "./helpers.ts";

const A = "agent:owner" as const;
const S = "server" as const;
const own = { ownerAutonomy: true } as const;
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);
const nodesOf = (d: Y.Doc) => canon({ artboards: arts(d).toJSON(), sections: secs(d).toJSON() });
const stored = (inv: NodeRemovalInverse) => parseNodeRemovalInverse(JSON.parse(JSON.stringify(inv)));

function base() {
  const doc = createCanvasDoc();
  const m1 = placeItem(doc, { itemId: "m1", itemKind: "image", x: 0, y: 0 }, U);
  const m2 = placeItem(doc, { itemId: "m2", itemKind: "image", x: 400, y: 0 }, U);
  const group = groupNodes(doc, [m1, m2], "Hero", U);
  const k1 = placeItem(doc, { itemId: "k1", itemKind: "image", x: 0, y: 3000 }, U);
  const k2 = placeItem(doc, { itemId: "k2", itemKind: "image", x: 600, y: 3000 }, U);
  const stay = groupNodes(doc, [k1, k2], "Stays", U);
  const other = placeItem(doc, { itemId: "o1", itemKind: "image", x: 9000, y: 0 }, U);
  return { doc, m1, m2, group, k1, k2, stay, other };
}
/** Two peers on one canvas; the first removes a group and one member of another group and both see it. */
function removedOnBoth() {
  const b = base(), was = nodesOf(b.doc);
  const left = cloneDoc(b.doc, 10), right = cloneDoc(b.doc, 20);
  const out = removeNodesAutonomously(left, [b.group, b.k2], A, own);
  sync(left, right);
  expect(nodesOf(left)).toBe(nodesOf(right));
  return { ...b, was, left, right, inverse: JSON.stringify(out.inverse) };
}

describe("node removal and restore converge across two documents", () => {
  it("a restore on the other peer, from the stored inverse, brings both back to the pre-removal state", () => {
    const t = removedOnBoth();
    const before = cloneDoc(t.right, 30);
    expect(restoreRemovedNodes(t.right, parseNodeRemovalInverse(JSON.parse(t.inverse)), S).status).toBe("restored");
    expect(updateProblem(before, delta(t.right, before))).toBeNull();
    sync(t.right, t.left);
    expect(nodesOf(t.left)).toBe(t.was);
    expect(nodesOf(t.right)).toBe(t.was);
    expect(valid(t.left)).toBeNull();
    expect(restoreRemovedNodes(t.left, parseNodeRemovalInverse(JSON.parse(t.inverse)), S).status).toBe("already-restored");
  });

  it("two peers restoring at the same time converge to one copy of each node in every order", () => {
    const t = removedOnBoth();
    const finals: string[] = [];
    for (const [ia, ib] of [[40, 50], [50, 40]] as const) {
      const a = cloneDoc(t.left, ia), b = cloneDoc(t.left, ib);
      expect(restoreRemovedNodes(a, parseNodeRemovalInverse(JSON.parse(t.inverse)), S).status).toBe("restored");
      expect(restoreRemovedNodes(b, parseNodeRemovalInverse(JSON.parse(t.inverse)), A).status).toBe("restored");
      const ua = delta(a, t.left), ub = delta(b, t.left);
      for (const order of [[ua, ub], [ub, ua]]) {
        const s = cloneDoc(t.left, 1);
        for (const u of order) { expect(updateProblem(s, u)).toBeNull(); Y.applyUpdate(s, u); }
        expect(nodesOf(s)).toBe(t.was);
        expect(valid(s)).toBeNull();
        finals.push(nodesOf(s));
      }
      sync(a, b);
      expect(nodesOf(a)).toBe(nodesOf(b));
    }
    expect(new Set(finals).size).toBe(1);
  });

  it("a restore and an unrelated edit made at the same time both survive", () => {
    const t = removedOnBoth();
    expect(restoreRemovedNodes(t.left, stored(JSON.parse(t.inverse)), S).status).toBe("restored");
    moveBy(t.right, [t.other], 100, 50, U);
    const added = placeItem(t.right, { itemId: "n1", itemKind: "image", x: 20000, y: 0 }, U);
    sync(t.left, t.right);
    expect(nodesOf(t.left)).toBe(nodesOf(t.right));
    expect(art(t.left, t.other)).toMatchObject({ left: 9100, top: 50 });
    expect(art(t.left, added)).toBeDefined();
    for (const id of [t.m1, t.m2]) expect(art(t.left, id)?.parentId).toBe(t.group);
    expect(art(t.left, t.k2)?.parentId).toBe(t.stay);
    expect(valid(t.left)).toBeNull();
  });

  it("a restore that races a delete of its parent group converges the same way on both peers", () => {
    const t = removedOnBoth();
    expect(restoreRemovedNodes(t.left, stored(JSON.parse(t.inverse)), S).status).toBe("restored");
    remove(t.right, [t.stay], U);
    const ul = delta(t.left, t.right), ur = delta(t.right, t.left);
    sync(t.left, t.right);
    expect(nodesOf(t.left)).toBe(nodesOf(t.right));
    expect(secs(t.left).has(t.stay)).toBe(false);
    expect(valid(t.left)).toBeNull();
    expect(ul.length + ur.length).toBeGreaterThan(0);
  });

  it("a later regroup seen through sync makes the restore refuse, writing nothing on either peer", () => {
    const t = removedOnBoth();
    setGroup(t.right, [t.m1], t.stay, U);
    sync(t.right, t.left);
    const sv = Buffer.from(Y.encodeStateVector(t.left)).toString("hex");
    const res = restoreRemovedNodes(t.left, stored(JSON.parse(t.inverse)), S);
    expect(res.status).toBe("refused");
    if (res.status === "refused") expect(res.conflicts.map((x) => `${x.code}:${x.id}`).sort()).toEqual([`group-changed:${t.stay}`, `member-moved:${t.m1}`].sort());
    expect(Buffer.from(Y.encodeStateVector(t.left)).toString("hex")).toBe(sv);
    sync(t.left, t.right);
    expect(nodesOf(t.left)).toBe(nodesOf(t.right));
    expect(secs(t.right).has(t.group)).toBe(false);
  });
});
