import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema, StoreAgentChangeSchema, emptyRowDiffSet, parseAgentChange, type StashItem, type StoreAgentChange } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  PickStore, UndoConflictError, buildUserItem, checkAgentChangeRevert, createItemWithChange, deleteItemWithChange, readBoardRow, revertAgentChange, setFavorite,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

afterEach(() => { vi.useRealTimers(); });

/** Every row of every table an undo here can touch, exactly as stored. */
function tables(s: FixtureStore) {
  s.ensureAgentFirstTables();
  const all = (sql: string) => s.db.prepare(sql).all().map((r) => ({ ...r }));
  return {
    boards: all("SELECT * FROM boards ORDER BY id"), saves: all("SELECT * FROM saves ORDER BY id"), items: all("SELECT * FROM items ORDER BY id"),
    memberships: all("SELECT * FROM memberships ORDER BY kit_id, item_id"), picks: all("SELECT * FROM canvas_picks ORDER BY canvas_id, item_id"),
    favorites: all("SELECT * FROM favorites ORDER BY user_id, item_id"),
  };
}
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const conflictsOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  throw new Error("expected an undo conflict");
};
const codes = (cs: readonly { entity: string; id: string; code: string }[]) => cs.map((c) => [c.entity, c.id, c.code]);
type Recipe = Extract<StashItem, { kind: "recipe" }>;
/** A recipe of the person's own whose first step names `itemId`. */
function recipeNaming(s: FixtureStore, itemId: string): Recipe {
  const recipe = buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.recipe));
  if (recipe.kind !== "recipe") throw new Error("expected a recipe");
  const [first, ...rest] = recipe.payload.steps;
  return s.putItem({ ...recipe, payload: { ...recipe.payload, steps: [{ ...first!, refs: [{ itemId, part: null }] }, ...rest] } }) as Recipe;
}

describe("undo never deletes an item that later work points at", () => {
  it("refuses to delete a created item a recipe saved since names, or someone made a favorite, and writes nothing", () => {
    const s = fixtureStore(), made = buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Agent made" }));
    const { change } = createItemWithChange(s, made);
    const recipe = recipeNaming(s, made.id);
    setFavorite(s, made.id, true);
    const frozen = tables(s);
    expect(codes(checkAgentChangeRevert(s, change))).toEqual([["item", made.id, "dependents_added"], ["item", made.id, "dependents_added"]]);
    expect(conflictsOf(() => revertAgentChange(s, change)).map((c) => c.message)).toEqual([
      `item ${made.id} is used by item ${recipe.id} since this change`, `item ${made.id} was made a favorite since this change`,
    ]);
    expect(tables(s)).toEqual(frozen);
    // Once the recipe and the favorite let go of it, undo deletes it.
    setFavorite(s, made.id, false);
    s.putItem({ ...recipe, payload: { ...recipe.payload, steps: recipe.payload.steps.map((st) => ({ ...st, refs: [] })) } });
    revertAgentChange(s, change);
    expect(s.getItem(made.id)).toBeNull();
  });
});

describe("undo never makes a board its own ancestor", () => {
  it("refuses to put a board back under a board that was moved inside it since", () => {
    const s = fixtureStore(), p = s.createBoard({ title: "P" }), q = s.createBoard({ title: "Q", parentId: p.id });
    const before = readBoardRow(s, q.id)!;
    s.updateBoard(q.id, { parentId: null }); // the agent's update_board: Q to the root
    const change: StoreAgentChange = StoreAgentChangeSchema.parse({
      v: 2, kind: "store", action: "update_board", rows: { ...emptyRowDiffSet(), boards: [{ before, after: readBoardRow(s, q.id) }] },
      parentBoards: [{ id: p.id, identity: readBoardRow(s, p.id)!.identity! }],
    });
    s.updateBoard(p.id, { parentId: q.id }); // a person puts P inside Q
    const frozen = tables(s);
    expect(codes(checkAgentChangeRevert(s, change))).toEqual([["board", q.id, "dependents_added"]]);
    expect(conflictsOf(() => revertAgentChange(s, change)).map((c) => c.message)).toEqual([`board ${p.id} is inside board ${q.id} now; putting ${q.id} back under ${p.id} would make a loop`]);
    expect(tables(s)).toEqual(frozen);
    s.updateBoard(p.id, { parentId: null });
    revertAgentChange(s, change);
    expect(readBoardRow(s, q.id)!.parentId).toBe(p.id);
  });
});

