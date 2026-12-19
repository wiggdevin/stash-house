import { afterEach, describe, expect, it } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  PickStore, ReceiptStore, StoreAccessError, UNDO_PENDING_MAX, UndoConflictError, addSavesWithChange, buildUserItem, deleteBoardWithChange,
  deleteItemWithChange, revertAgentChange,
} from "../src/index";
import { Store } from "../src/store";
import { fixtureMember, fixtureStore, type FixtureStore } from "./fixture-store";

const mode = process.env.STASH_AUTH_MODE;
afterEach(() => { if (mode === undefined) delete process.env.STASH_AUTH_MODE; else process.env.STASH_AUTH_MODE = mode; });

/** Every row of every table a store change can touch, exactly as stored (boards' edit stamps optionally masked). */
function tables(s: FixtureStore, opts: { ignoreBoardUpdatedAt?: string[] } = {}) {
  s.ensureAgentFirstTables();
  const all = (sql: string) => s.db.prepare(sql).all().map((r) => ({ ...r }));
  const ignore = new Set(opts.ignoreBoardUpdatedAt ?? []);
  return {
    boards: all("SELECT * FROM boards ORDER BY id").map((b) => (ignore.has(String(b.id)) ? { ...b, updated_at: "*" } : b)),
    saves: all("SELECT * FROM saves ORDER BY id"),
    items: all("SELECT * FROM items ORDER BY id"),
    memberships: all("SELECT * FROM memberships ORDER BY kit_id, item_id"),
    picks: all("SELECT * FROM canvas_picks ORDER BY canvas_id, item_id"),
  };
}
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const note = (s: FixtureStore, id: string, text: string) => s.db.prepare("UPDATE saves SET note=? WHERE id=?").run(text, id);
const conflictsOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  throw new Error("expected an undo conflict");
};

describe("deleteItemWithChange", () => {
  function setup() {
    const s = fixtureStore(), here = s.createBoard({ title: "Here" }), also = s.createBoard({ title: "Also" });
    const item = userItem(s, "Item"), kit = userItem(s, "Kit");
    const [first] = s.addSaves(here.id, [item]);
    s.addSaves(also.id, ["lib_00", item]); s.addSaves(also.id, [item], "palette");
    note(s, first!.id, "keep this note");
    s.addMembership({ kitId: kit, itemId: item, part: null, role: "member" });
    s.registerCanvas("cv1", "Canvas");
    new PickStore(s).add("cv1", { itemId: item, part: null, role: "hero" });
    s.updateBoard(also.id, { cover: item });
    return { s, here, also, item, kit };
  }

  it("records the item, every save with its id, memberships, picks and covers, and undo restores them exactly", () => {
    const { s, item, also } = setup(), before = tables(s, { ignoreBoardUpdatedAt: [also.id] });
    const res = deleteItemWithChange(s, item)!;
    expect([res.removedSaves, res.change.action, s.getItem(item)]).toEqual([3, "delete_item", null]);
    expect(res.change.rows.saves.map((d) => d.after)).toEqual([null, null, null]);
    expect([res.change.rows.memberships.length, res.change.rows.picks.length, res.change.rows.boards.map((d) => [d.before!.id, d.after!.cover])]).toEqual([1, 1, [[also.id, null]]]);
    const coverBefore = s.getBoard(also.id)!.updatedAt!;
    revertAgentChange(s, res.change);
    // The cover board was edited, not removed: it gets its cover back stamped now, like any edit.
    expect(tables(s, { ignoreBoardUpdatedAt: [also.id] })).toEqual(before);
    expect(s.getBoard(also.id)!.updatedAt! >= coverBefore).toBe(true);
  });

  it("undoes after a typed add_saves in the same run without losing the save's identity", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), item = userItem(s, "New");
    const start = tables(s, { ignoreBoardUpdatedAt: [b.id] });
    const add = addSavesWithChange(s, b.id, [item]).change, del = deleteItemWithChange(s, item)!.change;
    // A receipt undoes its changes newest first: the delete brings the save back under its id, so the add can go.
    s.transaction(() => { revertAgentChange(s, del); revertAgentChange(s, add); });
    expect(tables(s, { ignoreBoardUpdatedAt: [b.id] })).toEqual(start);
    expect(s.listSaves(b.id)).toEqual([]);
    expect(s.getItem(item)?.id).toBe(item);
  });

  it("writes nothing and returns null for an item the store does not hold", () => {
    const s = fixtureStore(), before = tables(s);
    expect([deleteItemWithChange(s, "u_00000000000000000000000000000000"), deleteItemWithChange(s, "lib_00")]).toEqual([null, null]);
    expect(tables(s)).toEqual(before);
  });

  it("is owner work in a shared workspace and writes nothing for a member", () => {
    const { s, item } = setup(), member = fixtureMember(s, "u_member"), before = tables(s);
    process.env.STASH_AUTH_MODE = "google";
    expect(() => deleteItemWithChange(member, item)).toThrow(StoreAccessError);
    expect(tables(s)).toEqual(before);
  });
});

