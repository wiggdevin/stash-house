// @vitest-environment node
/**
 * Spec 3B1: the "more like this" score on a small fixture (no library). Each block states its expected order and
 * fails when its rule is removed from similar.ts.
 */
import { describe, expect, it } from "vitest";
import type { ItemSummary } from "@stash/schema";
import { COLOR_CLOSE, countTags, features, paletteDistance, rankSimilar, type Features } from "@/library/server/similar";

function row(id: string, over: Partial<ItemSummary> = {}): ItemSummary {
  return {
    id,
    kind: "image",
    title: id,
    summary: null,
    tags: [],
    colors: [],
    boards: [],
    cover: null,
    playable: null,
    source: `${id}.example`,
    sourceUrl: null,
    packetType: null,
    assetCount: 0,
    typefaces: [],
    hasPrompt: false,
    commercialUse: false,
    origin: "library",
    ...over,
  };
}

const f = (s: ItemSummary) => features({ summary: s, types: [] });

function rank(seed: ItemSummary, others: ItemSummary[], limit = 30) {
  const rows: Features[] = [seed, ...others].map(f);
  const df = countTags(rows);
  return rankSimilar(f(seed), { rows, n: rows.length, df: (t) => df.get(t) ?? 0 }, { limit });
}
const ids = (r: { summary: ItemSummary }[]) => r.map((x) => x.summary.id);

// Eight fillers make "common" common; they share nothing else with the seed (other kind, blue palette).
const fillers = Array.from({ length: 8 }, (_, i) => row(`f${i}`, { kind: "video", tags: ["common"], colors: ["#0000ff"] }));
const seed = row("seed", { tags: ["Rare", "common"], colors: ["#ff0000"] });

describe("rankSimilar", () => {
  it("a rare shared tag beats a common one (expected: r, then c and the fillers)", () => {
    // "c" sorts before "r" by id, so only the rarity weight puts r first.
    const out = rank(seed, [row("c", { tags: ["common"] }), row("r", { tags: ["rare"] }), ...fillers]);
    expect(ids(out)[0]).toBe("r");
    expect(ids(out)[1]).toBe("c");
    expect(out[0]!.reasons[0]).toBe("tags: Rare");
  });

  it("close colours beat far colours (expected: z-near, then a-far)", () => {
    const out = rank(seed, [
      row("a-far", { tags: ["common"], colors: ["#00ff00"] }),
      row("z-near", { tags: ["common"], colors: ["#f01010"] }),
      ...fillers,
    ]);
    expect(ids(out).slice(0, 2)).toEqual(["z-near", "a-far"]);
    expect(out[0]!.reasons).toContain("colours close");
    expect(out[1]!.reasons).not.toContain("colours close");
  });

  it("the floor: no shared tag and no close colour is not returned, even when the list is then empty", () => {
    const out = rank(seed, [row("x", { tags: ["other"], colors: ["#00ff00"], source: "seed.example" })]);
    expect(out).toEqual([]);
    // A close palette alone passes the floor.
    expect(ids(rank(seed, [row("y", { colors: ["#fe0101"] })]))).toEqual(["y"]);
  });

  it("ties go by id (expected: t1, t2 although t2 is listed first)", () => {
    const twin = { tags: ["rare"], kind: "video" as const, source: "same.example" };
    const out = rank(seed, [row("t2", twin), row("t1", twin)]);
    expect(ids(out)).toEqual(["t1", "t2"]);
    expect(out[0]!.score).toBe(out[1]!.score);
  });

  it("scores closer than 1e-6 still sort by score, not by id (expected: z-high, then a-low)", () => {
    const s = row("s", { tags: ["x", "y"] });
    const rows = [s, row("a-low", { tags: ["y"] }), row("z-high", { tags: ["x"] })].map(f);
    // df("y") is a hair above df("x"), so a-low's tag weight is about 1e-9 below z-high's.
    const df = (t: string) => (t === "y" ? 1.5 * (1 + 1e-8) : 1.5);
    const out = rankSimilar(f(s), { rows, n: rows.length, df }, { limit: 30 });
    expect(out[1]!.score).toBeLessThan(out[0]!.score);
    expect(out[0]!.score - out[1]!.score).toBeLessThan(1e-6);
    expect(ids(out)).toEqual(["z-high", "a-low"]);
  });

  it("a shared reference type adds to the score (expected: z-same, then a-other)", () => {
    const s = row("s", { tags: ["common"] });
    const typed = (summary: ItemSummary, types: string[]) => features({ summary, types: types as Features["types"] });
    const rows = [typed(s, ["ui"]), typed(row("a-other", { tags: ["common"] }), ["logo"]), typed(row("z-same", { tags: ["common"] }), ["ui", "web"])];
    const df = countTags(rows);
    const out = rankSimilar(rows[0]!, { rows, n: rows.length, df: (t) => df.get(t) ?? 0 }, { limit: 30 });
    expect(ids(out)).toEqual(["z-same", "a-other"]);
    expect(out[0]!.reasons).toContain("same type: ui");
    expect(out[1]!.reasons.some((r) => r.startsWith("same type"))).toBe(false);
  });

  it("never returns the seed", () => {
    const out = rank(seed, [row("r", { tags: ["rare"] })]);
    expect(ids(out)).toEqual(["r"]);
  });

  it("the same input gives the same order, whatever the row order", () => {
    const others = [
      row("c", { tags: ["common"] }),
      row("r", { tags: ["rare"] }),
      row("t2", { tags: ["rare"] }),
      row("t1", { tags: ["rare"] }),
      row("z-near", { tags: ["common"], colors: ["#f01010"] }),
      ...fillers,
    ];
    const first = ids(rank(seed, others));
    expect(ids(rank(seed, others))).toEqual(first);
    expect(ids(rank(seed, [...others].reverse()))).toEqual(first);
    const shuffled = others.map((r, i) => ({ r, k: (i * 7919) % 13 })).sort((a, b) => a.k - b.k).map((x) => x.r);
    expect(ids(rank(seed, shuffled))).toEqual(first);
  });

  it("names the smaller signals as reasons and honours the limit", () => {
    const s = row("s1", { tags: ["rare"], typefaces: ["Inter"], boards: ["b1"], source: "seed.example" });
    const withBoard = { ...seed, typefaces: ["inter"], boards: ["b1"] };
    const out = rankSimilar(f(withBoard), { rows: [f(s)], n: 10, df: () => 1 }, { limit: 5 });
    expect(out[0]!.reasons).toEqual(["tags: Rare", "typeface: inter", "same board", "same kind", "same source"]);
    expect(rank(seed, fillers, 3)).toHaveLength(3);
  });
});

describe("paletteDistance", () => {
  it("one shared black does not make two palettes close; an empty palette is never close", () => {
    const rgb = (hexes: string[]) => f(row("p", { colors: hexes })).rgb;
    expect(paletteDistance(rgb(["#000000", "#ff0000", "#ffff00"]), rgb(["#000000", "#00ff00", "#0000ff"]))).toBeGreaterThan(COLOR_CLOSE);
    expect(paletteDistance(rgb(["#000000ff"]), rgb(["#050505"]))).toBeLessThan(COLOR_CLOSE);
    expect(paletteDistance(rgb([]), rgb(["#000000"]))).toBe(Infinity);
  });
});