describe("undo restores item rows only as valid items", () => {
  it("does not read a deleted item's snapshot that is not JSON, or is another item, as a change", () => {
    const s = fixtureStore(), id = userItem(s, "Gone");
    const { change } = deleteItemWithChange(s, id)!;
    const withJson = (json: string) => ({ ...change, rows: { ...change.rows, items: [{ before: { ...change.rows.items[0]!.before!, json }, after: null }] } });
    for (const json of ["{bad", "[1]", JSON.stringify({ ...JSON.parse(change.rows.items[0]!.before!.json), id: `u_${"f".repeat(32)}` }), JSON.stringify({ ...JSON.parse(change.rows.items[0]!.before!.json), kind: "image" })]) {
      expect(parseAgentChange(withJson(json) as unknown as Record<string, unknown>).version).toBe("invalid");
      const frozen = tables(s);
      expect(() => revertAgentChange(s, withJson(json) as StoreAgentChange)).toThrow();
      expect(tables(s)).toEqual(frozen);
    }
    expect(s.listItems()).toEqual([]);
  });

  it("refuses, writing nothing, to restore item JSON that is not a valid item, and keeps the stored text verbatim otherwise", () => {
    const s = fixtureStore(), id = userItem(s, "Gone"), other = userItem(s, "Stays");
    const { change } = deleteItemWithChange(s, id)!;
    const bare = { ...change, rows: { ...change.rows, items: [{ before: { ...change.rows.items[0]!.before!, json: JSON.stringify({ id, kind: "link" }) }, after: null }] } };
    expect(parseAgentChange(bare as unknown as Record<string, unknown>).version).toBe(2);
    const frozen = tables(s);
    expect(codes(checkAgentChangeRevert(s, bare))).toEqual([["item", id, "unsupported"]]);
    expect(codes(conflictsOf(() => revertAgentChange(s, bare)))).toEqual([["item", id, "unsupported"]]);
    expect(tables(s)).toEqual(frozen);
    expect(s.listItems().map((i) => i.id)).toEqual([other]);
    revertAgentChange(s, change);
    expect(String(s.db.prepare("SELECT json FROM items WHERE id=?").get(id)!.json)).toBe(change.rows.items[0]!.before!.json);
  });
});

