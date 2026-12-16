/** placeItemOnce: one node per stable id, across retries and across two peers that write at once. */
import { expect, it } from "vitest";
import * as Y from "yjs";
import { createCanvasDoc, hasNode, listItemNodes, LOCAL, placeItemFree, placeItemOnce, slotNodeId } from "../src/index.ts";

const input = { itemId: "syn-1", itemKind: "image" as const, x: 0, y: 0 };

it("writes once; a second call with the same id writes nothing", () => {
  const doc = createCanvasDoc();
  const id = slotNodeId("syn-op", "syn-1");
  expect(placeItemOnce(doc, id, input, LOCAL)).toEqual({ id, written: true });
  expect(placeItemOnce(doc, id, { ...input, x: 900 }, LOCAL)).toEqual({ id, written: false });
  expect(listItemNodes(doc)).toHaveLength(1);
  expect(hasNode(doc, id)).toBe(true);
});

it("two peers that write the same id at once converge on one node", () => {
  const a = createCanvasDoc();
  const b = createCanvasDoc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const id = slotNodeId("syn-op", "syn-1");
  placeItemOnce(a, id, input, LOCAL);
  placeItemOnce(b, id, { ...input, x: 500 }, LOCAL);
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  expect(listItemNodes(a)).toHaveLength(1);
  expect(listItemNodes(b)).toEqual(listItemNodes(a));
});

it("finds a free spot like placeItemFree and refuses a bad id", () => {
  const doc = createCanvasDoc();
  placeItemFree(doc, input, LOCAL);
  placeItemOnce(doc, "syn-node-2", input, LOCAL);
  const [n1, n2] = listItemNodes(doc);
  expect(n1!.left === n2!.left && n1!.top === n2!.top).toBe(false);
  expect(() => placeItemOnce(doc, "bad id!", input, LOCAL)).toThrow(/bad node id/);
});
