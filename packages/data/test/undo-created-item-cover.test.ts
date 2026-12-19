import { describe, expect, it } from "vitest";
import { CreateItemInputSchema, emptyRowDiffSet, type StoreAgentChange } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { UndoConflictError, buildUserItem, checkAgentChangeRevert, readBoardRow, readItemRow, readSaveRow, revertAgentChange } from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/** Every row an item undo can touch, exactly as stored (boards' edit stamps optionally masked). */
function tables(s: FixtureStore, ignoreBoardUpdatedAt: string[] = []) {
  const all = (sql: string) => s.db.prepare(sql).all().map((r) => ({ ...r }));
  return {
    boards: all("SELECT * FROM boards ORDER BY id").map((b) => (ignoreBoardUpdatedAt.includes(String(b.id)) ? { ...b, updated_at: "*" } : b)),
    saves: all("SELECT * FROM saves ORDER BY id"),
    items: all("SELECT * FROM items ORDER BY id"),
  };
}
const conflictsOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  throw new Error("expected an undo conflict");
};

/** A typed create_item as a run records it: the new item and its save on the board, read back exactly. */
function createItem(s: FixtureStore, boardId: string, extra: (itemId: string) => Partial<StoreAgentChange["rows"]> = () => ({})) {
  const item = s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Found" }))).id;
  const [save] = s.addSaves(boardId, [item]);
  const change: StoreAgentChange = {
    v: 2, kind: "store", action: "create_item",
    rows: { ...emptyRowDiffSet(), items: [{ before: null, after: readItemRow(s, item)! }], saves: [{ before: null, after: readSaveRow(s, save!.id)! }], ...extra(item) },
  };
  return { item, save: save!, change };
}

describe("undoing a created item that a board now uses as its cover", () => {
  it("refuses before writing anything, so no cover is left pointing at a deleted item", () => {
    const s = fixtureStore(), a = s.createBoard({ title: "A" }), other = s.createBoard({ title: "Other" });
    const { item, save, change } = createItem(s, a.id);
    s.updateBoard(a.id, { cover: item }); // a person picks the new item as the board's cover
    s.updateBoard(other.id, { cover: item });
    const before = tables(s);
    const expected = [{ entity: "item", id: item, code: "dependents_added", message: `item ${item} became the cover of boards ${[a.id, other.id].sort().join(", ")} after this change` }];
    expect(checkAgentChangeRevert(s, change)).toEqual(expected);
    expect(conflictsOf(() => revertAgentChange(s, change))).toEqual(expected);
    expect(tables(s)).toEqual(before);
    expect([s.getItem(item)?.id, s.getSave(save.id)?.id, s.getBoard(a.id)!.cover]).toEqual([item, save.id, item]);

    // Once nothing uses it as a cover any more, the undo goes through and leaves no reference behind.
    s.updateBoard(a.id, { cover: null }); s.updateBoard(other.id, { cover: null });
    revertAgentChange(s, change);
    expect([s.getItem(item), s.getSave(save.id), s.getBoard(a.id)!.cover, s.getBoard(other.id)!.cover]).toEqual([null, null, null, null]);
  });

  it("goes through when the same change set the cover, putting the board's cover back", () => {
    const s = fixtureStore(), a = s.createBoard({ title: "A", cover: "lib_00" }), start = tables(s, [a.id]);
    const { item, change } = createItem(s, a.id, (id) => {
      const boardBefore = readBoardRow(s, a.id)!;
      s.updateBoard(a.id, { cover: id });
      return { boards: [{ before: boardBefore, after: readBoardRow(s, a.id)! }] };
    });
    revertAgentChange(s, change);
    expect(tables(s, [a.id])).toEqual(start);
    expect([s.getItem(item), s.getBoard(a.id)!.cover]).toEqual([null, "lib_00"]);
  });

  it("goes through when the same change created the board whose cover it is", () => {
    const s = fixtureStore(), start = tables(s);
    const item = s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Found" }))).id;
    const b = s.createBoard({ title: "New", cover: item });
    const change: StoreAgentChange = {
      v: 2, kind: "store", action: "create_item",
      rows: { ...emptyRowDiffSet(), boards: [{ before: null, after: readBoardRow(s, b.id)! }], items: [{ before: null, after: readItemRow(s, item)! }] },
    };
    revertAgentChange(s, change);
    expect(tables(s)).toEqual(start);
  });
});