describe("undo puts canvas picks back only on a live canvas", () => {
  const at = (iso: string) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(iso)); };
  /** A store with item `item` picked on canvas cv1 (and `other` picked beside it). */
  function pickedOnCanvas() {
    const s = fixtureStore(), item = userItem(s, "Picked"), other = userItem(s, "Also picked");
    s.registerCanvas("cv1", "Canvas");
    new PickStore(s).add("cv1", { itemId: item, part: null, role: "hero" });
    new PickStore(s).add("cv1", { itemId: other, part: null, role: "detail" });
    return { s, item, picksBefore: tables(s).picks };
  }
  const refusedPick = (s: FixtureStore, change: StoreAgentChange, item: string) => {
    const frozen = tables(s);
    expect(codes(checkAgentChangeRevert(s, change))).toEqual([["pick", `cv1/${item}/`, "dependency_missing"]]);
    expect(conflictsOf(() => revertAgentChange(s, change)).map((c) => c.message)).toEqual(["canvas cv1 of a canvas pick was deleted after this change"]);
    expect(tables(s)).toEqual(frozen);
  };
  const putBack = (s: FixtureStore, change: StoreAgentChange, item: string, picksBefore: unknown) => {
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    revertAgentChange(s, change);
    expect(s.getItem(item)?.id).toBe(item);
    expect(tables(s).picks).toEqual(picksBefore);
  };

  it("refuses to put a pick back on a canvas deleted after the change, a second later or in the same millisecond", () => {
    for (const deletedAt of ["2026-12-19T12:00:01.000Z", "2026-12-19T12:00:00.000Z"]) {
      at("2026-12-19T12:00:00.000Z");
      const { s, item } = pickedOnCanvas();
      const { change } = deleteItemWithChange(s, item)!;
      expect(change.rows.picks).toHaveLength(1);
      expect(change.deletedCanvases).toEqual([]);
      at(deletedAt);
      expect(s.deleteCanvas("cv1")).toBe(true);
      refusedPick(s, change, item);
    }
  });

  it("puts a pick back on a canvas that was already deleted when the change removed it, a second before or in the same millisecond", () => {
    for (const deletedAt of ["2026-12-19T11:59:59.000Z", "2026-12-19T12:00:00.000Z"]) {
      at(deletedAt);
      const { s, item, picksBefore } = pickedOnCanvas();
      expect(s.deleteCanvas("cv1")).toBe(true);
      at("2026-12-19T12:00:00.000Z");
      const { change } = deleteItemWithChange(s, item)!;
      expect(change.deletedCanvases).toEqual([{ canvasId: "cv1", deletedAt, restores: 0 }]);
      putBack(s, change, item, picksBefore);
    }
  });

  it("refuses when the canvas deleted before the change was restored and deleted again since, at the same timestamp or a later one", () => {
    for (const again of ["2026-12-19T12:00:00.000Z", "2026-12-19T12:00:01.000Z"]) {
      at("2026-12-19T12:00:00.000Z");
      const { s, item } = pickedOnCanvas();
      expect(s.deleteCanvas("cv1")).toBe(true);
      const { change } = deleteItemWithChange(s, item)!;
      expect(change.deletedCanvases).toEqual([{ canvasId: "cv1", deletedAt: "2026-12-19T12:00:00.000Z", restores: 0 }]);
      expect(s.restoreCanvas("cv1")).toBe(true);
      at(again);
      expect(s.deleteCanvas("cv1")).toBe(true); // a second deletion, its stamp the same as the first's or not
      refusedPick(s, change, item);
    }
  });

  it("puts a pick back while the canvas is still under the deletion it had at the change, after earlier restores too", () => {
    at("2026-12-19T12:00:00.000Z");
    const { s, item, picksBefore } = pickedOnCanvas();
    expect([s.deleteCanvas("cv1"), s.restoreCanvas("cv1"), s.deleteCanvas("cv1")]).toEqual([true, true, true]); // all before the change
    const { change } = deleteItemWithChange(s, item)!;
    expect(change.deletedCanvases).toEqual([{ canvasId: "cv1", deletedAt: "2026-12-19T12:00:00.000Z", restores: 1 }]);
    s.restoreCanvas("other"); // another canvas's restore (none here) changes nothing
    putBack(s, change, item, picksBefore);
  });

  it("reads a deletedCanvases entry without a restore count as none, refusing once the canvas was restored", () => {
    at("2026-12-19T12:00:00.000Z");
    for (const restoredSince of [false, true]) {
      const { s, item, picksBefore } = pickedOnCanvas();
      expect(s.deleteCanvas("cv1")).toBe(true);
      const recorded = deleteItemWithChange(s, item)!.change;
      const change = { ...recorded, deletedCanvases: recorded.deletedCanvases!.map(({ restores: _r, ...c }) => c) };
      expect(parseAgentChange(change as unknown as Record<string, unknown>).version).toBe(2);
      if (!restoredSince) { putBack(s, change, item, picksBefore); continue; }
      expect([s.restoreCanvas("cv1"), s.deleteCanvas("cv1")]).toEqual([true, true]);
      refusedPick(s, change, item);
    }
  });

  it("reads a change recorded without deletedCanvases by time, refusing a deletion in the change's own millisecond", () => {
    at("2026-12-19T12:00:00.000Z");
    const early = pickedOnCanvas();
    at("2026-12-19T11:59:59.999Z");
    expect(early.s.deleteCanvas("cv1")).toBe(true);
    at("2026-12-19T12:00:00.000Z");
    const { deletedCanvases: _a, ...older } = deleteItemWithChange(early.s, early.item)!.change;
    putBack(early.s, older, early.item, early.picksBefore);

    const tie = pickedOnCanvas();
    expect(tie.s.deleteCanvas("cv1")).toBe(true);
    const { deletedCanvases: _b, ...olderTie } = deleteItemWithChange(tie.s, tie.item)!.change;
    refusedPick(tie.s, olderTie, tie.item);
  });
});

describe("undo puts an item back only with the items it names", () => {
  it("refuses to restore a recipe whose named item an undo has deleted since, and writes nothing", () => {
    const s = fixtureStore(), made = buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Agent made" }));
    const { change: created } = createItemWithChange(s, made);
    const recipe = recipeNaming(s, made.id);
    const { change: removed } = deleteItemWithChange(s, recipe.id)!; // the agent deletes the recipe
    revertAgentChange(s, created); // nothing names the made item now, so undo deletes it
    expect(s.getItem(made.id)).toBeNull();
    const frozen = tables(s);
    expect(codes(checkAgentChangeRevert(s, removed))).toEqual([["item", recipe.id, "dependency_missing"]]);
    expect(conflictsOf(() => revertAgentChange(s, removed)).map((c) => c.message)).toEqual([`item ${made.id} that item ${recipe.id} uses is gone`]);
    expect(tables(s)).toEqual(frozen);
  });

  it("restores a recipe whose named item was already gone when the change deleted it, naming it as before", () => {
    const s = fixtureStore(), gone = userItem(s, "Gone first"), recipe = recipeNaming(s, gone);
    expect(s.deleteItem(gone)).not.toBeNull(); // a person deletes the named item; the recipe keeps naming it
    const { change } = deleteItemWithChange(s, recipe.id)!;
    expect(change.missingItems).toEqual([gone]);
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    revertAgentChange(s, change);
    expect(String(s.db.prepare("SELECT json FROM items WHERE id=?").get(recipe.id)!.json)).toBe(change.rows.items[0]!.before!.json);
  });
});
