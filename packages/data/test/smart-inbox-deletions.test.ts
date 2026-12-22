// F7 inbox membership, F8 smart-board storage and refusals, F9 multi-board delete with exact undo.
import { describe, expect, it, vi } from "vitest";
import { AGENT_CHANGE_ROWS_MAX, CreateItemInputSchema, MADE_BOARD_ID } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  BatchSavesError, BoardToolError, SMART_REFUSALS, Store, UndoConflictError, buildUserItem, copyOrMoveSaves, createSmartBoard,
  deleteBoardsWithUndo, dismissInboxItems, duplicateBoard, isBoardDeletionError, isSmartBoardError, listUnfiledItemIds, mergeBoards,
  previewBoardDeletion, readSmartBoard, readSmartBoards, readSmartPicks, restoreInboxItems, setSmartPick, smartInputsStamp, undoBoardDeletion, updateSmartRule,
} from "../src/index";
import type { BoardDeletionError } from "../src/board-deletions";
import { expectStatus, fixtureMember, fixtureStore, type FixtureStore } from "./fixture-store";

const item = (s: Store, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title })));
const RULE = JSON.stringify({ q: "poster" });
const rows = (s: FixtureStore, table: string) => s.db.prepare(`SELECT * FROM ${table} WHERE workspace_id=? ORDER BY rowid`).all(s.scope.workspaceId);

describe("F7 inbox membership", () => {
  it("follows file, unfile, board delete and its undo; newest first", () => {
    const s = fixtureStore();
    try {
      const a = item(s, "a"), b = item(s, "b"), c = item(s, "c");
      expect(listUnfiledItemIds(s)).toEqual([c.id, b.id, a.id]);
      const board = s.createBoard({ title: "B" });
      const [save] = s.addSaves(board.id, [a.id]);
      s.addSaves(board.id, [b.id], "palette"); // a part save files the item too
      expect(listUnfiledItemIds(s)).toEqual([c.id]);
      s.removeSaves([save!.id]);
      expect(listUnfiledItemIds(s)).toEqual([c.id, a.id]);
      s.addSaves(board.id, [a.id]);
      const del = deleteBoardsWithUndo(s, [board.id], null);
      expect(listUnfiledItemIds(s)).toEqual([c.id, b.id, a.id]);
      undoBoardDeletion(s, del.undoId!);
      expect(listUnfiledItemIds(s)).toEqual([c.id]);
    } finally { s.db.close(); }
  });

  it("leaves out Made items, and files an item an older release saved onto a smart board (it counts as pinned there)", () => {
    const s = fixtureStore();
    try {
      const made = item(s, "made"), stray = item(s, "stray");
      s.registerCanvas("c1", "c1");
      s.db.prepare("INSERT INTO makes (workspace_id,created_by,id,canvas_id,frame_id,make_type,title,status,item_id,rev,json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'saved',?,0,'{}',?,?)")
        .run(s.scope.workspaceId, s.scope.userId, "mk_1", "c1", "f1", "poster", "t", made.id, "2026-01-01", "2026-01-01");
      const smart = createSmartBoard(s, { title: "Smart" }, RULE);
      const plain = s.createBoard({ title: "P" });
      s.addSaves(plain.id, [stray.id]);
      s.db.prepare("UPDATE saves SET board_id=? WHERE workspace_id=? AND item_id=?").run(smart.id, s.scope.workspaceId, stray.id);
      expect([listUnfiledItemIds(s), s.listSaves(smart.id).map((x) => x.itemId)]).toEqual([[], [stray.id]]);
    } finally { s.db.close(); }
  });

  it("dismiss hides without deleting, undo brings it back, and both stay inside the workspace", () => {
    const s = fixtureStore();
    try {
      const a = item(s, "a"), b = item(s, "b");
      expect(dismissInboxItems(s, [a.id, a.id, "u_missing"])).toEqual([a.id]);
      expect(dismissInboxItems(s, [a.id])).toEqual([]);
      expect([listUnfiledItemIds(s), listUnfiledItemIds(s, { dismissed: true }), s.getItem(a.id)?.id]).toEqual([[b.id], [a.id], a.id]);
      s.db.prepare("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_other', 'Other', 0)").run();
      const member = fixtureMember(s, "user_other");
      s.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('ws_other',?,'owner',0,0)").run(member.scope.userId);
      const other = new Store({ workspaceId: "ws_other", userId: member.scope.userId }, s.db);
      expect([listUnfiledItemIds(other), dismissInboxItems(other, [b.id]), restoreInboxItems(other, [a.id])]).toEqual([[], [], []]);
      expect(restoreInboxItems(s, [a.id])).toEqual([a.id]);
      expect(listUnfiledItemIds(s)).toEqual([b.id, a.id]);
    } finally { s.db.close(); }
  });
});

