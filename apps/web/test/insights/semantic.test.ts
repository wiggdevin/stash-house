// @vitest-environment node
// The semantic cutoff over a realistic pool: true matches clear it, distractors do not, and a query that matches
// nothing returns nothing (no "closest anyway" results).
import { describe, expect, it } from "vitest";
import { semanticCutoff, semanticMatches, SEMANTIC_FLOOR } from "@/library/server/insight-search";

const DIM = 64;
/** A unit vector at cosine `c` to e0, its remainder on its own axis (so distractors are independent of each other). */
const at = (c: number, axis: number) => { const v = new Array<number>(DIM).fill(0); v[0] = c; v[axis] = Math.sqrt(1 - c * c); return v; };
const query = at(1, 1);
// Unrelated items sit at 0.10-0.20 against the query, as measured with the real embedding model.
const distractors = Array.from({ length: 30 }, (_, i) => ({ id: `d${i}`, embedding: at(0.1 + (i % 11) / 100, 2 + i) }));

describe("semantic cutoff", () => {
  it("keeps a narrow query's matches (0.38-0.61) and a broad query's (0.26), drops distractors, best first", () => {
    const pool = [...distractors, { id: "narrow-a", embedding: at(0.61, 40) }, { id: "narrow-b", embedding: at(0.38, 41) }, { id: "broad", embedding: at(0.26, 42) }];
    expect(semanticMatches(query, pool).map((m) => m.id)).toEqual(["narrow-a", "narrow-b", "broad"]);
  });

  it("returns nothing when nothing is related", () => {
    expect(semanticMatches(query, distractors)).toEqual([]);
  });

  it("measures the median over the baseline, not the filtered candidates: a board of true matches keeps them", () => {
    const board = [0.3, 0.32, 0.35, 0.4, 0.42, 0.45, 0.5, 0.52, 0.55, 0.58, 0.6, 0.62, 0.65].map((c, i) => ({ id: `m${i}`, embedding: at(c, 43 + i) }));
    // Against itself the median (0.5) would push the cutoff to 0.58 and drop most of the board.
    expect(semanticMatches(query, board).length).toBeLessThan(5);
    expect(semanticMatches(query, board, [...distractors, ...board]).length).toBe(board.length);
  });

  it("applies only the floor to a pool too small for a median", () => {
    expect(semanticCutoff(query, distractors.slice(0, 5))).toBe(SEMANTIC_FLOOR);
    expect(semanticCutoff(query, distractors)).toBeGreaterThanOrEqual(SEMANTIC_FLOOR);
  });

  it("ignores vectors of another model's size", () => {
    expect(semanticMatches(query, [{ id: "x", embedding: [1, 0, 0] }])).toEqual([]);
  });
});
