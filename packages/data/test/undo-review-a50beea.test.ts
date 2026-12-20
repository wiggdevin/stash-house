import { describe, expect, it } from "vitest";
import { UndoOutcomeSchema, type StoreAgentChange } from "@stash/schema";
import {
  PickStore, UndoConflictError, checkAgentChangeRevert, copyOrMoveSavesWithChange, createBoardWithChange, ensureAgentFirstTables, mergeBoardsWithChange,
  moveSaveWithChange, putBackEvidenceProblem, readBoardSaveRows, revertAgentChange, revertAgentChangeWithPutBack, updatePicksWithChange,
} from "../src/index";
import { LAST_PLACES_SQL, STATES_AT_SQL } from "../src/row-instances";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/** The review of a50beea (PR #11): blockers B1 to B3 and warnings W1 and W2, each failing on a50beea. */
const refusal = (fn: () => unknown): { entity: string; code: string; message: string }[] => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  return [];
};
const everything = (s: FixtureStore) => Object.fromEntries(["boards", "saves", "canvas_picks", "agent_row_identities"].map((t) => [t, s.db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).all()]));
const saveCount = (s: FixtureStore, boardId: string) => readBoardSaveRows(s, boardId).length;

describe("B1: undo puts a save back only on the board instance it sat on", () => {
  it("refuses a move's undo once the source board was replaced under its id, keeping the destination copy", () => {
    const s = fixtureStore();
    const b = s.createBoard({ title: "Old", isPrivate: true }).id, t = s.createBoard({ title: "Target" }).id;
    const [a] = s.addSaves(b, ["A"]);
    const { change } = copyOrMoveSavesWithChange(s, { boardId: b, destinationId: t, saveIds: [a!.id], move: true });
    expect(change.saveBoards?.map((x) => x.id)).toEqual([b]);
    s.deleteBoard(b);
    s.createBoard({ id: b, title: "Replacement" });
    const was = everything(s);
    expect(checkAgentChangeRevert(s, change).map((c) => [c.entity, c.code])).toEqual([["save", "dependency_missing"]]);
    const conflicts = refusal(() => revertAgentChange(s, change));
    expect(conflicts.map((c) => [c.entity, c.code])).toEqual([["save", "dependency_missing"]]);
    expect(conflicts[0]!.message).toMatch(/deleted and made again/);
    expect(refusal(() => revertAgentChangeWithPutBack(s, change)).map((c) => c.code)).toEqual(["dependency_missing"]);
    expect(everything(s)).toEqual(was);
    expect([saveCount(s, b), saveCount(s, t)]).toEqual([0, 1]);
  });

  it("still undoes a move while the source board is the same instance", () => {
    const s = fixtureStore();
    const b = s.createBoard({ title: "Old" }).id, t = s.createBoard({ title: "Target" }).id;
    const [a] = s.addSaves(b, ["A"]);
    const { change } = copyOrMoveSavesWithChange(s, { boardId: b, destinationId: t, saveIds: [a!.id], move: true });
    const { putBack } = revertAgentChangeWithPutBack(s, change);
    expect([saveCount(s, b), saveCount(s, t)]).toEqual([1, 0]);
    // The put-back puts the copy back on the target: it names the target as it is.
    expect(putBack.saveBoards?.map((x) => x.id)).toEqual([t]);
    revertAgentChange(s, putBack);
    expect([saveCount(s, b), saveCount(s, t)]).toEqual([0, 1]);
  });

  it("allows the board the same undo puts back (a merge that deleted its source)", () => {
    const s = fixtureStore();
    const src = s.createBoard({ title: "Source" }).id, target = s.createBoard({ title: "Target" }).id;
    s.addSaves(src, ["A", "B"]);
    const { change } = mergeBoardsWithChange(s, target, { sourceIds: [src], deleteSources: true });
    expect(change.saveBoards?.map((x) => x.id)).toEqual([src]);
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    const { putBack } = revertAgentChangeWithPutBack(s, change);
    expect([saveCount(s, src), saveCount(s, target)]).toEqual([2, 0]);
    revertAgentChange(s, putBack);
    expect([saveCount(s, target)]).toEqual([2]);
  });

  it("refuses the merge's undo when a board was made again under the source id since", () => {
    const s = fixtureStore();
    const src = s.createBoard({ title: "Source" }).id, target = s.createBoard({ title: "Target" }).id;
    s.addSaves(src, ["A"]);
    const { change } = mergeBoardsWithChange(s, target, { sourceIds: [src], deleteSources: true });
    s.createBoard({ id: src, title: "Again" });
    expect(checkAgentChangeRevert(s, change).map((c) => [c.entity, c.code])).toContainEqual(["board", "occupied"]);
  });

  it("refuses as unsupported a record that would put a save on a board without naming the board's instance", () => {
    const s = fixtureStore();
    const b = s.createBoard({ title: "Old" }).id, t = s.createBoard({ title: "Target" }).id;
    const [a] = s.addSaves(b, ["A"]);
    const { change } = copyOrMoveSavesWithChange(s, { boardId: b, destinationId: t, saveIds: [a!.id], move: true });
    const { saveBoards: _saveBoards, ...older } = change;
    const conflicts = refusal(() => revertAgentChange(s, older as StoreAgentChange));
    expect(conflicts.map((c) => [c.entity, c.code])).toEqual([["save", "unsupported"]]);
    expect(putBackEvidenceProblem(older)).toBe(conflicts[0]!.message);
    expect([saveCount(s, b), saveCount(s, t)]).toEqual([0, 1]);
  });
});

