import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { AGENT_CHANGE_MARK_RUN_ID_MAX, ReceiptStore, agentChangeMarks, clearAgentChangeMarks, markAgentChange, outstandingAgentChangeMarks, unmarkAgentChange } from "../src/index";
import { fixtureMember, fixtureStore } from "./fixture-store";
import { Store } from "../src/store";

describe("agent change marks", () => {
  it("commit with the write they mark, and roll back with it", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "B" });
    s.transaction(() => { s.addSaves(board.id, ["lib_00"]); markAgentChange(s, "r_1", 1); });
    expect(() => s.transaction(() => { s.addSaves(board.id, ["lib_01"]); markAgentChange(s, "r_1", 2); throw new Error("crash before commit"); })).toThrow("crash before commit");
    // A nested savepoint that rolls back takes its mark with it; the outer transaction's mark stays.
    s.transaction(() => {
      markAgentChange(s, "r_1", 3);
      expect(() => s.transaction(() => { markAgentChange(s, "r_1", 4); throw new Error("inner"); })).toThrow("inner");
    });
    expect([...agentChangeMarks(s, "r_1")]).toEqual([1, 3]);
    expect(s.listSaves(board.id).map((x) => x.itemId)).toEqual(["lib_00"]);
  });

  it("commits alone with no open transaction, ignores a repeat, and clears with the receipt", () => {
    const s = fixtureStore();
    markAgentChange(s, "r_2", 2); markAgentChange(s, "r_2", 2); markAgentChange(s, "r_2", 1); markAgentChange(s, "r_9", 1);
    expect([...agentChangeMarks(s, "r_2")]).toEqual([1, 2]);
    const receipt = s.transaction(() => {
      const r = new ReceiptStore(s).record({ runId: "r_2", scope: "library", summary: "x", changes: [] });
      expect(clearAgentChangeMarks(s, "r_2")).toBe(2);
      return r;
    });
    expect([receipt.runId, agentChangeMarks(s, "r_2").size, [...agentChangeMarks(s, "r_9")], clearAgentChangeMarks(s, "r_2")]).toEqual(["r_2", 0, [1], 0]);
  });

  it("keeps each workspace's marks apart and refuses bad run ids and change numbers", () => {
    const s = fixtureStore(), member = fixtureMember(s, "u_member");
    s.db.prepare("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_other', 'Other', 0)").run();
    s.db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role, joined_at, updated_at) VALUES ('ws_other', ?, 'owner', 0, 0)").run(member.scope.userId);
    const other = new Store({ workspaceId: "ws_other", userId: member.scope.userId }, s.db);
    markAgentChange(s, "r_3", 1);
    expect([agentChangeMarks(other, "r_3").size, agentChangeMarks(member, "r_3").size]).toEqual([0, 1]);
    expect(clearAgentChangeMarks(other, "r_3")).toBe(0);
    for (const n of [0, -1, 1.5, Number.NaN, 2 ** 60]) expect(() => markAgentChange(s, "r_3", n)).toThrow("positive integer");
    for (const runId of ["", "r".repeat(AGENT_CHANGE_MARK_RUN_ID_MAX + 1)]) expect(() => markAgentChange(s, runId, 1)).toThrow("run id");
    markAgentChange(s, "r".repeat(AGENT_CHANGE_MARK_RUN_ID_MAX), 1);
    expect([...agentChangeMarks(s, "r_3")]).toEqual([1]);
  });

  it("removes one change's mark, of that run in that workspace only, and rolls back with the transaction around it", () => {
    const s = fixtureStore(), member = fixtureMember(s, "u_member");
    s.db.prepare("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_other', 'Other', 0)").run();
    s.db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role, joined_at, updated_at) VALUES ('ws_other', ?, 'owner', 0, 0)").run(member.scope.userId);
    const other = new Store({ workspaceId: "ws_other", userId: member.scope.userId }, s.db);
    for (const n of [1, 2, 3]) markAgentChange(s, "r_4", n);
    markAgentChange(s, "r_5", 2); markAgentChange(other, "r_4", 2);
    const marks = () => [[...agentChangeMarks(s, "r_4")], [...agentChangeMarks(s, "r_5")], [...agentChangeMarks(other, "r_4")]];

    // Outside a transaction it commits alone, and a repeat removes nothing.
    expect(unmarkAgentChange(s, "r_4", 2)).toBe(1);
    expect(unmarkAgentChange(s, "r_4", 2)).toBe(0);
    expect(marks()).toEqual([[1, 3], [2], [2]]);

    // Inside a transaction that throws, or a nested one that rolls back, the mark stays.
    expect(() => s.transaction(() => { expect(unmarkAgentChange(s, "r_4", 1)).toBe(1); throw new Error("rolled back"); })).toThrow("rolled back");
    s.transaction(() => {
      expect(() => s.transaction(() => { unmarkAgentChange(s, "r_4", 3); throw new Error("inner"); })).toThrow("inner");
      expect(unmarkAgentChange(member, "r_4", 1)).toBe(1); // a member of the workspace, in the outer transaction: commits with it
    });
    expect(marks()).toEqual([[3], [2], [2]]);

    // A store error throws and leaves every mark as it was.
    s.db.exec("CREATE TEMP TRIGGER no_unmark BEFORE DELETE ON agent_change_marks BEGIN SELECT RAISE(ABORT, 'store refused'); END");
    expect(() => unmarkAgentChange(s, "r_4", 3)).toThrow("store refused");
    s.db.exec("DROP TRIGGER no_unmark");
    expect(marks()).toEqual([[3], [2], [2]]);

    // The same checks as markAgentChange, before anything is written.
    for (const n of [0, -1, 1.5, Number.NaN, 2 ** 60]) expect(() => unmarkAgentChange(s, "r_4", n)).toThrow("positive integer");
    for (const runId of ["", "r".repeat(AGENT_CHANGE_MARK_RUN_ID_MAX + 1)]) expect(() => unmarkAgentChange(s, runId, 3)).toThrow("run id");
    expect(marks()).toEqual([[3], [2], [2]]);
  });
});

