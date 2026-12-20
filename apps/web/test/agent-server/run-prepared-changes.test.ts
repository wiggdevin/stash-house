// @vitest-environment node
// A change recorded before a write that does not commit in a store transaction (a canvas removal goes through the
// sync server) counts only once its write is confirmed: a record whose write never happened (a person changed the
// canvas first, a lost answer, a crash) never reaches a receipt, live or recovered, so undo cannot act on it.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema, type AgentContext } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import type { LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { post, tempStore } from "../agent/server/helpers";
import { breakJournal, canBreakJournal, detachJournal, lineStart } from "./run-restart-helpers";

const dir = tempStore("run-prepared-changes");
const {
  agentGlobals, agentStore, cancelRunChange, cancelRunChangeOutcome, closeRun, confirmRunChange, MAX_RUN_CHANGES, preparedRunChange, prepareRunChange,
  recordRunChange, runChangeRefusal, settleJobs, takeRunChanges,
} = await import("@/agent-server/state");
const recovery = await import("@/agent-server/recovery");
const { openRunJournal, readRunJournal } = await import("@/agent-server/recovery/journal");
const { addSavesWithChange, agentChangeMarks, buildUserItem, getStore, ReceiptStore } = await import("@stash/data");
const boards = await import("@/app/api/boards/route");
const undo = await import("@/app/api/agent/undo/route");

const RUN_HEADER = "x-stash-agent-run";
const CTX: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
const made: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const id of made.splice(0)) {
    const run = agentGlobals().runs.get(id);
    if (run) { if (typeof run.journal?.discard === "function") run.journal.discard(); closeRun(run); agentGlobals().runs.delete(id); }
  }
});
afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

/** A live library run as the routes see it, with a real journal (or none), in a real conversation. */
function liveRun(journal: "real" | "none" = "real"): LiveRun {
  const runId = `r_${randomBytes(16).toString("hex")}`, storeScope = fixtureScope(), agent = agentStore(storeScope);
  const c = agent.createConversation("library", "Prepared");
  const user = agent.appendMessage({ conversationId: c.id, role: "user", text: "tidy up", context: CTX });
  const run: LiveRun = {
    runId, scope: "library", agentName: "chat", conversationId: c.id, storeScope,
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push: () => undefined,
  };
  if (journal === "real") run.journal = openRunJournal(recovery.journalRoot(), {
    runId, boot: randomBytes(16).toString("hex"), pid: process.pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 600_000,
    workspaceId: storeScope.workspaceId, userId: storeScope.userId, scope: "library", conversationId: c.id, userMessageId: user.id,
    store: recovery.storeName(),
  });
  agentGlobals().runs.set(runId, run);
  made.push(runId);
  return run;
}
const marks = (run: LiveRun) => [...agentChangeMarks(getStore(run.storeScope), run.runId)].sort();
/** The server stops: the run is gone from memory, and so is its journal's open descriptor; the file stays as it is on disk. */
const crash = (run: LiveRun) => {
  agentGlobals().runs.delete(run.runId); made.splice(made.indexOf(run.runId), 1);
  if (run.journal) detachJournal(run.journal.path);
};
const removal = (id: string) => ({ v: 2, kind: "canvas", action: "remove_nodes", canvasId: "cv_1", nodeIds: [id] });
/**
 * Whether this tree has lane 4's undo (PR 5 adds apps/web/src/app/api/agent/undo/legacy.ts): it undoes a typed change
 * only after checking it against what the run left, and refuses a whole receipt that holds a legacy change it cannot
 * check (a bare {action: "create_board", boardId} names nothing of the board). main's undo, without that file, cannot
 * undo a typed change and deletes a legacy create_board's board whatever happened to it since.
 */
const checkedUndo = existsSync(fileURLToPath(new URL("../../src/app/api/agent/undo/legacy.ts", import.meta.url)));

