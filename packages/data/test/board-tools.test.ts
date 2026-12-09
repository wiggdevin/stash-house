import { fixtureStore } from "./fixture-store";
import { describe, expect, it } from "vitest";
import { BoardToolError, Store, duplicateBoard, getBoardPrefs, mergeBoards, seededShuffle, setBoardPrefs } from "../src/index";

function boards() {
  const store = fixtureStore(":memory:");
  const target = store.createBoard({ title: "Target" });
  const a = store.createBoard({ title: "A" });
  const b = store.createBoard({ title: "B" });
  store.addSaves(target.id, ["i1", "i2"]);
  store.addSaves(a.id, ["i2", "i3", "i4"]);
  store.addSaves(a.id, ["i1"], "p0");
  store.addSaves(b.id, ["i4", "i5"]);
  return { store, target, a, b };
}

const snapshot = (store: ReturnType<typeof fixtureStore>) => ({
  boards: store.listBoards().map((b) => [b.id, b.title, b.itemCount]),
  saves: store.db.prepare("SELECT board_id, item_id, part, ord FROM saves ORDER BY board_id, ord").all(),
});

describe("mergeBoards", () => {
  it("previews without writing, then merges in order and deletes the sources", () => {
    const { store, target, a, b } = boards();
    const before = snapshot(store);
    const impact = mergeBoards(store, target.id, { sourceIds: [a.id, b.id], deleteSources: true }, { preview: true });
    expect(impact).toEqual({ targetId: target.id, moved: 4, duplicates: 2, deletedBoards: [a.id, b.id], totalAfter: 6 });
    expect(snapshot(store)).toEqual(before);
    expect(mergeBoards(store, target.id, { sourceIds: [a.id, b.id], deleteSources: true }, { preview: false })).toEqual(impact);
    const saves = store.listSaves(target.id);
    expect(saves.map((s) => `${s.itemId}${s.part ? `#${s.part}` : ""}`)).toEqual(["i1", "i2", "i3", "i4", "i1#p0", "i5"]);
    expect(new Set(saves.map((s) => s.order)).size).toBe(saves.length);
    expect(store.getBoard(a.id)).toBeNull();
    expect(store.getBoard(b.id)).toBeNull();
    store.close();
  });

  it("keeps sources when asked and refuses bad requests", () => {
    const { store, target, a } = boards();
    const impact = mergeBoards(store, target.id, { sourceIds: [a.id], deleteSources: false }, { preview: false });
    expect(impact.deletedBoards).toEqual([]);
    expect(store.getBoard(a.id)!.itemCount).toBe(4);
    expect(() => mergeBoards(store, target.id, { sourceIds: [target.id], deleteSources: true }, { preview: true })).toThrow(/itself/);
    expect(() => mergeBoards(store, target.id, { sourceIds: ["lib-board"], deleteSources: true }, { preview: true })).toThrow(BoardToolError);
    expect(() => mergeBoards(store, "nope", { sourceIds: [a.id], deleteSources: true }, { preview: true })).toThrow(/unknown user board/);
    store.close();
  });

  it("refuses to delete a source that has sub-boards (that would delete them)", () => {
    const { store, target, a } = boards();
    store.createBoard({ title: "Child", parentId: a.id });
    expect(() => mergeBoards(store, target.id, { sourceIds: [a.id], deleteSources: true }, { preview: true })).toThrow(/sub-board/);
    const child = store.createBoard({ title: "Inner", parentId: target.id });
    // Merging the parent into its own sub-board would delete the target with it.
    expect(() => mergeBoards(store, child.id, { sourceIds: [target.id], deleteSources: true }, { preview: false })).toThrow(/sub-board/);
    expect(store.getBoard(target.id)).not.toBeNull();
    store.close();
  });
});

describe("duplicateBoard", () => {
  it("previews, then copies saves, parts and order to a new board", () => {
    const { store, a } = boards();
    const before = snapshot(store);
    expect(duplicateBoard(store, a.id, {}, { preview: true })).toEqual({ sourceId: a.id, title: "A copy", items: 4 });
    expect(snapshot(store)).toEqual(before);
    const done = duplicateBoard(store, a.id, {}, { preview: false });
    expect(done.title).toBe("A copy");
    const copy = store.listSaves(done.boardId!).map((s) => [s.itemId, s.part]);
    expect(copy).toEqual(store.listSaves(a.id).map((s) => [s.itemId, s.part]));
    expect(duplicateBoard(store, a.id, {}, { preview: true }).title).toBe("A copy 2");
    expect(duplicateBoard(store, a.id, { title: "Named" }, { preview: false }).title).toBe("Named");
    expect(() => duplicateBoard(store, "nope", {}, { preview: true })).toThrow(BoardToolError);
    store.close();
  });
});

describe("board prefs", () => {
  it("defaults to custom and round-trips", () => {
    const store = fixtureStore(":memory:");
    expect(getBoardPrefs(store, "b1")).toEqual({ boardId: "b1", sort: "custom", seed: 0 });
    expect(setBoardPrefs(store, "b1", { sort: "random", seed: 42 })).toEqual({ boardId: "b1", sort: "random", seed: 42 });
    expect(getBoardPrefs(store, "b1")).toEqual({ boardId: "b1", sort: "random", seed: 42 });
    expect(() => setBoardPrefs(store, "b1", { sort: "bogus" as "custom", seed: 1 })).toThrow();
    store.close();
  });

  it("shuffles deterministically by seed", () => {
    const list = Array.from({ length: 20 }, (_, i) => i);
    expect(seededShuffle(list, 7)).toEqual(seededShuffle(list, 7));
    expect(seededShuffle(list, 7)).not.toEqual(seededShuffle(list, 8));
    expect([...seededShuffle(list, 7)].sort((x, y) => x - y)).toEqual(list);
  });
});