describe("outstandingAgentChangeMarks", () => {
  /** The fixture's workspace plus a second one ("ws_other") whose owner is a member of the first. */
  const twoWorkspaces = () => {
    const s = fixtureStore(), member = fixtureMember(s, "u_member");
    s.db.prepare("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_other', 'Other', 0)").run();
    s.db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role, joined_at, updated_at) VALUES ('ws_other', ?, 'owner', 0, 0)").run(member.scope.userId);
    return { s, other: new Store({ workspaceId: "ws_other", userId: member.scope.userId }, s.db) };
  };

  it("reads nothing before the marks table exists (and makes none) or before any mark", () => {
    const db = new DatabaseSync(":memory:");
    expect([outstandingAgentChangeMarks(db), outstandingAgentChangeMarks(db, "ws_any")]).toEqual([[], []]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='agent_change_marks'").get()).toBeUndefined();
    const s = fixtureStore();
    expect([outstandingAgentChangeMarks(s.db), outstandingAgentChangeMarks(s.db, s.scope.workspaceId)]).toEqual([[], []]);
  });

  it("reads one workspace's marks with no store or member scope, and every workspace's without one", () => {
    const { s, other } = twoWorkspaces(), ws = s.scope.workspaceId;
    markAgentChange(s, "r_1", 2); markAgentChange(s, "r_1", 1); markAgentChange(other, "r_2", 1);
    expect(outstandingAgentChangeMarks(s.db, ws)).toEqual([{ workspaceId: ws, runId: "r_1", n: 1 }, { workspaceId: ws, runId: "r_1", n: 2 }]);
    expect(outstandingAgentChangeMarks(s.db, "ws_other")).toEqual([{ workspaceId: "ws_other", runId: "r_2", n: 1 }]);
    expect(outstandingAgentChangeMarks(s.db, "ws_none")).toEqual([]);
    expect(outstandingAgentChangeMarks(s.db)).toEqual([
      { workspaceId: ws, runId: "r_1", n: 1 }, { workspaceId: ws, runId: "r_1", n: 2 }, { workspaceId: "ws_other", runId: "r_2", n: 1 },
    ]);
  });

  it("leaves out marks a receipt has taken and marks taken back", () => {
    const s = fixtureStore(), ws = s.scope.workspaceId;
    markAgentChange(s, "r_1", 1); markAgentChange(s, "r_1", 2); markAgentChange(s, "r_2", 1); markAgentChange(s, "r_2", 2);
    s.transaction(() => { new ReceiptStore(s).record({ runId: "r_1", scope: "library", summary: "x", changes: [] }); clearAgentChangeMarks(s, "r_1"); });
    expect(unmarkAgentChange(s, "r_2", 1)).toBe(1);
    expect(outstandingAgentChangeMarks(s.db, ws)).toEqual([{ workspaceId: ws, runId: "r_2", n: 2 }]);
    expect(outstandingAgentChangeMarks(s.db)).toEqual([{ workspaceId: ws, runId: "r_2", n: 2 }]);
    // A receipt's transaction that rolls back leaves its run's marks outstanding.
    expect(() => s.transaction(() => { clearAgentChangeMarks(s, "r_2"); throw new Error("crash before commit"); })).toThrow("crash before commit");
    expect(outstandingAgentChangeMarks(s.db, ws)).toEqual([{ workspaceId: ws, runId: "r_2", n: 2 }]);
  });

  it("lists the oldest run id first, then change numbers in order, across workspaces", () => {
    const { s, other } = twoWorkspaces(), ws = s.scope.workspaceId;
    // uuidv7-style run ids sort by when the run began; marks are written out of order on purpose.
    const [first, second, third] = ["r_0193d1a0-0000-7000-8000-000000000003", "r_0193d1a0-0000-7000-8000-000000000001", "r_0193d1a0-0000-7000-8000-000000000002"].sort();
    markAgentChange(other, third!, 1); markAgentChange(s, second!, 10); markAgentChange(s, first!, 3); markAgentChange(s, second!, 9); markAgentChange(other, first!, 1);
    expect(outstandingAgentChangeMarks(s.db).map((m) => [m.workspaceId, m.runId, m.n])).toEqual([
      ["ws_other", first, 1], [ws, first, 3], [ws, second, 9], [ws, second, 10], ["ws_other", third, 1],
    ]);
    expect(outstandingAgentChangeMarks(s.db, ws).map((m) => [m.runId, m.n])).toEqual([[first, 3], [second, 9], [second, 10]]);
  });

  it("breaks a tie on run id and change number by workspace id, whatever order the marks were written in", () => {
    const { s, other } = twoWorkspaces(), ws = s.scope.workspaceId;
    const [lo, hi] = [ws, "ws_other"].sort();
    markAgentChange(hi === ws ? s : other, "r_same", 1);
    markAgentChange(lo === ws ? s : other, "r_same", 1);
    expect(outstandingAgentChangeMarks(s.db).map((m) => m.workspaceId)).toEqual([lo, hi]);
  });
});