describe("deleteBoardWithChange", () => {
  function tree() {
    const s = fixtureStore(), root = s.createBoard({ title: "Root", description: "top" });
    const child = s.createBoard({ title: "Child", parentId: root.id, isPrivate: true }), grand = s.createBoard({ title: "Grand", parentId: child.id });
    const keep = s.createBoard({ title: "Keep" });
    const [r0] = s.addSaves(root.id, ["lib_00", "lib_01"]);
    s.addSaves(child.id, ["lib_02"]); s.addSaves(child.id, ["lib_02"], "palette"); s.addSaves(grand.id, ["lib_03"]); s.addSaves(keep.id, ["lib_00"]);
    note(s, r0!.id, "root note");
    s.updateBoard(root.id, { cover: "lib_01" });
    return { s, root, child, grand, keep };
  }

  it("records the board, every board below it and all their saves, and undo restores them exactly", () => {
    const { s, root, child, grand, keep } = tree(), before = tables(s);
    const res = deleteBoardWithChange(s, root.id)!;
    expect([res.boardIds, res.removedSaves, res.change.action]).toEqual([[root.id, child.id, grand.id], 5, "delete_board"]);
    expect(s.listBoards().map((b) => b.id)).toEqual([keep.id]);
    revertAgentChange(s, res.change);
    expect(tables(s)).toEqual(before);
  });

  it("deletes a sub-board alone, and refuses an undo once its link is taken", () => {
    const { s, root, child, grand } = tree();
    const res = deleteBoardWithChange(s, child.id)!;
    expect([res.boardIds, res.removedSaves, s.getBoard(root.id)?.id]).toEqual([[child.id, grand.id], 3, root.id]);
    const taker = s.createBoard({ title: "Taker" });
    s.db.prepare("UPDATE boards SET slug=? WHERE id=?").run(child.slug, taker.id);
    const before = tables(s);
    expect(conflictsOf(() => revertAgentChange(s, res.change)).map((c) => [c.entity, c.code])).toContainEqual(["board", "occupied"]);
    expect(tables(s)).toEqual(before);
  });

  it("writes nothing and returns null for an unknown board", () => {
    const s = fixtureStore(), before = tables(s);
    expect(deleteBoardWithChange(s, "b_missing")).toBeNull();
    expect(tables(s)).toEqual(before);
  });
});

describe("pending undo on a receipt", () => {
  const receipt = (s: FixtureStore) => new ReceiptStore(s).record({ runId: "r_1", scope: "library", summary: "x", changes: [] });

  it("commits with the store half, rolls back with it, and is cleared by markUndone", () => {
    const s = fixtureStore(), r = receipt(s), receipts = new ReceiptStore(s), pending = { at: "2026-12-19T00:00:00.000Z", canvasId: "cv1", update: { "17": 4 } };
    expect(() => s.transaction(() => { expect(receipts.beginUndo(r.id, pending)).toBe(true); throw new Error("crash"); })).toThrow("crash");
    expect(receipts.undoPending(r.id)).toBeNull();
    s.transaction(() => receipts.beginUndo(r.id, pending));
    expect(receipts.undoPending(r.id)).toEqual(pending);
    expect(receipts.beginUndo(r.id, { ...pending, update: { "17": 5 } })).toBe(true);
    expect(receipts.undoPending(r.id)).toEqual({ ...pending, update: { "17": 5 } });
    expect(receipts.markUndone(r.id)!.undoneAt).not.toBeNull();
    expect([receipts.undoPending(r.id), receipts.beginUndo(r.id, pending), receipts.beginUndo("rc_missing", pending)]).toEqual([null, false, false]);
    expect(receipts.get(r.id)).not.toHaveProperty("undoPending");
  });

  it("clears on request, stays in its workspace, and refuses what is not a small JSON object", () => {
    const s = fixtureStore(), r = receipt(s), receipts = new ReceiptStore(s), member = fixtureMember(s, "u_member");
    s.db.prepare("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_other', 'Other', 0)").run();
    s.db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role, joined_at, updated_at) VALUES ('ws_other', ?, 'owner', 0, 0)").run(member.scope.userId);
    const other = new ReceiptStore(new Store({ workspaceId: "ws_other", userId: member.scope.userId }, s.db));
    receipts.beginUndo(r.id, { step: 1 });
    expect([other.undoPending(r.id), other.beginUndo(r.id, { step: 2 }), other.clearUndo(r.id), new ReceiptStore(member).undoPending(r.id)]).toEqual([null, false, false, { step: 1 }]);
    expect([receipts.clearUndo(r.id), receipts.clearUndo(r.id), receipts.undoPending(r.id)]).toEqual([true, false, null]);
    for (const bad of [null, [], "x"]) expect(() => receipts.beginUndo(r.id, bad as never)).toThrow("JSON object");
    expect(() => receipts.beginUndo(r.id, { big: "x".repeat(UNDO_PENDING_MAX) })).toThrow(`over ${UNDO_PENDING_MAX}`);
    expect(receipts.undoPending(r.id)).toBeNull();
  });
});
