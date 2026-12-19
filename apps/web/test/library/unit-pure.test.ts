// @vitest-environment node
import { buildUserItem, MakeStore } from "@stash/data";
import { CreateItemInputSchema, type Asset, type ItemSummary } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { describe, expect, it } from "vitest";
import { nameFromFile, partNamer } from "@/kinds/shared/assets";
import { bucketOf, hexToHsl, matchesColor } from "@/library/color-filter";
import { shortAge } from "@/library/format";
import { columnsFor, DEFAULT_MASONRY, gridMetrics, layoutMasonry, pageMargin, spacingScale, tileSize, visibleIds, type MasonryTile } from "@/library/masonry";
import { boardCard, madeBoard } from "@/library/server/catalog";
import { resolveFilter } from "@/library/server/filters";
import { COLOR_CLOSE, countTags, features, paletteDistance, rankSimilar, type Features } from "@/library/server/similar";
import { memStores } from "./_helpers";

describe("masonry, color filter, age & part names", () => {
  const desktop = { width: 1440, height: 900 }, phone = { width: 390, height: 844 };
  const tiles = (n: number, s = 7): MasonryTile[] => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, aspect: 0.5 + ((s = (s * 16807) % 2147483647) / 2147483647) * 1.5 }));

  it("computes grid metrics, placement, append stability, virtualisation, colors, ages, and part names", () => {
    const m = gridMetrics(desktop);
    expect([m.columns, m.width, pageMargin(1440), pageMargin(390), spacingScale(DEFAULT_MASONRY.spacingRatio)]).toEqual([5, 1372, 34, 12, 1.4]);
    expect(m.spacingFraction).toBeCloseTo(0.126, 5);
    expect(m.gapPx).toBeGreaterThanOrEqual(34); expect(m.gapPx).toBeLessThanOrEqual(37);
    expect(m.columns * m.columnWidth + (m.columns - 1) * m.gapPx).toBeCloseTo(m.width, 6);
    expect([columnsFor(phone), columnsFor(desktop, 0), columnsFor(desktop, 0.5), columnsFor(desktop, 1), tileSize(229), tileSize(230), tileSize(374), tileSize(375)]).toEqual([4, 4, 5, 14, "small", "medium", "medium", "large"]);

    const l = layoutMasonry([{ id: "a", aspect: 1 }, { id: "b", aspect: 0.5 }, { id: "c", aspect: 1 }, { id: "d", aspect: 1 }, { id: "e", aspect: 1 }, { id: "f", aspect: 2 }], desktop);
    expect([l.slots.map((c) => c[0]), l.rects.get("f")!.column]).toEqual([["a", "b", "c", "d", "e"], 0]);
    expect(l.rects.get("f")!.y).toBeCloseTo(l.columnWidth + l.gapPx, 6);
    const all = tiles(200), first = layoutMasonry(all.slice(0, 60), desktop), more = layoutMasonry(all, desktop);
    for (const [id, r] of first.rects) expect(more.rects.get(id)).toEqual(r);
    const bad = layoutMasonry([{ id: "x", aspect: Number.NaN }, { id: "y", aspect: 0 }, { id: "x", aspect: 2 }], phone);
    expect(bad.rects.size).toBe(2); expect(bad.rects.get("x")!.height).toBeCloseTo(bad.columnWidth * 1.25, 6);
    const vis = visibleIds(layoutMasonry(tiles(500), desktop), 0, 900);
    expect(vis.length > 5 && vis.length < 60).toBe(true);

    expect([hexToHsl("#fff"), hexToHsl("000000"), hexToHsl("blue"), bucketOf("nope")]).toEqual([{ h: 0, s: 0, l: 1 }, { h: 0, s: 0, l: 0 }, null, null]);
    for (const [hex, b] of [["#F97316", "orange"], ["#D580E8", "purple"], ["#87CEEB", "blue"], ["#FF0000", "red"], ["#FFD60A", "yellow"], ["#22C55E", "green"], ["#14B8A6", "teal"], ["#3E46FF", "blue"], ["#F91880", "pink"], ["#6B3E1F", "brown"], ["#FDFDFD", "white"], ["#7B7B7B", "gray"], ["#0E0E0E", "black"]] as const) expect(bucketOf(hex), hex).toBe(b);
    expect([matchesColor({ colors: ["#0E0E0E", "#F97316"] }, "orange"), matchesColor({ colors: ["#0E0E0E", "#F97316"] }, "blue"), matchesColor({ colors: [] }, "black")]).toEqual([true, false, false]);

    const now = Date.parse("2026-12-06T12:00:00Z");
    for (const [iso, out] of [["2026-12-06T06:00:00Z", "6h"], ["2026-12-03T12:00:00Z", "3d"], ["2026-11-29T12:23:16Z", "6d"], ["2026-11-22T12:00:00Z", "2w"], ["2026-09-01T00:00:00Z", "3mo"], ["2024-12-01T00:00:00Z", "2y"]] as const) expect(shortAge(iso, now)).toBe(out);
    expect([shortAge(null, now), shortAge("garbage", now)]).toEqual([null, null]);

    const asset = (label: string, path: string): Asset => ({ label, role: "shot", kind: "image", media: { root: "library", path }, poster: null, width: null, height: null, durationS: null, sourceUrl: null, chapterStart: null, tags: [] });
    const name = partNamer([asset("Steel Coils — Product Photography", "p/a/20.mp4"), asset("Symbol — Symbol", "p/a/04.png"), asset("06-hero_shot.jpg", "p/a/06-hero_shot.jpg"), asset("", "p/a/07-signage.png"), asset("", "")], [{ name: "Inter" }]);
    expect(["assets[0]", "assets[1]", "assets[2]", "assets[3]", "assets[4]", "assets[9]", "typefaces[0]", "palette"].map(name)).toEqual(["Steel Coils — Product Photography", "Symbol", "06 hero shot", "07 signage", "Asset 5", "Asset 10", "Inter", "Palette"]);
    expect([nameFromFile("packets/x/brand-alleima/assets/00-cover.jpg"), nameFromFile("")]).toEqual(["00 cover", null]);
  });
});