describe("B2: a changed placement without placement evidence is refused", () => {
  it("refuses an identity-only reorder as unsupported by every path, writing nothing", () => {
    const s = fixtureStore(), p = new PickStore(s);
    s.registerCanvas("cv", "Canvas");
    for (const itemId of ["A", "B"]) p.add("cv", { itemId });
    const { change } = updatePicksWithChange(s, "cv", (w) => w.reorder([{ itemId: "B" }, { itemId: "A" }]));
    for (const d of change.rows.picks) { delete d.before!.placedBy; delete d.after!.placedBy; }
    const was = everything(s);
    expect(putBackEvidenceProblem(change)).toMatch(/order change that placed them/);
    expect(checkAgentChangeRevert(s, change).map((c) => c.code)).toEqual(["unsupported", "unsupported"]);
    expect(refusal(() => revertAgentChange(s, change)).map((c) => c.code)).toEqual(["unsupported", "unsupported"]);
    expect(refusal(() => revertAgentChangeWithPutBack(s, change)).map((c) => c.code)).toEqual(["unsupported", "unsupported"]);
    expect(everything(s)).toEqual(was);
    expect(p.list("cv").map((x) => x.itemId)).toEqual(["B", "A"]);
  });

  it("refuses a board reorder whose boards lack placedBy, and leaves unchanged places alone", () => {
    const s = fixtureStore();
    const { change } = createBoardWithChange(s, { title: "Y" });
    // A title edit with no placedBy: its place did not change, so it needs none.
    const edit = { ...change, action: "update_board" as const, rows: { ...change.rows, boards: [{ before: { ...change.rows.boards[0]!.after!, title: "Was" }, after: change.rows.boards[0]!.after! }] } };
    for (const d of edit.rows.boards) { delete d.before.placedBy; delete d.after.placedBy; }
    expect(putBackEvidenceProblem(edit)).toBeNull();
    const moved = { ...edit, rows: { ...edit.rows, boards: [{ before: { ...edit.rows.boards[0]!.before, ord: 7 }, after: edit.rows.boards[0]!.after }] } };
    expect(putBackEvidenceProblem(moved)).toMatch(/order change that placed them/);
    expect(checkAgentChangeRevert(s, moved).map((c) => c.code)).toEqual(["unsupported"]);
  });
});

