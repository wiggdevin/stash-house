// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MASONRY,
  columnsFor,
  gridMetrics,
  layoutMasonry,
  spacingScale,
  tileSize,
  visibleIds,
  type MasonryTile,
} from "@/library/masonry";

const desktop = { width: 1440, height: 900 };
const phone = { width: 390, height: 844 };

function tiles(n: number, seed = 7): MasonryTile[] {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  return Array.from({ length: n }, (_, i) => ({ id: `t${i}`, aspect: 0.5 + rnd() * 1.5 }));
}

describe("masonry config", () => {
  it("1440 gives 5 columns and about 35px gaps", () => {
    const m = gridMetrics(desktop);
    expect(m.columns).toBe(5);
    expect(spacingScale(DEFAULT_MASONRY.spacingRatio)).toBe(1.4);
    expect(m.spacingFraction).toBeCloseTo(0.126, 5); // 1.8 * 1.4 * 5 = 12.6%
    expect(m.gapPx).toBeGreaterThanOrEqual(34);
    expect(m.gapPx).toBeLessThanOrEqual(37);
    // columns plus gaps fill the content width exactly
    expect(m.columns * m.columnWidth + (m.columns - 1) * m.gapPx).toBeCloseTo(m.width, 6);
  });

  it("390 gives 4 columns (small bucket returns default + 1)", () => {
    expect(columnsFor(phone)).toBe(4);
    const m = gridMetrics(phone);
    expect(m.columns).toBe(4);
    expect(m.spacingFraction).toBeCloseTo(0.1176, 4); // 2.1 * 1.4 * 4
  });

  it("columns ratio maps min..default..max", () => {
    expect(columnsFor(desktop, 0)).toBe(4);
    expect(columnsFor(desktop, 0.5)).toBe(5);
    expect(columnsFor(desktop, 1)).toBe(14);
  });

  it("tile overlay size follows column width", () => {
    expect(tileSize(229)).toBe("small");
    expect(tileSize(230)).toBe("medium");
    expect(tileSize(374)).toBe("medium");
    expect(tileSize(375)).toBe("large");
  });
});

describe("masonry placement", () => {
  it("places shortest column first, ties to the lowest index", () => {
    const l = layoutMasonry(
      [
        { id: "a", aspect: 1 },
        { id: "b", aspect: 0.5 },
        { id: "c", aspect: 1 },
        { id: "d", aspect: 1 },
        { id: "e", aspect: 1 },
        { id: "f", aspect: 2 },
      ],
      desktop,
    );
    expect(l.slots.map((c) => c[0])).toEqual(["a", "b", "c", "d", "e"]);
    // f goes under a (col 0): cols 0,2,3,4 tie at 1 + gap; lowest index wins
    expect(l.rects.get("f")!.column).toBe(0);
    expect(l.rects.get("f")!.y).toBeCloseTo(l.columnWidth + l.gapPx, 6);
  });

  it("slots stay stable when items append", () => {
    const all = tiles(200);
    const first = layoutMasonry(all.slice(0, 60), desktop);
    const more = layoutMasonry(all, desktop);
    first.slots.forEach((col, i) => expect(more.slots[i]!.slice(0, col.length)).toEqual(col));
    for (const [id, r] of first.rects) expect(more.rects.get(id)).toEqual(r);
  });

  it("gives every tile an exact slot and handles bad aspects", () => {
    const l = layoutMasonry([{ id: "x", aspect: Number.NaN }, { id: "y", aspect: 0 }, { id: "x", aspect: 2 }], phone);
    expect(l.rects.size).toBe(2);
    expect(l.rects.get("x")!.height).toBeCloseTo(l.columnWidth * 1.25, 6);
  });

  it("virtualises: only tiles in the window are returned", () => {
    const l = layoutMasonry(tiles(500), desktop);
    const ids = visibleIds(l, 0, 900);
    expect(ids.length).toBeGreaterThan(5);
    expect(ids.length).toBeLessThan(60);
    for (const id of ids) expect(l.rects.get(id)!.y).toBeLessThanOrEqual(900);
  });
});
