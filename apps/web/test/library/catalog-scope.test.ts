import { createPill, MakeStore, setFavorite } from "@stash/data";
import { FIXTURES } from "@stash/schema/fixtures";
import { describe, expect, it } from "vitest";
import { allBoards, boardSaves, boardsForItem, childBoards, facets, findBoard, findItem, findSave, findSummary, itemExists, listItems, madeBoard } from "@/library/server/catalog";
import { memStores } from "./_helpers";

describe("catalog scope", () => {
  it("scopes searches, facets, counts, and saved board joins while retaining the shared library", () => {
    const { db, stores: [a, b] } = memStores("a", "b");
    try {
      const id = "u_" + "a".repeat(32);
      const ai = { ...FIXTURES.recipe, id, title: "private alpha sentinel" }, bi = { ...FIXTURES.recipe, id, title: "private bravo sentinel" };
      a!.putItem(ai); b!.putItem(bi);
      const ab = a!.createBoard({ title: "alpha board" }), bb = b!.createBoard({ title: "bravo board" });
      const [as] = a!.addSaves(ab.id, [id]), [bs] = b!.addSaves(bb.id, [id]);
      a!.createBoard({ title: "Alpha child", parentId: ab.id });
      b!.createBoard({ title: "Bravo child", parentId: bb.id });
      expect([findItem(id, a!)?.title, findSummary(id, b!)?.title, findBoard(bb.id, a!)]).toEqual([ai.title, bi.title, null]);
      expect([childBoards(bb.id, a!).length, childBoards(ab.id, a!).length, findSave(bs!.id, a!), findSave(as!.id, a!)?.boardId, boardSaves(ab.id, undefined, a!).length, itemExists(id, a!)]).toEqual([0, 1, null, ab.id, 1, true]);
      setFavorite(b!, id, true);
      expect([listItems({ favorite: "1", q: "private alpha sentinel" }, a!).total, listItems({ favorite: "1", q: "private bravo sentinel" }, b!).total]).toEqual([0, 1]);
      const pill = createPill(a!, { label: "Alpha only", filter: { boardIds: [ab.id] } });
      expect(listItems({ tab: pill.slug, q: "private alpha sentinel" }, a!).total).toBe(1);
      expect(facets({ q: "private alpha sentinel" }, a!).boards).toEqual([{ boardId: ab.id, title: ab.title, count: 1 }]);
      a!.registerCanvas("main", "Fixture"); b!.registerCanvas("main", "Fixture");
      const am = new MakeStore(a!), bm = new MakeStore(b!), maker = { canvasId: "main", frameId: "frame", makeType: "ad" as const, title: "Fixture made" };
      const m = am.ensure(maker); bm.ensure(maker); am.update(m.id, { status: "saved", itemId: id });
      expect([madeBoard(a!).itemCount, madeBoard(b!).itemCount, listItems({ board: "made" }, b!).total]).toEqual([1, 0, 0]);
      expect([listItems({ q: "private alpha sentinel" }, a!).total, listItems({ q: "private bravo sentinel" }, a!).total, listItems({ q: "private bravo sentinel" }, b!).total]).toEqual([1, 0, 1]);
      expect([facets({ q: "private alpha sentinel" }, a!).total, facets({ q: "private bravo sentinel" }, a!).total]).toEqual([1, 0]);
      expect(allBoards(a!).some((x) => x.id === bb.id)).toBe(false);
      expect(boardsForItem(ai, a!).map((x) => x.id)).toContain(ab.id);
      expect(boardsForItem(ai, a!).map((x) => x.id)).not.toContain(bb.id);
      expect(listItems({ limit: 1 }, a!).total).toBeGreaterThan(1);
    } finally { db.close(); }
  });
});
