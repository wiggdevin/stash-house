/**
 * C2 review BLOCK 1: A and B detach the same attached palette before they see each other's change; after the sync B's
 * copy wins the key. Undo in A restored the attachment beside B's copy, Redo in A removed it again, and Undo in B then
 * removed the surviving copy: attached/detached counts [1,1] -> [0,1] -> [0,0], the part lost. The undo guard
 * (membershipUndoProblem) now refuses an undo or redo of a detach that would leave the part neither attached nor
 * detached, or whose copy a peer owns; a refused command changes nothing.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createCanvasDoc, createUndoManager, LOCAL, membershipUndoProblem, ops, partsOf } from "../src/index.ts";

const kit = { itemId: "sample-kit", itemKind: "design-kit" as const, x: 0, y: 0, parts: ["palette"] };
const swatch = (hex: string) => ({ palette: [{ name: "Ink", hex, role: null, usage: null }] });
const pull = (to: Y.Doc, from: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), "peer");
const sync = (a: Y.Doc, b: Y.Doc) => {
  pull(b, a);
  pull(a, b);
};
const resolveItem = (id: string) => ({ id, kind: "design-kit" as const });

/** Undo or redo through the guard, as the host does: refused steps change nothing. */
const step = (doc: Y.Doc, um: Y.UndoManager, dir: "undo" | "redo") => {
  const problem = membershipUndoProblem(doc, um, dir, { resolveItem });
  if (!problem) (dir === "undo" ? um.undo() : um.redo());
  return problem;
};

describe("undo and redo after two tabs detached one part at once", () => {
  it.each([
    [1, 2],
    [2, 1],
  ])("never lose the part (A=%i, B=%i)", (ca, cb) => {
    const a = createCanvasDoc();
    a.clientID = ca;
    const parent = ops.placeItem(a, kit, LOCAL);
    const [part] = ops.explode(a, parent, LOCAL);
    const b = new Y.Doc();
    b.clientID = cb;
    pull(b, a);
    const ua = createUndoManager(a, LOCAL);
    const ub = createUndoManager(b, LOCAL);
    ops.detach(a, part!, LOCAL, swatch("#111111"));
    ops.detach(b, part!, LOCAL, swatch("#222222"));
    sync(a, b);
    const count = (d: Y.Doc) => [partsOf(d, parent).length, ops.listItemNodes(d).filter((n) => n.detachedFrom).length] as const;
    // After all tabs sync, the part is one attached part or at least one detached copy.
    const holds = () => {
      sync(a, b);
      for (const d of [a, b]) {
        const [attached, copies] = count(d);
        expect(attached === 1 ? copies === 0 : attached === 0 && copies >= 1, `attached=${attached} copies=${copies}`).toBe(true);
      }
    };
    holds();
    // The tab whose copy lost the key: its undo is partial (the copy is the peer's), so it is refused.
    const loser = count(a)[1] && (a.getMap("artboards").get(ops.listItemNodes(a).find((n) => n.detachedFrom)!.id) as unknown as { _item: { id: { client: number } } })._item.id.client === ca ? b : a;
    const [lu, wu, w] = loser === a ? [ua, ub, b] : [ub, ua, a];
    expect(step(loser, lu, "undo")).toMatch(/someone else detached this part/);
    holds();
    step(loser, lu, "redo");
    holds();
    // The winner's undo takes its own detach back whole: the part is attached again, no copy.
    expect(step(w, wu, "undo")).toBeNull();
    holds();
    expect(count(a)).toEqual([1, 0]);
    step(w, wu, "redo");
    holds();
    expect(count(a)).toEqual([0, 1]);
  });

  it("the reviewer's order: loser undo, loser redo, winner undo never ends with nothing", () => {
    const a = createCanvasDoc();
    a.clientID = 1;
    const parent = ops.placeItem(a, kit, LOCAL);
    const [part] = ops.explode(a, parent, LOCAL);
    const b = new Y.Doc();
    b.clientID = 2;
    pull(b, a);
    const ua = createUndoManager(a, LOCAL);
    const ub = createUndoManager(b, LOCAL);
    ops.detach(a, part!, LOCAL, swatch("#111111"));
    ops.detach(b, part!, LOCAL, swatch("#222222"));
    sync(a, b);
    const total = (d: Y.Doc) => partsOf(d, parent).length + ops.listItemNodes(d).filter((n) => n.detachedFrom).length;
    for (const [d, um, dir] of [[a, ua, "undo"], [a, ua, "redo"], [b, ub, "undo"]] as const) {
      step(d, um, dir);
      sync(a, b);
      expect(total(a)).toBeGreaterThan(0);
      expect(total(b)).toBeGreaterThan(0);
    }
  });

  it("a plain detach in one tab still undoes and redoes", () => {
    const doc = createCanvasDoc();
    const parent = ops.placeItem(doc, kit, LOCAL);
    const [part] = ops.explode(doc, parent, LOCAL);
    const um = createUndoManager(doc, LOCAL);
    ops.detach(doc, part!, LOCAL, swatch("#111111"));
    expect(step(doc, um, "undo")).toBeNull();
    expect(partsOf(doc, parent)).toHaveLength(1);
    expect(step(doc, um, "redo")).toBeNull();
    expect(partsOf(doc, parent)).toHaveLength(0);
    // A deliberate delete of the copy, undone and redone, is not a detach step: never refused.
    const copy = ops.listItemNodes(doc).find((n) => n.detachedFrom)!.id;
    um.stopCapturing();
    ops.deleteNodes(doc, [copy], LOCAL);
    expect(step(doc, um, "undo")).toBeNull();
    expect(step(doc, um, "redo")).toBeNull();
    expect(ops.listItemNodes(doc)).toHaveLength(1);
  });
});
