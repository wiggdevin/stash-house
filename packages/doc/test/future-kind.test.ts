/**
 * Forward compatibility (W3 cards slice 1): a release that does not know a node type must keep working on a document
 * that holds one. Every reader that walks all of `artboards` runs here over an entry of an unknown type.
 */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  LOCAL,
  copyNodes,
  createCanvasDoc,
  createSection,
  duplicate,
  findFreeCentre,
  listFrames,
  listItemNodes,
  moveBy,
  obstacles,
  ops,
  paste,
  remove,
  reorder,
  topLevel,
  updateProblem,
} from "../src/index.ts";

const FUTURE = {
  id: "fx1", type: "future-kind", name: "From a later release", orderIndex: "a0", parentId: null,
  left: 0, top: 0, width: 200, height: 120, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, extra: { nested: [1, 2] },
};

function withFuture(): Y.Doc {
  const doc = createCanvasDoc();
  const m = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(FUTURE)) m.set(k, v);
  doc.getMap("artboards").set(FUTURE.id, m);
  return doc;
}

describe("a node type this release does not know", () => {
  it("does not break reads, placement, reorder, sections, copy or delete", () => {
    const doc = withFuture();
    const item = ops.placeItem(doc, { itemId: "i1", itemKind: "image", x: 400, y: 0, cache: { title: "Img", width: 100, height: 100 } }, LOCAL);
    expect(listItemNodes(doc).map((n) => n.id)).toEqual([item]);
    expect(listFrames(doc)).toEqual([]);
    expect(obstacles(doc).map((b) => b.id)).toContain("fx1");
    expect(() => findFreeCentre(doc, { near: { x: 0, y: 0 }, width: 100, height: 100 })).not.toThrow();
    expect(topLevel(doc).length).toBe(2);
    // reorder of a known node passes over the unknown one; reorder of the unknown node itself is refused, not a crash.
    expect(() => reorder(doc, item, "back", LOCAL)).not.toThrow();
    expect(() => reorder(doc, "fx1", "front", LOCAL)).toThrow();
    const sec = createSection(doc, { left: 0, top: 0, width: 2000, height: 2000, name: "S" }, LOCAL);
    expect(() => moveBy(doc, [sec], 10, 10, LOCAL)).not.toThrow();
    expect(() => duplicate(doc, ["fx1"], LOCAL)).not.toThrow();
    expect(() => paste(doc, copyNodes(doc, ["fx1", item]), 30, 30, LOCAL)).not.toThrow();
    remove(doc, ["fx1"], LOCAL);
    expect(doc.getMap("artboards").has("fx1")).toBe(false);
  });

  it("the sync check refuses only updates that touch the unknown node", () => {
    const server = withFuture();
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    const sv = Y.encodeStateVector(peer);
    ops.placeItem(peer, { itemId: "i1", itemKind: "image", x: 400, y: 0, cache: { title: "Img", width: 100, height: 100 } }, LOCAL);
    expect(updateProblem(server, Y.encodeStateAsUpdate(peer, sv))).toBeNull();
    const sv2 = Y.encodeStateVector(peer);
    (peer.getMap("artboards").get("fx1") as Y.Map<unknown>).set("left", 50);
    expect(updateProblem(server, Y.encodeStateAsUpdate(peer, sv2))).toMatch(/unknown node type/);
  });
});
