import { describe, expect, it } from "vitest";
import { ITEM_KINDS, PILL_SLUG_PATTERN, PillSchema, RECENT_SEARCHES_MAX } from "@stash/schema";
import {
  BoardToolError, PillError, addRecentSearch, clearRecentSearches, createPill, deletePill, duplicateBoard,
  getBoardPrefs, isFavorite, listFavoriteIds, listPills, listRecentSearches, mergeBoards, pillBySlug,
  seededShuffle, setBoardPrefs, setFavorite, updatePill,
} from "../src/index";
import { fixtureMember, fixtureStore } from "./fixture-store";

describe("board tools, prefs, pills, searches & favorites", () => {
  function boards() {
    const store = fixtureStore(":memory:");
    const target = store.createBoard({ title: "Target" }), a = store.createBoard({ title: "A" }), b = store.createBoard({ title: "B" });
    store.addSaves(target.id, ["i1", "i2"]); store.addSaves(a.id, ["i2", "i3", "i4"]);
    store.addSaves(a.id, ["i1"], "p0"); store.addSaves(b.id, ["i4", "i5"]);
    return { store, target, a, b };
  }
  const snap = (s: ReturnType<typeof fixtureStore>) => ({
    boards: s.listBoards().map((b) => [b.id, b.title, b.itemCount]),
    saves: s.db.prepare("SELECT board_id, item_id, part, ord FROM saves ORDER BY board_id, ord").all(),
  });

  it("merges boards with preview, dedupes, preserves order, and enforces guards", () => {
    const { store, target, a, b } = boards(), before = snap(store);
    const impact = mergeBoards(store, target.id, { sourceIds: [a.id, b.id], deleteSources: true }, { preview: true });
    expect([impact, snap(store)]).toEqual([{ targetId: target.id, moved: 4, duplicates: 2, deletedBoards: [a.id, b.id], totalAfter: 6 }, before]);
    expect(mergeBoards(store, target.id, { sourceIds: [a.id, b.id], deleteSources: true }, { preview: false })).toEqual(impact);
    const saves = store.listSaves(target.id);
    expect([saves.map((s) => `${s.itemId}${s.part ? `#${s.part}` : ""}`), new Set(saves.map((s) => s.order)).size, store.getBoard(a.id), store.getBoard(b.id)])
      .toEqual([["i1", "i2", "i3", "i4", "i1#p0", "i5"], saves.length, null, null]);
    store.close();

    const g = boards();
    expect(mergeBoards(g.store, g.target.id, { sourceIds: [g.a.id], deleteSources: false }, { preview: false }).deletedBoards).toEqual([]);
    expect(g.store.getBoard(g.a.id)!.itemCount).toBe(4);
    expect(() => mergeBoards(g.store, g.target.id, { sourceIds: [g.target.id], deleteSources: true }, { preview: true })).toThrow(/itself/);
    expect(() => mergeBoards(g.store, g.target.id, { sourceIds: ["lib-board"], deleteSources: true }, { preview: true })).toThrow(BoardToolError);
    expect(() => mergeBoards(g.store, "nope", { sourceIds: [g.a.id], deleteSources: true }, { preview: true })).toThrow(/unknown user board/);
    g.store.createBoard({ title: "Child", parentId: g.a.id });
    expect(() => mergeBoards(g.store, g.target.id, { sourceIds: [g.a.id], deleteSources: true }, { preview: true })).toThrow(/sub-board/);
    const child = g.store.createBoard({ title: "Inner", parentId: g.target.id });
    expect(() => mergeBoards(g.store, child.id, { sourceIds: [g.target.id], deleteSources: true }, { preview: false })).toThrow(/sub-board/);
    expect(g.store.getBoard(g.target.id)).not.toBeNull();
    g.store.close();
  });

  it("duplicates boards and persists prefs + deterministic shuffle", () => {
    const { store, a } = boards(), before = snap(store);
    expect([duplicateBoard(store, a.id, {}, { preview: true }), snap(store)]).toEqual([{ sourceId: a.id, title: "A copy", items: 4 }, before]);
    const done = duplicateBoard(store, a.id, {}, { preview: false });
    expect(store.listSaves(done.boardId!).map((s) => [s.itemId, s.part])).toEqual(store.listSaves(a.id).map((s) => [s.itemId, s.part]));
    expect([duplicateBoard(store, a.id, {}, { preview: true }).title, duplicateBoard(store, a.id, { title: "Named" }, { preview: false }).title]).toEqual(["A copy 2", "Named"]);
    expect(() => duplicateBoard(store, "nope", {}, { preview: true })).toThrow(BoardToolError);

    expect(getBoardPrefs(store, "b1")).toEqual({ boardId: "b1", sort: "custom", seed: 0 });
    expect(setBoardPrefs(store, "b1", { sort: "random", seed: 42 })).toEqual({ boardId: "b1", sort: "random", seed: 42 });
    expect(getBoardPrefs(store, "b1")).toEqual({ boardId: "b1", sort: "random", seed: 42 });
    expect(() => setBoardPrefs(store, "b1", { sort: "bogus" as "custom", seed: 1 })).toThrow();
    const list = Array.from({ length: 20 }, (_, i) => i);
    expect(seededShuffle(list, 7)).toEqual(seededShuffle(list, 7));
    expect(seededShuffle(list, 7)).not.toEqual(seededShuffle(list, 8));
    expect([...seededShuffle(list, 7)].sort((x, y) => x - y)).toEqual(list);
    store.close();
  });

  it("seeds builtins, creates unique slugs, reorders even on tied keys, hides, and deletes saved only", () => {
    const store = fixtureStore(":memory:"), first = listPills(store);
    expect([first.map((p) => p.slug), first.every((p) => p.source === "builtin" && !p.hidden && PillSchema.safeParse(p).success), first.find((p) => p.slug === "image")!.filter, listPills(store)])
      .toEqual([["all", ...ITEM_KINDS], true, { kinds: ["image"] }, first]);

    const a = createPill(store, { label: "Warm neon!", filter: { q: "neon", colors: ["#ff8800"] } });
    const b = createPill(store, { label: "Warm neon", filter: {} }), c = createPill(store, { label: "Images", filter: {} }), d = createPill(store, { label: "image", filter: {} });
    expect([a.slug, b.slug, c.slug, d.slug, PILL_SLUG_PATTERN.test(createPill(store, { label: "★★★", filter: {} }).slug), pillBySlug(store, "warm-neon")!.filter])
      .toEqual(["warm-neon", "warm-neon-2", "images", "image-2", true, { q: "neon", colors: ["#ff8800"] }]);

    const video = first.find((p) => p.slug === "video")!, all = first[0]!;
    const tie = fixtureStore(":memory:"), tf = listPills(tie), tv = tf.find((p) => p.slug === "video")!, ta = tf[0]!;
    tie.db.prepare("UPDATE pills SET position = 'a0'").run();
    expect(updatePill(tie, tv.id, { before: ta.id, label: "Clips" })!.label).toBe("Clips");
    const afterTie = listPills(tie);
    expect([afterTie.slice(0, 3).map((p) => p.slug), new Set(afterTie.map((p) => p.position)).size]).toEqual([["all", "video", "brand-guideline"], afterTie.length]);
    tie.close();
    updatePill(store, video.id, { after: all.id });
    expect(listPills(store)[0]!.slug).toBe("video");
    updatePill(store, video.id, { before: null, after: null });
    expect([listPills(store).at(-1)!.slug, updatePill(store, video.id, { hidden: true })!.hidden, updatePill(store, "missing", { label: "x" })]).toEqual(["video", true, null]);
    expect(() => updatePill(store, all.id, { hidden: true })).toThrow(PillError);
    expect(() => updatePill(store, video.id, { before: "nope" })).toThrow(/unknown neighbour/);
    expect(() => updatePill(store, video.id, { before: all.id, after: all.id })).toThrow(/adjacent/);
    expect(() => deletePill(store, first[1]!.id)).toThrow(/cannot be deleted/);
    expect([deletePill(store, a.id), deletePill(store, a.id), listPills(store).some((p) => p.id === a.id)]).toEqual([true, false, false]);
    store.close();
  });

  it("dedupes recent searches and manages user-isolated favorites", () => {
    const store = fixtureStore(":memory:"), t0 = Date.UTC(2026, 11, 1);
    for (let i = 0; i < 14; i++) addRecentSearch(store, `q${i}`, new Date(t0 + i * 1000));
    expect([listRecentSearches(store).length, listRecentSearches(store)[0]!.q]).toEqual([RECENT_SEARCHES_MAX, "q13"]);
    addRecentSearch(store, "  Q5  ", new Date(t0 + 99_000));
    const after = listRecentSearches(store);
    expect([after[0], after.filter((s) => s.q.toLowerCase() === "q5").length, addRecentSearch(store, "   ")]).toEqual([{ q: "Q5", at: new Date(t0 + 99_000).toISOString() }, 1, after]);
    clearRecentSearches(store, "q5");
    expect(listRecentSearches(store).some((s) => s.q === "Q5")).toBe(false);
    clearRecentSearches(store);
    expect(listRecentSearches(store)).toEqual([]);
    addRecentSearch(store, "Café", new Date(t0)); addRecentSearch(store, "CAFÉ", new Date(t0 + 1000));
    addRecentSearch(store, "Ölfarbe", new Date(t0 + 2000)); addRecentSearch(store, "ölfarbe", new Date(t0 + 3000));
    expect(listRecentSearches(store).map((s) => s.q)).toEqual(["ölfarbe", "CAFÉ"]);
    clearRecentSearches(store, "café");
    expect(listRecentSearches(store).map((s) => s.q)).toEqual(["ölfarbe"]);
    clearRecentSearches(store); addRecentSearch(store, "brand  identity");
    expect(listRecentSearches(store).map((s) => s.q)).toEqual(["brand identity"]);
    clearRecentSearches(store, "brand  identity");
    expect(listRecentSearches(store)).toEqual([]);

    expect([isFavorite(store, "a"), setFavorite(store, "a", true), setFavorite(store, "a", true), isFavorite(store, "a"), setFavorite(store, "a", false), setFavorite(store, "a", false), isFavorite(store, "a")])
      .toEqual([false, true, true, true, false, false, false]);
    for (const id of ["a", "b", "c"]) setFavorite(store, id, true);
    setFavorite(store, "a", true);
    expect(listFavoriteIds(store)).toEqual(["c", "b", "a"]);
    setFavorite(store, "b", false); setFavorite(store, "b", true);
    expect(listFavoriteIds(store)).toEqual(["b", "c", "a"]);
    const other = fixtureMember(store, "other");
    setFavorite(other, "d", true);
    expect([listFavoriteIds(other), isFavorite(store, "d"), (store.db.prepare("SELECT user_id FROM favorites WHERE item_id='a'").get() as { user_id: string }).user_id]).toEqual([["d"], false, store.scope.userId]);
    store.close();
  });
});