describe("rankSimilar, resolveFilter & Made board cover", () => {
  const row = (id: string, over: Partial<ItemSummary> = {}): ItemSummary => ({ id, kind: "image", title: id, summary: null, tags: [], colors: [], boards: [], cover: null, playable: null, source: `${id}.example`, sourceUrl: null, packetType: null, assetCount: 0, typefaces: [], hasPrompt: false, commercialUse: false, origin: "library", ...over });
  const f = (s: ItemSummary) => features({ summary: s, types: [] }), ids = (r: { summary: ItemSummary }[]) => r.map((x) => x.summary.id);
  const rank = (seed: ItemSummary, others: ItemSummary[], limit = 30) => { const rows: Features[] = [seed, ...others].map(f), df = countTags(rows); return rankSimilar(f(seed), { rows, n: rows.length, df: (t) => df.get(t) ?? 0 }, { limit }); };
  const fillers = Array.from({ length: 8 }, (_, i) => row(`f${i}`, { kind: "video", tags: ["common"], colors: ["#0000ff"] }));
  const seed = row("seed", { tags: ["Rare", "common"], colors: ["#ff0000"] });

  it("scores similarity, intersects resolveFilter sources, and checks paletteDistance", () => {
    const out1 = rank(seed, [row("c", { tags: ["common"] }), row("r", { tags: ["rare"] }), ...fillers]);
    const out2 = rank(seed, [row("a-far", { tags: ["common"], colors: ["#00ff00"] }), row("z-near", { tags: ["common"], colors: ["#f01010"] }), ...fillers]);
    expect([ids(out1).slice(0, 2), out1[0]!.reasons[0], ids(out2).slice(0, 2), out2[0]!.reasons.includes("colours close"), out2[1]!.reasons.includes("colours close")]).toEqual([["r", "c"], "tags: Rare", ["z-near", "a-far"], true, false]);
    expect([rank(seed, [row("x", { tags: ["other"], colors: ["#00ff00"], source: "seed.example" })]), ids(rank(seed, [row("y", { colors: ["#fe0101"] })]))]).toEqual([[], ["y"]]);
    const twin = { tags: ["rare"], kind: "video" as const, source: "same.example" };
    expect(ids(rank(seed, [row("t2", twin), row("t1", twin)]))).toEqual(["t1", "t2"]);

    const s = row("s", { tags: ["x", "y"] }), pRows = [s, row("a-low", { tags: ["y"] }), row("z-high", { tags: ["x"] })].map(f);
    expect(ids(rankSimilar(f(s), { rows: pRows, n: pRows.length, df: (t) => (t === "y" ? 1.5 * (1 + 1e-8) : 1.5) }, { limit: 30 }))).toEqual(["z-high", "a-low"]);
    const tRows = [features({ summary: row("s", { tags: ["common"] }), types: ["ui"] }), features({ summary: row("a-other", { tags: ["common"] }), types: ["logo"] }), features({ summary: row("z-same", { tags: ["common"] }), types: ["ui", "web"] })], tDf = countTags(tRows);
    const tOut = rankSimilar(tRows[0]!, { rows: tRows, n: tRows.length, df: (t) => tDf.get(t) ?? 0 }, { limit: 30 });
    expect([ids(tOut), tOut[0]!.reasons.includes("same type: ui")]).toEqual([["z-same", "a-other"], true]);

    const others = [row("c", { tags: ["common"] }), row("r", { tags: ["rare"] }), row("t2", { tags: ["rare"] }), row("t1", { tags: ["rare"] }), row("z-near", { tags: ["common"], colors: ["#f01010"] }), ...fillers];
    expect(ids(rank(seed, [...others].reverse()))).toEqual(ids(rank(seed, others)));
    const rich = rankSimilar(f({ ...seed, typefaces: ["inter"], boards: ["b1"] }), { rows: [f(row("s1", { tags: ["rare"], typefaces: ["Inter"], boards: ["b1"], source: "seed.example" }))], n: 10, df: () => 1 }, { limit: 5 });
    expect([rich[0]!.reasons, rank(seed, fillers, 3).length]).toEqual([["tags: Rare", "typeface: inter", "same board", "same kind", "same source"], 3]);

    const rgb = (hexes: string[]) => f(row("p", { colors: hexes })).rgb;
    expect(paletteDistance(rgb(["#000000", "#ff0000", "#ffff00"]), rgb(["#000000", "#00ff00", "#0000ff"]))).toBeGreaterThan(COLOR_CLOSE);
    expect(paletteDistance(rgb(["#000000ff"]), rgb(["#050505"]))).toBeLessThan(COLOR_CLOSE);
    expect(paletteDistance(rgb([]), rgb(["#000000"]))).toBe(Infinity);

    expect([...resolveFilter({ sources: "savee,rebrand" } as never, { sources: ["Savee"] } as never).sources]).toEqual(["savee"]);
    const none = resolveFilter({ sources: "rebrand" } as never, { sources: ["savee"] } as never);
    expect([none.sources.size > 0 && !none.sources.has("savee") && !none.sources.has("rebrand"), [...resolveFilter({ sources: "savee" } as never, null).sources], [...resolveFilter({} as never, { sources: ["Savee"] } as never).sources]]).toEqual([true, ["savee"], ["savee"]]);
  });

  it.skipIf(process.env.STASH_CI_NO_LIBRARY === "1")("shows newest saved make as Made board cover", () => {
    const { db, stores: [a] } = memStores("a");
    try {
      const id = "u_" + "b".repeat(32); a!.putItem(buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.image), { id })); a!.registerCanvas("main", "Fixture");
      const makes = new MakeStore(a!), m = makes.ensure({ canvasId: "main", frameId: "frame", makeType: "ad", title: "Fixture made" });
      makes.update(m.id, { status: "saved", itemId: id });
      const card = boardCard(madeBoard(a!), a!);
      expect([card.itemCount, card.coverUrl !== null]).toEqual([1, true]);
    } finally { db.close(); }
  });
});