describe("prepared changes count only once confirmed", () => {
  it("a prepared change is on disk at once but holds no mark and is on no receipt until confirmed", () => {
    const run = liveRun(), a = removal("n_a"), b = removal("n_b"), c = { action: "create_board", boardId: "b_c" };
    expect(prepareRunChange(run.runId, a, "Removed a")).toBe(1);
    expect(recordRunChange(run.runId, c, "Created c")).toBe(true);
    expect(prepareRunChange(run.runId, b, "Removed b")).toBe(3);
    // Record before write: every line is in the file already; only the recorded store change has its mark.
    expect(readRunJournal(run.journal!.path)!.changes.map((x) => [x.n, x.change])).toEqual([[1, a], [2, c], [3, b]]);
    expect(marks(run)).toEqual([2]);
    expect([preparedRunChange(run.runId, 1), preparedRunChange(run.runId, 2), preparedRunChange(run.runId, 9)]).toEqual([a, null, null]);
    expect(preparedRunChange(run.runId, 1)).toBe(a);

    // Confirmed with proof of the write: marked, and a repeated confirm (a lost answer) changes nothing.
    expect([confirmRunChange(run.runId, 1), confirmRunChange(run.runId, 1)]).toEqual([true, true]);
    expect([marks(run), preparedRunChange(run.runId, 1), cancelRunChange(run.runId, 1)]).toEqual([[1, 2], null, false]);
    // b's write never happened: taken back, and it cannot be confirmed afterwards.
    expect([cancelRunChange(run.runId, 3), cancelRunChange(run.runId, 3), confirmRunChange(run.runId, 3)]).toEqual([true, false, false]);
    expect(readRunJournal(run.journal!.path)!.retracted).toEqual([3]);
    // d is prepared and then simply never confirmed (the answer was lost, or the write did not happen).
    expect(prepareRunChange(run.runId, removal("n_d"), "Removed d")).toBe(4);
    expect(confirmRunChange(run.runId, 99)).toBe(false);

    // What the live flush puts on the receipt: the marked changes only, with their labels.
    const marked = new Set(marks(run));
    expect(takeRunChanges(run, (n) => marked.has(n))).toEqual({ changes: [a, c], labels: ["Removed a", "Created c"] });
  });

  it("refuses a prepare exactly where a record is refused, and a closed run takes no confirm", () => {
    const change = removal("n_x");
    expect([prepareRunChange(undefined, change), prepareRunChange(`r_${"9".repeat(32)}`, change)]).toEqual([null, null]);
    const full = liveRun();
    full.changes = Array.from({ length: MAX_RUN_CHANGES }, () => ({}));
    expect([runChangeRefusal(full.runId), prepareRunChange(full.runId, change)]).toEqual(["full", null]);
    const broken = liveRun();
    broken.journal!.discard();
    broken.journal = { failed: true } as NonNullable<LiveRun["journal"]>;
    expect([runChangeRefusal(broken.runId), prepareRunChange(broken.runId, change)]).toEqual(["journal-unavailable", null]);
    const unopened = liveRun();
    unopened.journal!.discard(); unopened.journal = null;
    expect([runChangeRefusal(unopened.runId), prepareRunChange(unopened.runId, change)]).toEqual(["journal-unavailable", null]);
    expect(prepareRunChange(liveRun().runId, { bad: 1n } as unknown as Record<string, unknown>)).toBeNull();

    const closing = liveRun(), n = prepareRunChange(closing.runId, change)!;
    closeRun(closing);
    expect([confirmRunChange(closing.runId, n), cancelRunChange(closing.runId, n), preparedRunChange(closing.runId, n)]).toEqual([false, false, null]);
    expect(marks(closing)).toEqual([]);
  });

  it("without a journal, an unconfirmed change and its label are left out, and numbers are never given out twice", () => {
    const run = liveRun("none"), a = removal("n_a"), b = removal("n_b"), c = { action: "create_board", boardId: "b_c" };
    expect(prepareRunChange(run.runId, a, "Removed a")).toBe(1);
    expect(cancelRunChange(run.runId, 1)).toBe(true);
    // The cancelled number is not reused, so a late confirm for it cannot count another change.
    expect(prepareRunChange(run.runId, b, "Removed b")).toBe(2);
    expect(confirmRunChange(run.runId, 1)).toBe(false);
    expect(recordRunChange(run.runId, c, "Created c")).toBe(true);
    expect(prepareRunChange(run.runId, removal("n_d"), "Removed d")).toBe(4);
    expect(confirmRunChange(run.runId, 2)).toBe(true);
    expect(takeRunChanges(run)).toEqual({ changes: [b, c], labels: ["Removed b", "Created c"] });
  });

  it("after a crash, recovery puts only confirmed and recorded changes on the receipt, and clears every mark", () => {
    const run = liveRun(), done = removal("n_done"), lost = removal("n_lost"), made = { action: "create_board", boardId: "b_made" };
    expect(prepareRunChange(run.runId, done, "Removed done")).toBe(1);
    expect(confirmRunChange(run.runId, 1)).toBe(true);
    expect(recordRunChange(run.runId, made, "Created board")).toBe(true);
    // The record of this removal committed, then the server stopped before any proof of the write arrived.
    expect(prepareRunChange(run.runId, lost, "Removed lost")).toBe(3);
    crash(run);

    expect(recovery.recoverInterruptedRuns().recovered).toEqual([run.runId]);
    const receipt = new ReceiptStore(getStore(run.storeScope)).get(recovery.receiptIdFor(run.runId))!;
    expect([receipt.changes, receipt.summary]).toEqual([[done, made], "Removed done, Created board"]);
    expect(marks(run)).toEqual([]);
  });

  it("a kept prepared change goes on the receipt unconfirmed (live and after a crash) for its reader to settle; a cancelled one does not", () => {
    const live = liveRun(), kept = { ...removal("n_kept"), clocks: { "4242": 3 } }, gone = { ...removal("n_gone"), clocks: { "4343": 1 } };
    expect(prepareRunChange(live.runId, kept, "Removed kept", { keepUnconfirmed: true })).toBe(1);
    expect(prepareRunChange(live.runId, gone, "Removed gone", { keepUnconfirmed: true })).toBe(2);
    expect(prepareRunChange(live.runId, removal("n_plain"), "Removed plain")).toBe(3);
    expect(cancelRunChange(live.runId, 2)).toBe(true);
    expect(readRunJournal(live.journal!.path)!.changes.map((c) => [c.n, c.keep])).toEqual([[1, true], [3, undefined]]);
    const marked = new Set(marks(live));
    expect(takeRunChanges(live, (n) => marked.has(n))).toEqual({ changes: [kept], labels: ["Removed kept"] });

    const crashed = liveRun();
    expect(prepareRunChange(crashed.runId, kept, "Removed kept", { keepUnconfirmed: true })).toBe(1);
    expect(prepareRunChange(crashed.runId, removal("n_plain"), "Removed plain")).toBe(2);
    crash(crashed);
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([crashed.runId]);
    expect(new ReceiptStore(getStore(crashed.storeScope)).get(recovery.receiptIdFor(crashed.runId))!.changes).toEqual([kept]);
  });

  it.skipIf(!canBreakJournal)("a cancel whose retract cannot be written still takes a kept change off for good: its journal is set aside", () => {
    const run = liveRun(), k = { ...removal("n_cancel"), clocks: { "4545": 2 } }, warn = vi.fn();
    vi.spyOn(console, "warn").mockImplementation(warn);
    expect(prepareRunChange(run.runId, k, "Removed n_cancel", { keepUnconfirmed: true })).toBe(1);
    const path = run.journal!.path;
    breakJournal(path); // the retract write fails, and so does cutting the line back off
    expect(cancelRunChange(run.runId, 1)).toBe(true);
    expect([run.journal!.path, existsSync(path), preparedRunChange(run.runId, 1)]).toEqual([`${path}.failed`, false, null]);
    expect(takeRunChanges(run, () => false)).toEqual({ changes: [], labels: [] });
    // The server stops: the set-aside journal is never replayed, so no receipt brings the cancelled removal back.
    crash(run);
    expect(recovery.recoverInterruptedRuns().recovered).not.toContain(run.runId);
    expect(new ReceiptStore(getStore(run.storeScope)).get(recovery.receiptIdFor(run.runId))).toBeNull();
    rmSync(`${path}.failed`);
  });

  it.skipIf(!canBreakJournal)("a cancel that can be made durable no way at all is refused, and the kept change stays kept here as after a restart", () => {
    const run = liveRun(), k = { ...removal("n_stuck"), clocks: { "4646": 1 } };
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(prepareRunChange(run.runId, k, "Removed n_stuck", { keepUnconfirmed: true })).toBe(1);
    // The file can be neither written, cut back, moved aside nor deleted: where it was and where it would go are both
    // folders that are not empty, and the journal's descriptor now writes nowhere.
    const path = run.journal!.path, moved = `${path}.moved`;
    renameSync(path, moved);
    for (const d of [path, `${path}.failed`]) { mkdirSync(d); writeFileSync(join(d, "x"), ""); }
    breakJournal(moved);
    expect(cancelRunChange(run.runId, 1)).toBe(false);
    expect(preparedRunChange(run.runId, 1)).toBe(k);
    // Its commit mark, taken off first, went back on when nothing reached the journal: both receipts still count it.
    const marked = new Set(marks(run));
    expect([...marked]).toEqual([1]);
    expect(takeRunChanges(run, (n) => marked.has(n))).toEqual({ changes: [k], labels: ["Removed n_stuck"] });
    for (const d of [path, `${path}.failed`]) rmSync(d, { recursive: true });
    // What a restart would read from that file: the kept change, as the live receipt has it.
    renameSync(moved, path);
    expect(readRunJournal(path)!.changes).toEqual([{ n: 1, change: k, label: "Removed n_stuck", keep: true }]);
  });

  it("a cancelled kept removal stays off the recovered receipt when its retract line is lost from the file (Devin's warning A on d41e07c)", () => {
    const run = liveRun(), board = { action: "create_board", boardId: "b_lost_retract" }, k = { ...removal("n_lost_retract"), clocks: { "4747": 1 } };
    expect(recordRunChange(run.runId, board, "Created board")).toBe(true);
    // A kept removal is marked when it is prepared, and a cancel takes the mark off before it writes the retract.
    expect(prepareRunChange(run.runId, k, "Removed n_lost_retract", { keepUnconfirmed: true })).toBe(2);
    expect(marks(run)).toEqual([1, 2]);
    expect(cancelRunChange(run.runId, 2)).toBe(true);
    expect(marks(run)).toEqual([1]);
    const path = run.journal!.path;
    crash(run);
    // The file loses its last line, the retract, exactly at the newline before it: what is left reads as certain.
    const text = readFileSync(path, "utf8");
    writeFileSync(path, text.slice(0, lineStart(text, '"t":"retract","n":2,')));
    expect(readRunJournal(path)).toMatchObject({ uncertain: false, changes: [{ n: 1 }, { n: 2, keep: true }], retracted: [] });
    // Before: a kept change counted with no mark at all, so the cancelled removal went back on the recovered receipt.
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([run.runId]);
    expect(new ReceiptStore(getStore(run.storeScope)).get(recovery.receiptIdFor(run.runId))!.changes).toEqual([board]);
    expect(marks(run)).toEqual([]);
  });

  // The store refuses the mark's read, its removal, or every statement on the marks (putting one back too), as SQLite
  // busy does.
  const busy: Array<[string, (sql: string) => boolean]> = [
    ["SELECT", (sql) => sql.startsWith("SELECT n FROM agent_change_marks")],
    ["DELETE", (sql) => sql.startsWith("DELETE FROM agent_change_marks")],
    ["every statement", (sql) => sql.includes("agent_change_marks")],
  ];
  for (const [statement, refused] of busy) {
    it(`a kept removal whose mark the store cannot take off (${statement} busy) is not cancelled, so a lost last line cannot bring a cancel back (Devin's warning A on d6c5213)`, () => {
      const run = liveRun(), board = { action: "create_board", boardId: "b_busy_unmark" }, k = { ...removal("n_busy_unmark"), clocks: { "5151": 1 } };
      expect(recordRunChange(run.runId, board, "Created board")).toBe(true);
      expect(prepareRunChange(run.runId, k, "Removed n_busy_unmark", { keepUnconfirmed: true })).toBe(2);
      const path = run.journal!.path, before = readFileSync(path, "utf8"), prepare = DatabaseSync.prototype.prepare;
      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
        if (refused(sql)) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
        return prepare.call(this, sql);
      });
      // Before: the retract was written and the cancel answered "cancelled" with mark 2 still on the store, so a file
      // that lost that last line at its newline put the cancelled removal back on the recovered receipt.
      expect(cancelRunChangeOutcome(run.runId, 2)).toBe("kept");
      vi.restoreAllMocks();
      // Nothing was written: the change stays, marked, on both receipts alike.
      expect([readFileSync(path, "utf8"), marks(run), preparedRunChange(run.runId, 2)]).toEqual([before, [1, 2], k]);
      // With the store working again, the cancel holds by the store, whatever then happens to its retract line.
      expect(cancelRunChangeOutcome(run.runId, 2)).toBe("cancelled");
      expect(marks(run)).toEqual([1]);
      crash(run);
      const text = readFileSync(path, "utf8");
      writeFileSync(path, text.slice(0, lineStart(text, '"t":"retract","n":2,')));
      expect(recovery.recoverInterruptedRuns().recovered).toEqual([run.runId]);
      expect(new ReceiptStore(getStore(run.storeScope)).get(recovery.receiptIdFor(run.runId))!.changes).toEqual([board]);
    });
  }

  describe("a kept removal cancelled inside a store transaction is not cancelled, and neither the store nor the journal is touched (Devin's warning on da6534a)", () => {
    /** Cancels change n inside a store transaction that commits or rolls back, noting every marks statement it prepares. */
    function cancelInside(run: LiveRun, n: number, end: "commit" | "rollback", refuseInsert = false) {
      const store = getStore(run.storeScope), prepare = DatabaseSync.prototype.prepare, touched: string[] = [];
      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
        if (sql.includes("agent_change_marks")) {
          touched.push(sql.split(" ")[0]!);
          if (refuseInsert && sql.startsWith("INSERT")) throw Object.assign(new Error("constraint failed"), { code: "ERR_SQLITE_ERROR", errcode: 19 });
        }
        return prepare.call(this, sql);
      });
      let outcome: string | undefined;
      // Asserted outside: inside a transaction that rolls back, a failed expect would be masked by the rollback's error.
      const run_ = () => store.transaction(() => { outcome = cancelRunChangeOutcome(run.runId, n); if (end === "rollback") throw new Error("rolled back"); });
      if (end === "rollback") expect(run_).toThrow("rolled back"); else run_();
      vi.restoreAllMocks();
      return { outcome, touched };
    }

    it("committed: the change stays, marked, and a cancel outside the transaction then holds", () => {
      const run = liveRun(), k = { ...removal("n_cancel_in_tx"), clocks: { "5252": 1 } };
      expect(prepareRunChange(run.runId, k, "Removed n_cancel_in_tx", { keepUnconfirmed: true })).toBe(1);
      const before = readFileSync(run.journal!.path, "utf8");
      expect(cancelInside(run, 1, "commit")).toEqual({ outcome: "kept", touched: [] });
      expect([readFileSync(run.journal!.path, "utf8"), marks(run), preparedRunChange(run.runId, 1)]).toEqual([before, [1], k]);
      expect(cancelRunChangeOutcome(run.runId, 1)).toBe("cancelled");
      expect(marks(run)).toEqual([]);
    });

    it("rolled back, with putting a mark back refused: no retract and no cancelled removal that a lost last line could bring back", () => {
      const run = liveRun(), board = { action: "create_board", boardId: "b_refused_remark" }, k = { ...removal("n_refused_remark"), clocks: { "5353": 1 } };
      expect(recordRunChange(run.runId, board, "Created board")).toBe(true);
      expect(prepareRunChange(run.runId, k, "Removed n_refused_remark", { keepUnconfirmed: true })).toBe(2);
      const path = run.journal!.path, before = readFileSync(path, "utf8");
      // Before: the mark's removal went through, putting it back was refused, so the cancel wrote a retract and said
      // "cancelled"; the rollback then restored the mark, and a file that lost that retract line recovered the removal.
      expect(cancelInside(run, 2, "rollback", true)).toEqual({ outcome: "kept", touched: [] });
      expect([readFileSync(path, "utf8"), marks(run), preparedRunChange(run.runId, 2)]).toEqual([before, [1, 2], k]);
      // Live and recovered receipts agree: both count the removal, which stayed.
      crash(run);
      expect(recovery.recoverInterruptedRuns().recovered).toEqual([run.runId]);
      expect(new ReceiptStore(getStore(run.storeScope)).get(recovery.receiptIdFor(run.runId))!.changes).toEqual([board, k]);
    });

    it("after a prepare that rolled back, no mark is made where none was", () => {
      const run = liveRun(), store = getStore(run.storeScope), k = { ...removal("n_no_mark"), clocks: { "5454": 1 } };
      expect(() => store.transaction(() => {
        expect(prepareRunChange(run.runId, k, "Removed n_no_mark", { keepUnconfirmed: true })).toBe(1);
        throw new Error("rolled back");
      })).toThrow("rolled back");
      const before = readFileSync(run.journal!.path, "utf8");
      expect(marks(run)).toEqual([]);
      // Before: the cancel read no mark, took that for a removal that might roll back, and wrote one in.
      expect(cancelInside(run, 1, "commit")).toEqual({ outcome: "kept", touched: [] });
      expect([readFileSync(run.journal!.path, "utf8"), marks(run)]).toEqual([before, []]);
    });

    it("a store that cannot say whether a transaction is open is taken to have one: kept, nothing touched", () => {
      const run = liveRun(), k = { ...removal("n_tx_unknown"), clocks: { "5555": 1 } };
      expect(prepareRunChange(run.runId, k, "Removed n_tx_unknown", { keepUnconfirmed: true })).toBe(1);
      const before = readFileSync(run.journal!.path, "utf8"), prepare = DatabaseSync.prototype.prepare, touched: string[] = [];
      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
        if (sql.includes("agent_change_marks")) touched.push(sql.split(" ")[0]!);
        return prepare.call(this, sql);
      });
      vi.spyOn(Object.getPrototypeOf(getStore(run.storeScope)), "inTransaction", "get").mockImplementation(() => { throw new Error("store closed"); });
      // Taken as no transaction, the cancel would take mark 1 off for good, find it could not say whether that held,
      // and answer kept: a kept change with no mark, which recovery of a version 4 journal does not count.
      const outcome = cancelRunChangeOutcome(run.runId, 1);
      vi.restoreAllMocks();
      expect({ outcome, touched }).toEqual({ outcome: "kept", touched: [] });
      expect([readFileSync(run.journal!.path, "utf8"), marks(run), preparedRunChange(run.runId, 1)]).toEqual([before, [1], k]);
    });
  });

  it("a kept removal prepared in a store transaction that rolls back counts on neither receipt: its mark went with it", () => {
    const run = liveRun(), store = getStore(run.storeScope), k = { ...removal("n_rolled"), clocks: { "4949": 1 } };
    expect(() => store.transaction(() => {
      expect(prepareRunChange(run.runId, k, "Removed n_rolled", { keepUnconfirmed: true })).toBe(1);
      throw new Error("rolled back");
    })).toThrow("rolled back");
    expect([marks(run), readRunJournal(run.journal!.path)!.changes.map((c) => [c.n, c.keep])]).toEqual([[], [[1, true]]]);
    const path = run.journal!.path, marked = new Set(marks(run));
    // The live receipt goes by the marks, as a recovered one does: a kept change without its mark is on neither.
    expect(takeRunChanges(run, (n) => marked.has(n))).toEqual({ changes: [], labels: [] });
    crash(run);
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([run.runId]);
    expect([new ReceiptStore(getStore(run.storeScope)).get(recovery.receiptIdFor(run.runId)), existsSync(path)]).toEqual([null, false]);
  });

  it("a kept removal whose commit mark cannot be written is refused at prepare, its line taken back", () => {
    const run = liveRun(), k = { ...removal("n_unmarked"), clocks: { "4848": 1 } };
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith("INSERT OR IGNORE INTO agent_change_marks")) throw Object.assign(new Error("constraint failed"), { code: "ERR_SQLITE_ERROR", errcode: 19 });
      return prepare.call(this, sql);
    });
    expect(prepareRunChange(run.runId, k, "Removed n_unmarked", { keepUnconfirmed: true })).toBeNull();
    vi.restoreAllMocks();
    expect([readRunJournal(run.journal!.path)!.changes, marks(run), run.changes ?? []]).toEqual([[], [], []]);
  });

  it("a mixed receipt replayed after a crash undoes the run's real changes and never one whose write did not happen", async () => {
    const run = liveRun(), store = getStore(run.storeScope);
    // A board a person made. The run prepared a change saying it made this board (undo would delete it), but that write
    // never happened, so the change was never confirmed.
    const theirs = store.createBoard({ title: "Their board" });
    expect(prepareRunChange(run.runId, { action: "create_board", boardId: theirs.id }, "Created board")).toBe(1);
    // Two real changes: one through the boards route, one prepared and then confirmed with proof of its write. The
    // confirmed one is a change this tree's undo can check: with lane 4's undo a typed save (its exact row), on main the
    // legacy create_board that main undoes.
    const res = await boards.POST(post("/api/boards", { title: "Agent board" }, { [RUN_HEADER]: run.runId }));
    expect(res.status).toBe(201);
    const mine = ((await res.json()) as { board: { id: string } }).board;
    let confirmed: Record<string, unknown>, confirmedUndone: () => boolean;
    if (checkedUndo) {
      const host = store.createBoard({ title: "Host board" });
      const item = store.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Saved by the run" }))).id;
      const { change, saves } = addSavesWithChange(store, host.id, [item]);
      confirmed = change;
      confirmedUndone = () => !store.listSaves(host.id).some((x) => x.id === saves[0]!.id);
    } else {
      const board = store.createBoard({ title: "Confirmed board" });
      confirmed = { action: "create_board", boardId: board.id };
      confirmedUndone = () => !store.listBoards().some((b) => b.id === board.id);
    }
    expect(prepareRunChange(run.runId, confirmed, "Created confirmed")).toBe(3);
    expect(confirmRunChange(run.runId, 3)).toBe(true);
    crash(run);

    expect(recovery.recoverInterruptedRuns().recovered).toEqual([run.runId]);
    const receiptId = recovery.receiptIdFor(run.runId);
    const changes = new ReceiptStore(store).get(receiptId)!.changes;
    expect(changes).toHaveLength(2);
    // The boards route records its own change: {action, boardId} here, the typed store change (v2, the made row in
    // rows.boards[0].after) with lane 4's route. Either way it names the run's own board and nothing of the person's.
    const routed = changes[0] as { action?: unknown; boardId?: unknown; rows?: { boards?: Array<{ before?: unknown; after?: { id?: unknown } | null }> } };
    expect(routed.action).toBe("create_board");
    expect(routed.boardId ?? routed.rows?.boards?.[0]?.after?.id).toBe(mine.id);
    if (routed.rows) expect([routed.rows.boards?.length, routed.rows.boards?.[0]?.before]).toEqual([1, null]);
    expect(JSON.stringify(changes)).not.toContain(theirs.id);
    // The confirmed change, exactly as prepared.
    expect(changes[1]).toEqual(JSON.parse(JSON.stringify(confirmed)));
    const undone = await undo.POST(post("/api/agent/undo", { receiptId }));
    expect([undone.status, ((await undone.json()) as { undone: boolean }).undone]).toEqual([200, true]);
    const ids = store.listBoards().map((b) => b.id);
    expect([ids.includes(mine.id), confirmedUndone(), ids.includes(theirs.id)]).toEqual([false, true, true]);
  });

  // Devin's probe (00:03): needs lane 4's undo, since main's deletes the renamed board.
  it.skipIf(!checkedUndo)("a recovered receipt whose legacy change names a board a person renamed since is refused whole, and every board stays", async () => {
    const run = liveRun(), store = getStore(run.storeScope);
    const theirs = store.createBoard({ title: "Their board" });
    expect(prepareRunChange(run.runId, { action: "create_board", boardId: theirs.id }, "Created board")).toBe(1);
    const res = await boards.POST(post("/api/boards", { title: "Agent board" }, { [RUN_HEADER]: run.runId }));
    expect(res.status).toBe(201);
    const mine = ((await res.json()) as { board: { id: string } }).board;
    const confirmed = store.createBoard({ title: "Confirmed board" });
    expect(prepareRunChange(run.runId, { action: "create_board", boardId: confirmed.id }, "Created confirmed")).toBe(3);
    expect(confirmRunChange(run.runId, 3)).toBe(true);
    crash(run);

    expect(recovery.recoverInterruptedRuns().recovered).toEqual([run.runId]);
    const receiptId = recovery.receiptIdFor(run.runId);
    // After the restart and before any undo, the person renames the board the legacy change names. That change carries
    // nothing to tell this board apart from the one the run made, so no part of the receipt may be undone.
    expect(store.updateBoard(confirmed.id, { title: "Renamed by owner" })?.title).toBe("Renamed by owner");
    const refused = await undo.POST(post("/api/agent/undo", { receiptId }));
    const body = (await refused.json()) as { outcome?: unknown; ok?: unknown; undone?: unknown; conflicts?: unknown[] };
    expect([refused.status, body.outcome, body.ok, body.undone]).toEqual([409, "refused", false, false]);
    expect(body.conflicts).toContainEqual(expect.objectContaining({ entity: "change", id: `create_board:${confirmed.id}`, code: "unsupported" }));
    expect(new ReceiptStore(store).get(receiptId)!.undoneAt).toBeNull();
    const titles = Object.fromEntries(store.listBoards().map((b) => [b.id, b.title]));
    expect([titles[confirmed.id], titles[mine.id], titles[theirs.id]]).toEqual(["Renamed by owner", "Agent board", "Their board"]);
  });
});