describe("B3: reading the position log is one primary-key lookup per row", () => {
  /** Every step on agent_row_positions (p, q, n) a primary-key search that includes row_key, and the key list the outer loop. */
  const planProblems = (s: FixtureStore, sql: string): string[] => {
    const steps = (s.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("[]", "save", 1) as { detail: string }[]).map((r) => r.detail);
    const problems = steps.filter((d) => /\b(p|q|n)\b/.test(d) && !(/^SEARCH (p|q|n) USING PRIMARY KEY/.test(d) && d.includes("row_key=?")));
    if (!/^SCAN k\b/.test(steps[0] ?? "")) problems.push(`outer loop: ${steps[0]}`);
    return problems;
  };
  it("uses the primary key for every position-log step, with the key list outermost", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    expect(planProblems(s, LAST_PLACES_SQL)).toEqual([]);
    expect(planProblems(s, STATES_AT_SQL)).toEqual([]);
  });
});

describe("W1: no position history is kept from before the first change", () => {
  const removalsAtZero = (s: FixtureStore) => (s.db.prepare("SELECT count(*) AS n FROM agent_row_positions WHERE seq=0").get() as { n: number }).n;
  it("drops obsolete sequence-zero positions, and keeps removals logged once changes are numbered", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }).id;
    const rows = s.addSaves(b, Array.from({ length: 100 }, (_, i) => `lib_${i}`));
    s.removeSaves(rows.map((r) => r.id));
    expect(removalsAtZero(s)).toBe(0);
    const [x] = s.addSaves(b, ["lib_x"]);
    createBoardWithChange(s, { title: "Numbered" });
    s.removeSaves([x!.id]);
    expect(s.db.prepare("SELECT seq, identity FROM agent_row_positions WHERE row_key=? ORDER BY seq").all(x!.id)).toEqual([{ seq: 0, identity: expect.any(String) }, { seq: 1, identity: null }]);
  });

  it("replaces the version 1 removal trigger of an existing store", () => {
    const s = fixtureStore();
    s.ensureAgentFirstTables();
    s.db.exec(`DROP TRIGGER agent_instance_v2_saves_out;
CREATE TRIGGER agent_instance_v1_saves_out AFTER DELETE ON saves BEGIN
  DELETE FROM agent_row_identities WHERE workspace_id=OLD.workspace_id AND entity='save' AND row_key=OLD.id;
  INSERT OR REPLACE INTO agent_row_positions (workspace_id, entity, row_key, seq, identity, placed_by, group_key, order_key) VALUES (OLD.workspace_id, 'save', OLD.id, COALESCE((SELECT n FROM agent_change_seq WHERE workspace_id=OLD.workspace_id), 0), NULL, NULL, OLD.board_id, NULL);
END;`);
    ensureAgentFirstTables(s.db);
    const triggers = (s.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'agent_instance_%_saves_out'").all() as { name: string }[]).map((r) => r.name);
    expect(triggers).toEqual(["agent_instance_v2_saves_out"]);
    const b = s.createBoard({ title: "B" }).id, rows = s.addSaves(b, ["lib_1", "lib_2"]);
    s.removeSaves(rows.map((r) => r.id));
    expect(removalsAtZero(s)).toBe(0);
  });
});

describe("W2: conflicts fit their response schema", () => {
  it("returns a valid refusal for long child IDs, with the entity, id and code whole", () => {
    const s = fixtureStore();
    const { board, change } = createBoardWithChange(s, { title: "Parent" });
    for (const x of ["a", "b", "c"]) s.createBoard({ id: x.repeat(180), title: x, parentId: board.id });
    const conflicts = checkAgentChangeRevert(s, change);
    expect(UndoOutcomeSchema.safeParse({ ok: false, conflicts }).success).toBe(true);
    expect(conflicts.map((c) => [c.entity, c.id, c.code])).toEqual([["board", board.id, "dependents_added"]]);
    expect(conflicts[0]!.message.length).toBe(500);
    expect(conflicts[0]!.message.endsWith("\u2026")).toBe(true);
    expect(refusal(() => revertAgentChange(s, change))).toEqual(conflicts);
  });
});
