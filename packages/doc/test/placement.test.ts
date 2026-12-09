import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { createCanvasDoc, createSection, findFreeCentre, LOCAL, ops, PLACEMENT_GAP, placedSize, placeItemFree } from "../src/index.ts";

type Rect = { left: number; top: number; right: number; bottom: number };

const rects = (doc: Y.Doc): (Rect & { id: string })[] =>
  ops.listItemNodes(doc).map((n) => ({
    id: n.id,
    left: n.left - (n.width * n.scaleX) / 2,
    top: n.top - (n.height * n.scaleY) / 2,
    right: n.left + (n.width * n.scaleX) / 2,
    bottom: n.top + (n.height * n.scaleY) / 2,
  }));
const overlaps = (a: Rect, b: Rect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** No placed node (id in `placed`) overlaps any other node. Fixed nodes may overlap each other. */
function expectNoOverlap(doc: Y.Doc, placed: string[], grow = 0) {
  const rs = rects(doc);
  const g = (r: Rect): Rect => ({ left: r.left - grow, top: r.top - grow, right: r.right + grow, bottom: r.bottom + grow });
  for (const a of rs.filter((r) => placed.includes(r.id)))
    for (const b of rs) if (a.id !== b.id) expect(overlaps(g(a), g(b)), `${a.id} overlaps ${b.id}`).toBe(false);
}

const at = (doc: Y.Doc, x: number, y: number, width = 256, height = 320) =>
  ops.placeItem(doc, { itemId: `i-${x}-${y}`, itemKind: "image", x, y, width, height, cache: { title: "fixed" } }, LOCAL);

describe("free placement on a crowded canvas (audit #75)", () => {
  it("answers fast and without overlap with thousands of nodes", () => {
    const doc = createCanvasDoc();
    for (let i = 0; i < 1500; i++) at(doc, (i % 40) * 300, Math.floor(i / 40) * 360);
    const t0 = Date.now();
    const c = findFreeCentre(doc, { near: { x: 0, y: 0 }, width: 256, height: 320 });
    expect(Date.now() - t0).toBeLessThan(3000);
    const id = ops.placeItem(doc, { itemId: "n", itemKind: "image", x: c.x, y: c.y, width: 256, height: 320, cache: { title: "n" } }, LOCAL);
    expectNoOverlap(doc, [id]);
    // Building 1500 nodes dominates the time and slows under a parallel full run; the search itself is timed above.
  }, 30_000);
});

describe("free placement", () => {
  it("keeps the requested spot when nothing is there", () => {
    const doc = createCanvasDoc();
    at(doc, 2000, 2000);
    expect(findFreeCentre(doc, { near: { x: 0, y: 0 }, width: 100, height: 100 })).toEqual({ x: 0, y: 0 });
  });

  it("never overlaps a node whose centre is outside the new box (the old centre-point test missed this)", () => {
    const doc = createCanvasDoc();
    // The centre (0,0) is not inside this node, but a 256x320 box at (0,0) would overlap its left edge.
    at(doc, 200, 0, 256, 320);
    const id = placeItemFree(doc, { itemId: "new", itemKind: "image", x: 0, y: 0, width: 256, height: 320, cache: { title: "new" } }, LOCAL);
    expectNoOverlap(doc, [id]);
    const n = ops.listItemNodes(doc).find((x) => x.id === id)!;
    expect(n.left !== 0 || n.top !== 0).toBe(true);
  });

  it("places 40 cards of mixed sizes into a staggered cluster with no overlap and at least the gap between them", () => {
    const doc = createCanvasDoc();
    at(doc, 0, 0, 300, 200);
    at(doc, 150, 120, 256, 320);
    at(doc, -260, 60, 180, 400);
    at(doc, 40, -300, 400, 250);
    const sizes = [
      [256, 320],
      [320, 180],
      [120, 120],
      [400, 300],
      [200, 500],
    ] as const;
    const placed: string[] = [];
    for (let i = 0; i < 40; i++) {
      const [width, height] = sizes[i % sizes.length]!;
      placed.push(placeItemFree(doc, { itemId: `p${i}`, itemKind: "image", x: (i % 3) * 30, y: (i % 2) * 40, width, height, cache: { title: `p${i}` } }, LOCAL));
    }
    expect(ops.listItemNodes(doc)).toHaveLength(44);
    expectNoOverlap(doc, placed);
    // And at least the gap apart: grow every box by just under gap/2 per side; still no overlap.
    expectNoOverlap(doc, placed, PLACEMENT_GAP / 2 - 0.001);
  });

  it("also avoids sections and exploded parts, and picks the nearest free spot", () => {
    const doc = createCanvasDoc();
    // Section left/top are its centre: it spans -300..300 x -200..200.
    createSection(doc, { left: 0, top: 0, width: 600, height: 400 }, LOCAL);
    // Nearest free centre for a 100x100 box asked at (0,150): just below the section, gap included.
    expect(findFreeCentre(doc, { near: { x: 0, y: 150 }, width: 100, height: 100 })).toEqual({ x: 0, y: 200 + PLACEMENT_GAP + 50 });
  });

  it("sizes the node as placeItem does", () => {
    expect(placedSize({ cache: { width: 1600, height: 1000 } })).toEqual({ width: 320, height: 200 });
    expect(placedSize({ width: 5, height: 900 })).toEqual({ width: 16, height: 900 });
  });
});
