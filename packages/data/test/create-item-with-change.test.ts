import { afterEach, describe, expect, it } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { ItemExistsError, StoreAccessError, UndoConflictError, buildUserItem, createItemWithChange, isItemExistsError, revertAgentChange } from "../src/index";
import { fixtureMember, fixtureStore, type FixtureStore } from "./fixture-store";

const mode = process.env.STASH_AUTH_MODE;
afterEach(() => { if (mode === undefined) delete process.env.STASH_AUTH_MODE; else process.env.STASH_AUTH_MODE = mode; });

/** Every row an item create can touch, exactly as stored (boards' edit stamps optionally masked). */
function tables(s: FixtureStore, ignoreBoardUpdatedAt: string[] = []) {
  const all = (sql: string) => s.db.prepare(sql).all().map((r) => ({ ...r }));
  return {
    boards: all("SELECT * FROM boards ORDER BY id").map((b) => (ignoreBoardUpdatedAt.includes(String(b.id)) ? { ...b, updated_at: "*" } : b)),
    saves: all("SELECT * FROM saves ORDER BY id"),
    items: all("SELECT * FROM items ORDER BY id"),
  };
}
const newItem = (title = "Found") => buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }));
const conflictsOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  throw new Error("expected an undo conflict");
};

describe("createItemWithChange", () => {
  it("records the new item and its save on the board, and undo removes exactly those", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" });
    s.addSaves(b.id, ["lib_00"]);
    const start = tables(s, [b.id]), item = newItem();
    const res = createItemWithChange(s, item, b.id);
    expect([res.item.id, res.saves.map((x) => x.itemId), s.getItem(item.id)?.id]).toEqual([item.id, [item.id], item.id]);
    expect(res.change).toMatchObject({ v: 2, kind: "store", action: "create_item" });
    expect(res.change.rows.items).toEqual([{ before: null, after: expect.objectContaining({ id: item.id, kind: item.kind }) }]);
    expect(res.change.rows.saves).toEqual([{ before: null, after: expect.objectContaining({ id: res.saves[0]!.id, boardId: b.id, itemId: item.id }) }]);
    revertAgentChange(s, res.change);
    expect(tables(s, [b.id])).toEqual(start);
  });

  it("records only the item without a board", () => {
    const s = fixtureStore(), start = tables(s), item = newItem();
    const res = createItemWithChange(s, item);
    expect([res.saves, res.change.rows.saves, res.change.rows.items.length]).toEqual([[], [], 1]);
    revertAgentChange(s, res.change);
    expect(tables(s)).toEqual(start);
  });

  it("refuses an undo once the item was saved to another board, writing nothing", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), other = s.createBoard({ title: "Other" }), item = newItem();
    const { change } = createItemWithChange(s, item, b.id);
    s.addSaves(other.id, [item.id]);
    const before = tables(s);
    expect(conflictsOf(() => revertAgentChange(s, change)).map((c) => [c.entity, c.id, c.code])).toEqual([["item", item.id, "dependents_added"]]);
    expect(tables(s)).toEqual(before);
  });

  it("refuses an undo once the item was edited, writing nothing", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), item = newItem();
    const { change } = createItemWithChange(s, item, b.id);
    s.putItem({ ...s.getItem(item.id)!, title: "Renamed by a person" });
    const before = tables(s);
    expect(conflictsOf(() => revertAgentChange(s, change)).map((c) => [c.entity, c.id, c.code])).toEqual([["item", item.id, "changed"]]);
    expect(tables(s)).toEqual(before);
  });

  it("writes nothing for an item the store already holds or a board it cannot save to", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), item = newItem();
    createItemWithChange(s, item, b.id);
    const before = tables(s);
    let err: unknown;
    try { createItemWithChange(s, { ...item, title: "Overwrite" }, b.id); } catch (e) { err = e; }
    expect([err instanceof ItemExistsError, isItemExistsError(err), (err as ItemExistsError).status]).toEqual([true, true, 409]);
    expect(() => createItemWithChange(s, newItem("Nowhere"), "b_missing")).toThrow("unknown user board");
    expect(tables(s)).toEqual(before);
  });

  it("is undone by the owner only in a shared workspace, like any item create", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), member = fixtureMember(s, "u_member");
    const { change } = createItemWithChange(member, newItem(), b.id);
    process.env.STASH_AUTH_MODE = "google";
    const before = tables(s);
    expect(() => revertAgentChange(member, change)).toThrow(StoreAccessError);
    expect(tables(s)).toEqual(before);
    revertAgentChange(s, change);
  });
});
