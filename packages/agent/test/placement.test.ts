import { createCanvasDoc, obstacles, ops } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { bandOf, placeInBand } from "../src/placement";

const band = { x: 0, y: 0, width: 1000, height: 600 };
const size = { width: 200, height: 200 };
const inside = (c: { x: number; y: number }, b = band) =>
  c.x - size.width / 2 >= b.x && c.x + size.width / 2 <= b.x + b.width && c.y - size.height / 2 >= b.y && c.y + size.height / 2 <= b.y + b.height;
const clear = (doc: ReturnType<typeof createCanvasDoc>, c: { x: number; y: number }) =>
  obstacles(doc).every((o) => c.x + size.width / 2 <= o.left || c.x - size.width / 2 >= o.left + o.width || c.y + size.height / 2 <= o.top || c.y - size.height / 2 >= o.top + o.height);

describe("bandOf", () => {
  it("reads a finite, positive rectangle and refuses anything else", () => {
    expect(bandOf({ x: 1, y: 2, width: 3, height: 4 })).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect(bandOf(undefined)).toBeNull();
    expect(bandOf(null)).toBeNull();
    expect(bandOf({ x: 1, y: 2, width: 0, height: 4 })).toBeNull();
    expect(bandOf({ x: Number.NaN, y: 2, width: 3, height: 4 })).toBeNull();
    expect(bandOf({ x: "1", y: 2, width: 3, height: 4 })).toBeNull();
  });
});

describe("placeInBand", () => {
  it("puts the node at the band's centre on an empty canvas", () => {
    expect(placeInBand(createCanvasDoc(), band, size)).toEqual({ x: 500, y: 300 });
  });

  it("moves to the nearest free spot inside the band when the centre is taken", () => {
    const doc = createCanvasDoc();
    ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 500, y: 300, width: 300, height: 300 }, "local-user");
    const at = placeInBand(doc, band, size);
    expect(inside(at)).toBe(true);
    expect(clear(doc, at)).toBe(true);
  });

  it("stays inside the band even when the only free space is outside it", () => {
    const doc = createCanvasDoc();
    // A wall of nodes covering the whole band, with a gap only in the middle-left.
    for (let x = 100; x <= 900; x += 200) for (let y = 100; y <= 500; y += 200) if (!(x === 100 && y === 300)) ops.placeItem(doc, { itemId: `n${x}${y}`, itemKind: "image", x, y, width: 200, height: 200 }, "local-user");
    const at = placeInBand(doc, band, size);
    expect(inside(at)).toBe(true);
    // The only empty cell wins: least overlap beats nearest to centre.
    expect(at.x).toBeLessThan(250);
    expect(Math.abs(at.y - 300)).toBeLessThan(60);
  });

  it("centres a node larger than the band on the band", () => {
    expect(placeInBand(createCanvasDoc(), { x: 0, y: 0, width: 100, height: 100 }, size)).toEqual({ x: 50, y: 50 });
  });

  it("works for a band far from the content (panned away)", () => {
    const doc = createCanvasDoc();
    ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, width: 300, height: 300 }, "local-user");
    const far = { x: 5000, y: -3000, width: 800, height: 500 };
    expect(placeInBand(doc, far, size)).toEqual({ x: 5400, y: -2750 });
  });
});
