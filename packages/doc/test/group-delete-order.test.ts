import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  createCanvasDoc, createFrame, groupNodes, placeItem, planCardToLayer, remove, removeNodesAutonomously, reorder, updateProblem,
  type LayerSourceItem,
} from "../src/index.ts";
import { applySteps, art, cloneDoc, delta, U } from "./helpers.ts";

const IMAGE: LayerSourceItem = { id: "img", kind: "image", title: "Lemon", cover: null, payload: { media: { root: "store", path: "u/a.jpg" }, width: 1600, height: 1200 } } as never;
const resolveItem = (id: string) => (id === "img" ? IMAGE : null);
const deletions = {
  remove: (d: Y.Doc, g: string) => remove(d, [g], U),
  removeNodesAutonomously: (d: Y.Doc, g: string) => void removeNodesAutonomously(d, [g], "agent:owner", { ownerAutonomy: true }),
};

describe("deleting a group lets its members go without rewriting their order keys", () => {
  it.each(Object.keys(deletions) as (keyof typeof deletions)[])("%s: client 40 brings a member to front while client 50 deletes the group, in both orders", (how) => {
    const base = createCanvasDoc();
    const [m, n] = [0, 900, 1800].map((x, k) => placeItem(base, { itemId: `i${k}`, itemKind: "image", x, y: 0 }, U)) as [string, string, string];
    const g = groupNodes(base, [m, n], "G", U);
    const p40 = cloneDoc(base, 40), p50 = cloneDoc(base, 50);
    reorder(p40, m, "front", U);
    const front = art(p40, m)!.orderIndex;
    deletions[how](p50, g);
    expect(art(p50, m)).toMatchObject({ parentId: null, orderIndex: art(base, m)!.orderIndex });
    for (const order of [[p40, p50], [p50, p40]]) {
      const s = cloneDoc(base, 1);
      for (const p of order) { const u = delta(p, base); expect(updateProblem(s, u)).toBeNull(); Y.applyUpdate(s, u); }
      expect(art(s, m)).toMatchObject({ orderIndex: front, parentId: null, type: "item" });
      expect(art(s, n)).toMatchObject({ parentId: null });
    }
  });

  it.each([[40, 50], [50, 40]])("still resolves to one peer's whole membership against a concurrent move into a frame (move on %i, delete on %i)", (moveOn, deleteOn) => {
    const base = createCanvasDoc();
    const frame = createFrame(base, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, U);
    const card = placeItem(base, { itemId: "img", itemKind: "image", x: 4000, y: 0, width: 320, height: 240 }, U);
    const g = groupNodes(base, [card], "G", U);
    const mover = cloneDoc(base, moveOn), deleter = cloneDoc(base, deleteOn);
    applySteps(mover, [planCardToLayer(mover, card, frame, IMAGE)]);
    remove(deleter, [g], U);
    const ends = new Set<string>();
    for (const order of [[mover, deleter], [deleter, mover]]) {
      const s = cloneDoc(base, 1);
      for (const p of order) { const u = delta(p, base); expect(updateProblem(s, u, { resolveItem })).toBeNull(); Y.applyUpdate(s, u); }
      const c = art(s, card)!;
      expect([JSON.stringify(["layer", frame]), JSON.stringify(["item", null])]).toContain(JSON.stringify([c.type, c.parentId ?? null]));
      expect(updateProblem(createCanvasDoc(), Y.encodeStateAsUpdate(s), { resolveItem })).toBeNull();
      ends.add(JSON.stringify([c.type, c.parentId ?? null, c.orderIndex]));
    }
    expect(ends.size).toBe(1);
  });
});
