import { expect, it } from "vitest";
import * as Y from "yjs";
import { copyNodes, createCanvasDoc, duplicate, LOCAL, ops, paste, root, SERVER, updateProblem } from "../src";

it.each(["duplicating", "pasting"])("refuses a legacy body before %s any selected node", (action) => {
  const doc = createCanvasDoc();
  const first = ops.placeItem(doc, { itemId: "plain", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const id = ops.placeItem(doc, { itemId: "legacy", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const guid = "12345678-1234-1234-1234-123456789abc";
  const item = root(doc, "artboards").get(id) as Y.Map<unknown>;
  doc.transact(() => item.set("subdocGuid", guid), SERVER);
  const before = new Y.Doc();
  Y.applyUpdate(before, Y.encodeStateAsUpdate(doc));

  const ids = [first, id];
  const clip = copyNodes(doc, ids);
  const copy = action === "duplicating" ? () => duplicate(doc, ids, LOCAL) : () => paste(doc, clip, 50, 50, LOCAL);
  expect(copy).toThrow(/legacy body/);
  const delta = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(before));
  expect(updateProblem(before, delta, { subdocExists: (g) => g === guid })).toBeNull();
  expect(Y.encodeStateVector(doc)).toEqual(Y.encodeStateVector(before));
});