describe("F8 smart boards in the store", () => {
  it("refuses save-into, reorder, merge and duplicate with a plain message; removing stray saves still works", () => {
    const s = fixtureStore();
    try {
      const a = item(s, "a"), b = item(s, "b");
      const smart = createSmartBoard(s, { title: "Smart" }, RULE), plain = s.createBoard({ title: "Plain" });
      s.addSaves(plain.id, [a.id, b.id]);
      expectStatus(() => s.addSaves(smart.id, [a.id]), 409, isSmartBoardError);
      expect(() => s.addSaves(smart.id, [a.id])).toThrow(SMART_REFUSALS.save);
      expectStatus(() => copyOrMoveSaves(s, { boardId: plain.id, destinationId: smart.id, saveIds: s.listSaves(plain.id).map((x) => x.id), move: false }), 409, (e) => e instanceof BatchSavesError);
      expectStatus(() => mergeBoards(s, smart.id, { sourceIds: [plain.id], deleteSources: false }, { preview: true }), 409, (e) => e instanceof BoardToolError);
      expectStatus(() => mergeBoards(s, plain.id, { sourceIds: [smart.id], deleteSources: false }, { preview: true }), 409, (e) => e instanceof BoardToolError);
      expectStatus(() => duplicateBoard(s, smart.id, {}, { preview: true }), 409, (e) => e instanceof BoardToolError);
      // An old release could have written a save in; reorder is refused, removal is allowed.
      s.db.prepare("INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at) SELECT workspace_id, created_by, 's_stray', ?, item_id, part, 'a0', note, saved_at FROM saves WHERE board_id=? LIMIT 1").run(smart.id, plain.id);
      expectStatus(() => s.moveSave("s_stray", null, null), 409, isSmartBoardError);
      expect(s.removeSaves(["s_stray"])).toBe(1);
    } finally { s.db.close(); }
  });

  it("pins and excludes survive a rule edit; a rule outlives delete+undo but not a re-created board", () => {
    const s = fixtureStore();
    try {
      const a = item(s, "a"), b = item(s, "b");
      const smart = createSmartBoard(s, { title: "Smart" }, RULE);
      setSmartPick(s, smart.id, a.id, "pin"); setSmartPick(s, smart.id, b.id, "exclude");
      updateSmartRule(s, smart.id, JSON.stringify({ q: "other" }), false);
      expect(readSmartPicks(s, smart.id).map((p) => [p.itemId, p.mode])).toEqual([[a.id, "pin"], [b.id, "exclude"]]);
      setSmartPick(s, smart.id, b.id, null);
      expect(readSmartPicks(s, smart.id).map((p) => p.itemId)).toEqual([a.id]);
      const del = deleteBoardsWithUndo(s, [smart.id], null);
      expect(readSmartBoard(s, smart.id)).toBeNull();
      undoBoardDeletion(s, del.undoId!);
      expect([JSON.parse(readSmartBoard(s, smart.id)!.ruleJson), readSmartPicks(s, smart.id).length]).toEqual([{ q: "other" }, 1]);
      deleteBoardsWithUndo(s, [smart.id], null);
      s.createBoard({ id: smart.id, title: "Same id, ordinary" });
      expect([readSmartBoard(s, smart.id), readSmartBoards(s).size]).toEqual([null, 0]);
      s.addSaves(smart.id, [a.id]); // ordinary again: saves are allowed
    } finally { s.db.close(); }
  });

  it("binds a rule to its board row: a board re-created under the same id in the same millisecond is ordinary", () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    const s = fixtureStore();
    try {
      const smart = createSmartBoard(s, { title: "Smart" }, RULE);
      s.deleteBoard(smart.id);
      const again = s.createBoard({ id: smart.id, title: "Same id, same millisecond" });
      expect([again.id, readSmartBoard(s, smart.id), readSmartBoards(s).size]).toEqual([smart.id, null, 0]);
      expect(() => s.addSaves(smart.id, [item(s, "x").id])).not.toThrow();
    } finally { s.db.close(); vi.useRealTimers(); }
  });

  it("changes its read stamp on every rule and pick edit, even within one millisecond and at equal lengths", () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    const s = fixtureStore();
    try {
      const [a, b] = [item(s, "a"), item(s, "b")];
      const smart = createSmartBoard(s, { title: "Smart" }, JSON.stringify({ q: "aaa" }));
      const seen = new Set([smartInputsStamp(s)]);
      const step = (fn: () => unknown) => { fn(); const st = smartInputsStamp(s); expect(seen.has(st)).toBe(false); seen.add(st); };
      step(() => updateSmartRule(s, smart.id, JSON.stringify({ q: "bbb" }), false));
      step(() => setSmartPick(s, smart.id, a.id, "pin"));
      step(() => setSmartPick(s, smart.id, a.id, null));
      step(() => setSmartPick(s, smart.id, b.id, "pin")); // same count, same seq as a's pin
    } finally { s.db.close(); vi.useRealTimers(); }
  });

  it("is scoped to its workspace", () => {
    const s = fixtureStore();
    try {
      const smart = createSmartBoard(s, { title: "Smart" }, RULE);
      s.db.prepare("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_other', 'Other', 0)").run();
      const member = fixtureMember(s, "user_other");
      s.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('ws_other',?,'owner',0,0)").run(member.scope.userId);
      const other = new Store({ workspaceId: "ws_other", userId: member.scope.userId }, s.db);
      expect([readSmartBoard(other, smart.id), readSmartBoards(other).size, setSmartPick(other, smart.id, "u_x", "pin")]).toEqual([null, 0, false]);
    } finally { s.db.close(); }
  });
});

