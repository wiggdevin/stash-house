import { afterEach, describe, expect, it } from "vitest";
import { AGENT_CHANGE_ROWS_MAX, CreateItemInputSchema, PICKS_MAX } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  AgentChangeTooLargeError, PickStore, StoreAccessError, UndoConflictError, buildUserItem, checkAgentChangeRevert, deleteSavedItemsWithChange,
  isAgentChangeTooLargeError, mergeBoardsWithChange, moveSaveWithChange, previewDeleteSaves, removeSavesWithChange, revertAgentChange,
} from "../src/index";
import { fixtureMember, fixtureStore, type FixtureStore } from "./fixture-store";

const mode = process.env.STASH_AUTH_MODE;
afterEach(() => { if (mode === undefined) delete process.env.STASH_AUTH_MODE; else process.env.STASH_AUTH_MODE = mode; });

function tables(s: FixtureStore) {
  s.ensureAgentFirstTables();
  const all = (sql: string) => s.db.prepare(sql).all().map((r) => ({ ...r }));
  return {
    boards: all("SELECT * FROM boards ORDER BY id"), saves: all("SELECT * FROM saves ORDER BY id"), items: all("SELECT * FROM items ORDER BY id"),
    memberships: all("SELECT * FROM memberships ORDER BY kit_id, item_id"), picks: all("SELECT * FROM canvas_picks ORDER BY canvas_id, item_id"),
  };
}
/** Waits for the clock's next millisecond, so rows saved now are saved after the change just made (its `at`). */
const nextMillisecond = () => { const t = Date.now(); while (Date.now() <= t) { /* under a millisecond */ } };
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const conflictsOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  throw new Error("expected an undo conflict");
};

describe("change size", () => {
  it("refuses a merge too large to record before writing anything, and keeps the smaller merge undoable", () => {
    const s = fixtureStore(), target = s.createBoard({ title: "Target" }), big = s.createBoard({ title: "Big" });
    s.addSaves(big.id, ["lib_00"]);
    // One save plus half the cap: kept sources record each once, deleted sources twice (added, and removed with the board).
    s.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at)
      SELECT ?, ?, 's_big_' || i, ?, 'lib_00', 'p' || i, printf('b%05d', i), NULL, '2026-01-01T00:00:00.000Z' FROM n`)
      .run(AGENT_CHANGE_ROWS_MAX / 2, s.scope.workspaceId, s.scope.userId, big.id);
    const frozen = tables(s);
    let thrown: unknown;
    try { mergeBoardsWithChange(s, target.id, { sourceIds: [big.id], deleteSources: true }); } catch (e) { thrown = e; }
    expect(isAgentChangeTooLargeError(thrown)).toBe(true);
    expect(thrown).toMatchObject({ status: 413, action: "merge_boards", rows: AGENT_CHANGE_ROWS_MAX + 2 });
    expect(thrown).toBeInstanceOf(AgentChangeTooLargeError);
    expect(tables(s)).toEqual(frozen);

    const kept = mergeBoardsWithChange(s, target.id, { sourceIds: [big.id], deleteSources: false });
    expect(kept.change.rows.saves).toHaveLength(AGENT_CHANGE_ROWS_MAX / 2 + 1);
    revertAgentChange(s, kept.change);
    expect(s.listSaves(target.id)).toEqual([]);
  }, 30_000); // Writes tens of thousands of rows: slow on a busy machine, and speed is not what it checks.

  it("records and restores boards whose titles are longer than the route allows", () => {
    const s = fixtureStore(), target = s.createBoard({ title: "Target" }), long = s.createBoard({ title: "Long ".repeat(120) });
    s.addSaves(long.id, ["lib_01"]);
    const { change } = mergeBoardsWithChange(s, target.id, { sourceIds: [long.id], deleteSources: true });
    expect(change.rows.boards[0]!.before!.title).toHaveLength(600);
    revertAgentChange(s, change);
    expect(s.getBoard(long.id)!.title).toBe("Long ".repeat(120));
  });
});

describe("authorization of edits", () => {
  it("lets a member undo their reorder of saves another member made, but not a removal of them", () => {
    const s = fixtureStore(), member = fixtureMember(s, "u_member"), board = s.createBoard({ title: "Shared" });
    const saves = s.addSaves(board.id, ["lib_00", "lib_01", "lib_02"]);
    const { change } = moveSaveWithChange(member, saves[2]!.id, null, saves[0]!.id);
    const removed = removeSavesWithChange(s, [saves[1]!.id]).change;
    process.env.STASH_AUTH_MODE = "google";
    expect(() => revertAgentChange(member, removed)).toThrow(StoreAccessError);
    revertAgentChange(member, change);
    expect(s.listSaves(board.id).map((x) => x.id)).toEqual([saves[0]!.id, saves[2]!.id]);
  });
});

describe("restoring into a board or canvas that changed", () => {
  it("keeps a put-back save before a save that took its order key since", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), saves = s.addSaves(board.id, ["lib_00", "lib_01"]);
    const { change } = removeSavesWithChange(s, [saves[1]!.id]);
    nextMillisecond();
    const [later] = s.addSaves(board.id, ["lib_02"]);
    expect(later!.order).toBe(saves[1]!.order);
    revertAgentChange(s, change);
    const after = s.listSaves(board.id);
    expect(after.map((x) => x.id)).toEqual([saves[0]!.id, saves[1]!.id, later!.id]);
    expect(new Set(after.map((x) => x.order)).size).toBe(3);
    expect(after[1]).toEqual({ ...saves[1], order: after[1]!.order });
  });

  it("refuses to put back a canvas pick once the canvas is full", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), item = userItem(s, "Picked");
    const [save] = s.addSaves(board.id, [item]);
    s.registerCanvas("cv1", "Canvas");
    new PickStore(s).add("cv1", { itemId: item, part: null, role: "hero" });
    const { confirmation } = previewDeleteSaves(s, { boardId: board.id, saveIds: [save!.id] });
    const { change } = deleteSavedItemsWithChange(s, { boardId: board.id, saveIds: [save!.id], confirmation });
    const fill = (from: number, to: number) => s.db.prepare(`WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO canvas_picks (workspace_id, canvas_id, item_id, part, role, ord, created_at)
      SELECT ?, 'cv1', 'lib_' || printf('%02d', i), '', NULL, i, '2026-01-01T00:00:00.000Z' FROM n`).run(from, to, s.scope.workspaceId);
    fill(1, PICKS_MAX - 1);
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    fill(PICKS_MAX, PICKS_MAX);
    const frozen = tables(s);
    expect(conflictsOf(() => revertAgentChange(s, change)).map((c) => [c.entity, c.id, c.code])).toEqual([["pick", "cv1", "occupied"]]);
    expect(tables(s)).toEqual(frozen);
  });
});
