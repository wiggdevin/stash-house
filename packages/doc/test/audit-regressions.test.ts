import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addCard, addCardRow, addText, captureNodes, createCanvasDoc, createFrame, duplicate, groupNodes,
  nodeEditInverse, ops, revertNodeEdit, setCardRow, setLocked, setPages, SERVER, type NodeEditInverse, type OpOrigin,
} from "../src/index.ts";

const A: OpOrigin = "agent:audit", U = "local-user" as const;
const getNode = (d: Y.Doc, id: string) =>
  ((d.getMap("artboards").get(id) ?? d.getMap("sections").get(id)) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, unknown> | undefined;

function record(d: Y.Doc, write: () => unknown): NodeEditInverse {
  const before = captureNodes(d);
  write();
  return JSON.parse(JSON.stringify(nodeEditInverse(before, captureNodes(d))!)) as NodeEditInverse;
}

describe("doc audit regressions", () => {
  it("C2: frame move undo does not throw when a locked child was added after the move", () => {
    const d = createCanvasDoc();
    const frame = createFrame(d, { makeType: "ad", x: 0, y: 0, width: 800, height: 600 }, U);
    const inverse = record(d, () => ops.moveNodes(d, [frame], 100, 0, A));
    const added = addText(d, { frameId: frame, text: "Locked", x: 20, y: 20, width: 120, height: 40 }, U);
    setLocked(d, [added], true, U);
    expect(() => revertNodeEdit(d, inverse, SERVER)).not.toThrow();
    expect(getNode(d, added)).toMatchObject({ locked: true, text: "Locked" });
  });

  it("C4: generic undo skips deleting an added checklist card whose nested row was edited", () => {
    const d = createCanvasDoc();
    let cardId = "";
    const inverse = record(d, () => {
      cardId = addCard(d, { cardKind: "checklist", x: 0, y: 0, title: "Tasks", rows: [{ text: "One" }] }, A);
    });
    const rowId = addCardRow(d, cardId, { text: "Two" }, U);
    setCardRow(d, cardId, rowId, { done: true }, U);
    const out = revertNodeEdit(d, inverse, SERVER);
    expect(out.removed).toEqual([]);
    expect(out.skipped).toContainEqual({ id: cardId, keys: [], why: "changed" });
    expect(getNode(d, cardId)).toBeDefined();
  });

  it("C5: concurrent setPages reorders converge without duplicate page indices", () => {
    const base = createCanvasDoc();
    const makeId = `m_${"1".repeat(32)}`;
    const f1 = createFrame(base, { makeType: "storyboard", makeId, x: 0, y: 0, width: 800, height: 600 }, U);
    const f2 = createFrame(base, { makeType: "storyboard", makeId, x: 900, y: 0, width: 800, height: 600 }, U);
    const f3 = createFrame(base, { makeType: "storyboard", makeId, x: 1800, y: 0, width: 800, height: 600 }, U);
    setPages(base, [f1, f2, f3], U);

    const p1 = new Y.Doc(), p2 = new Y.Doc();
    const init = Y.encodeStateAsUpdate(base);
    Y.applyUpdate(p1, init);
    Y.applyUpdate(p2, init);

    setPages(p1, [f2, f1, f3], U);
    setPages(p2, [f3, f2, f1], U);
    const u1 = Y.encodeStateAsUpdate(p1), u2 = Y.encodeStateAsUpdate(p2);
    Y.applyUpdate(p1, u2);
    Y.applyUpdate(p2, u1);

    const pages1 = [f1, f2, f3].map((id) => getNode(p1, id)?.page as number).sort((a, b) => a - b);
    const pages2 = [f1, f2, f3].map((id) => getNode(p2, id)?.page as number).sort((a, b) => a - b);
    expect(pages1).toEqual([0, 1, 2]);
    expect(pages2).toEqual([0, 1, 2]);
  });

  it("C6: duplicating a group copies recursively attached descendants and remaps parentIds", () => {
    const d = createCanvasDoc();
    const cache = { title: "Poster", colors: [], aspect: 1, cover: null };
    const root = ops.placeItem(d, { itemId: "it_1", itemKind: "image", x: 0, y: 0, cache }, U);
    const child = ops.placeItem(d, { itemId: "it_1", itemKind: "image", x: 20, y: 20, cache, parentId: root, part: "a" }, U);
    const grand = ops.placeItem(d, { itemId: "it_1", itemKind: "image", x: 40, y: 40, cache, parentId: child, part: "b" }, U);
    const groupId = groupNodes(d, [root], "G", U);

    const copied = duplicate(d, [groupId], U);
    expect(copied).toHaveLength(1);
    const items = ops.listItemNodes(d);
    expect(items).toHaveLength(6);
    const origIds = new Set([root, child, grand]);
    const clones = items.filter((n) => !origIds.has(n.id));
    expect(clones).toHaveLength(3);
    const cloneRoot = clones.find((n) => n.part === null)!;
    const cloneChild = clones.find((n) => n.part === "a")!;
    const cloneGrand = clones.find((n) => n.part === "b")!;
    expect(cloneChild.parentId).toBe(cloneRoot.id);
    expect(cloneGrand.parentId).toBe(cloneChild.id);
  });
});