describe("F9 multi-board delete", () => {
  it("previews the impact, deletes trees, and undo restores the exact rows, ids and order", () => {
    const s = fixtureStore();
    try {
      const [a, b, c] = [item(s, "a"), item(s, "b"), item(s, "c")];
      const p1 = s.createBoard({ title: "P1" }), child = s.createBoard({ title: "Child", parentId: p1.id }), p2 = s.createBoard({ title: "P2" }), keep = s.createBoard({ title: "Keep" });
      s.addSaves(p1.id, [a.id, b.id]); s.addSaves(child.id, [b.id, c.id]); s.addSaves(p2.id, [c.id]); s.addSaves(keep.id, [a.id]);
      const beforeBoards = rows(s, "boards"), beforeSaves = rows(s, "saves");
      const preview = previewBoardDeletion(s, [p1.id, child.id, p2.id]);
      expect(preview).toEqual({ roots: [p1.id, p2.id], boardIds: [p1.id, child.id, p2.id], subBoards: 0, removedSaves: 5, keptItems: 3, digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(previewBoardDeletion(s, [p1.id]).subBoards).toBe(1);
      expect([rows(s, "boards"), rows(s, "saves")]).toEqual([beforeBoards, beforeSaves]); // preview writes nothing
      const done = deleteBoardsWithUndo(s, [p1.id, child.id, p2.id], preview.digest);
      expect(done.undoId).toMatch(/^bd_[0-9a-f]{32}$/);
      expect([s.listBoards().map((x) => x.id), s.listItems().length]).toEqual([[keep.id], 3]);
      expect(undoBoardDeletion(s, done.undoId!)).toEqual({ boardIds: [p1.id, child.id, p2.id], subBoards: 0, removedSaves: 5, keptItems: 3 });
      expect([rows(s, "boards"), rows(s, "saves")].map((r) => JSON.stringify(sortById(r)))).toEqual([beforeBoards, beforeSaves].map((r) => JSON.stringify(sortById(r))));
      expect(s.listBoards().map((x) => x.id)).toEqual([p1.id, child.id, p2.id, keep.id]);
      expectStatus(() => undoBoardDeletion(s, done.undoId!), 410, isBoardDeletionError);
    } finally { s.db.close(); }
  });

  it("refuses Made, unknown and empty selections, and refuses an undo that would clobber a newer board", () => {
    const s = fixtureStore();
    try {
      const x = s.createBoard({ title: "X" });
      expect(expectStatus(() => previewBoardDeletion(s, [x.id, MADE_BOARD_ID]), 409, isBoardDeletionError).message).toBe("Made cannot be deleted.");
      expectStatus(() => deleteBoardsWithUndo(s, ["b_missing"], null), 404, isBoardDeletionError);
      expectStatus(() => deleteBoardsWithUndo(s, [], null), 400, isBoardDeletionError);
      expect(s.listBoards().map((b) => b.id)).toEqual([x.id]);
      const done = deleteBoardsWithUndo(s, [x.id], null);
      s.createBoard({ id: x.id, title: "Newer" });
      expect(() => undoBoardDeletion(s, done.undoId!)).toThrow(UndoConflictError);
      expect(s.getBoard(x.id)?.title).toBe("Newer");
      expectStatus(() => undoBoardDeletion(s, "bd_" + "0".repeat(32)), 404, isBoardDeletionError);
    } finally { s.db.close(); }
  });
});

describe("F9 undo checks the items it puts back", () => {
  it("refuses to put a save or a cover back against another item made under the same id since, writing nothing", () => {
    const s = fixtureStore();
    try {
      for (const via of ["save", "cover"] as const) {
        const x = item(s, `x-${via}`), board = s.createBoard({ title: `B-${via}` });
        if (via === "save") s.addSaves(board.id, [x.id], "palette");
        else s.db.prepare("UPDATE boards SET cover=? WHERE workspace_id=? AND id=?").run(x.id, s.scope.workspaceId, board.id);
        const done = deleteBoardsWithUndo(s, [board.id], null);
        s.deleteItem(x.id);
        s.putItem({ ...buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Another item" })), id: x.id });
        const before = [rows(s, "boards"), rows(s, "saves")];
        expect(() => undoBoardDeletion(s, done.undoId!)).toThrow(UndoConflictError);
        expect([rows(s, "boards"), rows(s, "saves")]).toEqual(before);
      }
    } finally { s.db.close(); }
  });

  it("still puts back a save on the same item instance", () => {
    const s = fixtureStore();
    try {
      const x = item(s, "same"), board = s.createBoard({ title: "B" });
      s.addSaves(board.id, [x.id]);
      s.db.prepare("UPDATE boards SET cover=? WHERE workspace_id=? AND id=?").run(x.id, s.scope.workspaceId, board.id);
      const done = deleteBoardsWithUndo(s, [board.id], null);
      undoBoardDeletion(s, done.undoId!);
      expect([s.getBoard(board.id)?.cover, s.listSaves(board.id).map((v) => v.itemId)]).toEqual([x.id, [x.id]]);
    } finally { s.db.close(); }
  });
});

describe("F9 too large to record", () => {
  it("refuses a tree with more saves than an undo can hold, whole and before writing anything, preview included", () => {
    const s = fixtureStore();
    try {
      const big = s.createBoard({ title: "Big" }), small = s.createBoard({ title: "Small" }), kept = item(s, "kept");
      s.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
        INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at)
        SELECT ?, ?, 's_big_' || i, ?, ?, 'p' || i, printf('b%06d', i), NULL, '2026-01-01T00:00:00.000Z' FROM n`)
        .run(AGENT_CHANGE_ROWS_MAX + 1, s.scope.workspaceId, s.scope.userId, big.id, kept.id);
      const before = [rows(s, "boards").length, rows(s, "saves").length];
      const pre = expectStatus(() => previewBoardDeletion(s, [big.id]), 413, isBoardDeletionError) as BoardDeletionError;
      expect([pre.code, pre.message]).toEqual(["too_large", "This would remove more than 20,000 saves at once, too many to undo. Delete smaller boards first."]);
      for (const digest of [null, "0".repeat(64)]) {
        const e = expectStatus(() => deleteBoardsWithUndo(s, [small.id, big.id], digest), 413, isBoardDeletionError) as BoardDeletionError;
        expect(e.impact?.removedSaves).toBe(AGENT_CHANGE_ROWS_MAX + 1);
      }
      expect([rows(s, "boards").length, rows(s, "saves").length]).toEqual(before);
      expect([s.getBoard(big.id)?.id, s.getBoard(small.id)?.id]).toEqual([big.id, small.id]);
      expect(s.db.prepare("SELECT count(*) n FROM board_deletions").get()?.n).toBe(0);
    } finally { s.db.close(); }
  }, 30_000);
});

describe("F9 confirm against the preview", () => {
  it("refuses the digest of a preview made before a pin or an exclude changed what a smart board shows", () => {
    const s = fixtureStore();
    try {
      const a = item(s, "a"), smart = createSmartBoard(s, { title: "Smart" }, RULE);
      for (const mode of ["pin", "exclude", null] as const) {
        const { digest } = previewBoardDeletion(s, [smart.id]);
        setSmartPick(s, smart.id, a.id, mode);
        expectStatus(() => deleteBoardsWithUndo(s, [smart.id], digest), 409, isBoardDeletionError);
      }
      expect(deleteBoardsWithUndo(s, [smart.id], previewBoardDeletion(s, [smart.id]).digest).boardIds).toEqual([smart.id]);
    } finally { s.db.close(); }
  });

  it("deletes with the preview's digest, and refuses with the new impact when a child or save was added since", () => {
    const s = fixtureStore();
    try {
      const [a, b] = [item(s, "a"), item(s, "b")];
      const p = s.createBoard({ title: "P" }); s.addSaves(p.id, [a.id]);
      const first = previewBoardDeletion(s, [p.id]);
      expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(previewBoardDeletion(s, [p.id]).digest).toBe(first.digest);
      s.addSaves(p.id, [b.id]);
      const late = expectStatus(() => deleteBoardsWithUndo(s, [p.id], first.digest), 409, isBoardDeletionError) as BoardDeletionError;
      expect([late.code, late.impact?.removedSaves]).toEqual(["changed", 2]);
      const second = previewBoardDeletion(s, [p.id]);
      const child = s.createBoard({ title: "Late child", parentId: p.id });
      const grown = expectStatus(() => deleteBoardsWithUndo(s, [p.id], second.digest), 409, isBoardDeletionError) as BoardDeletionError;
      expect([grown.impact?.boardIds, grown.impact?.subBoards]).toEqual([[p.id, child.id], 1]);
      expect(s.getBoard(child.id)?.id).toBe(child.id);
      const done = deleteBoardsWithUndo(s, [p.id], previewBoardDeletion(s, [p.id]).digest);
      expect([done.undoId?.startsWith("bd_"), s.getBoard(p.id), s.getBoard(child.id)]).toEqual([true, null, null]);
    } finally { s.db.close(); }
  });
});

const sortById = (r: Record<string, unknown>[]) => [...r].sort((p, q) => String(p.id).localeCompare(String(q.id)));
