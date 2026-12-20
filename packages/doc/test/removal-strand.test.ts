import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  agentPlaceItem, createCanvasDoc, explode, groupNodes, parseNodeRemovalInverse, placeItem, previewRestoreRemovedNodes,
  removeNodesAutonomously, removeOwnNodes, restoreRemovedNodes, setLocked, strandedByRemoval, updateProblem,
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
const KIT = { itemId: "kit-1", itemKind: "brand-guideline" as const, parts: ["palette", "pages[0]"] };

/** Restores, then a repeat on the reloaded canvas writes nothing. */
function restoresThenRepeats(doc: Y.Doc, inv: NodeRemovalInverse) {
  expect(restoreRemovedNodes(doc, inv, S).status).toBe("restored");
  expect(valid(doc)).toBeNull();
  const again = reload(doc), n = updates(again);
  expect(previewRestoreRemovedNodes(again, inv)).toEqual({ status: "already-restored" });
  expect(restoreRemovedNodes(again, inv, S)).toEqual({ status: "already-restored", restored: [], reparented: [] });
  expect(n()).toBe(0);
}

describe("Astra 8145039 #2: an agent removal never strands a node", () => {
  /** Agent-owned image P holding a whole kit C (not a part) with C's own attached parts. */
  function nested() {
    const doc = createCanvasDoc();
    const p = agentPlaceItem(doc, { itemId: "p", itemKind: "image", x: 0, y: 0 }, A);
    const c = placeItem(doc, { ...KIT, x: 600, y: 0, parentId: p }, A);
    const cParts = explode(doc, c, A);
    expect(cParts).toHaveLength(2);
    expect(art(doc, c)).toMatchObject({ parentId: p, part: null });
    expect(valid(doc)).toBeNull();
    return { doc, p, c, cParts };
  }

  it("refuses an image that holds a whole image, before any write, through both agent removals", () => {
    const t = nested();
    expect(strandedByRemoval(t.doc, [t.p])).toEqual([{ id: t.p, stranded: [t.c] }]);
    const was = nodesOf(t.doc), n = updates(t.doc);
    const out = removeNodesAutonomously(t.doc, [t.p], A, own);
    expect(out).toMatchObject({ removed: [], refused: [t.p], cascaded: [], snapshots: [] });
    expect(out.inverse).toMatchObject({ removed: [], nodes: [], unparented: [], containers: [] });
    expect(removeOwnNodes(t.doc, [t.p], A)).toEqual({ removed: [], refused: [t.p], cascaded: [] });
    expect(n()).toBe(0);
    expect(nodesOf(t.doc)).toBe(was);
    expect(restoreRemovedNodes(t.doc, out.inverse, S)).toEqual({ status: "already-restored", restored: [], reparented: [] });
  });

  it("removes the image with the whole image and its attached parts when both are listed, and restores them exactly", () => {
    const t = nested();
    const was = nodesOf(t.doc), before = cloneDoc(t.doc, 9);
    expect(strandedByRemoval(t.doc, [t.p, t.c])).toEqual([]);
    const out = removeNodesAutonomously(t.doc, [t.p, t.c], A, own);
    expect(out.removed).toEqual([t.p, t.c]);
    expect([...out.cascaded].sort()).toEqual([...t.cParts].sort());
    expect(updateProblem(before, delta(t.doc, before))).toBeNull();
    const r = reload(t.doc);
    restoresThenRepeats(r, json(out.inverse));
    expect(nodesOf(r)).toBe(was);
  });

  it("refuses a node holding something attached to its attached part, and names what each id strands", () => {
    const doc = createCanvasDoc();
    const kit = agentPlaceItem(doc, { ...KIT, x: 0, y: 0 }, A);
    const [part] = explode(doc, kit, A) as [string];
    const under = placeItem(doc, { itemId: "u", itemKind: "image", x: 900, y: 900, parentId: part }, A);
    const loose = agentPlaceItem(doc, { itemId: "l", itemKind: "image", x: 3000, y: 0 }, A);
    expect(valid(doc)).toBeNull();
    expect(strandedByRemoval(doc, [kit, loose])).toEqual([{ id: kit, stranded: [under] }]);
    const out = removeNodesAutonomously(doc, [kit, loose], A, own);
    expect(out).toMatchObject({ removed: [loose], refused: [kit] });
    expect(art(doc, kit)).toBeDefined();
    expect(art(doc, under)!.parentId).toBe(part);
    expect(valid(doc)).toBeNull();
  });

  it("refuses an image whose whole-image child was itself refused, and never counts a group's members as stranded", () => {
    const doc = createCanvasDoc();
    const p = agentPlaceItem(doc, { itemId: "p", itemKind: "image", x: 0, y: 0 }, A);
    const c = placeItem(doc, { itemId: "c", itemKind: "image", x: 600, y: 0, parentId: p }, U);
    setLocked(doc, [c], true, U);
    expect(removeNodesAutonomously(doc, [p, c], A, own)).toMatchObject({ removed: [], refused: [c, p] });
    const m = placeItem(doc, { itemId: "m", itemKind: "image", x: 3000, y: 0 }, U);
    const g = groupNodes(doc, [m], "G", U);
    expect(strandedByRemoval(doc, [g])).toEqual([]);
    expect(removeNodesAutonomously(doc, [g], A, own).removed).toEqual([g]);
  });
});
