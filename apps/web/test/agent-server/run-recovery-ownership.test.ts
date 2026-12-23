// @vitest-environment node
// Recovery only finishes what is certainly its own: the run's own reply, every committed change, its own database's
// journals and its own orphaned processes. Anything uncertain is kept for later or left alone.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AgentContext, ChatEvent } from "@stash/schema";
import type { JournalHeaderInput } from "@/agent-server/recovery/journal";
import { fixtureScope } from "../fixture-store";
import { alive, tempStore } from "../agent/server/helpers";
import { clearRunLeftovers, lineStart } from "./run-restart-helpers";

const dir = tempStore("run-recovery-ownership");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const recovery = await import("@/agent-server/recovery");
const journalModule = await import("@/agent-server/recovery/journal");
const { openRunJournal, readRunJournal } = journalModule;
const {
  AgentStore, agentChangeMarks, createBoardWithChange, getIdentityStore, getStore, markAgentChange, ReceiptStore, TransactionLostError, TransactionRollbackError,
} = await import("@stash/data");

const CTX: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
const OS_BOOT = Symbol.for("stash.os-boot");
const restartError = { type: "error", code: "agent_error", message: recovery.RESTART_MESSAGE } as const;
const interrupted = { type: "error", code: "agent_error", message: recovery.INTERRUPTED_MESSAGE } as const;
const sleepers: ChildProcess[] = [];

afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); Reflect.deleteProperty(globalThis, OS_BOOT);
  clearRunLeftovers(recovery.journalRoot());
});
afterAll(async () => { for (const p of sleepers) p.kill("SIGKILL"); await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

function conversation(title: string) {
  const scope = fixtureScope(), agent = agentStore(scope), c = agent.createConversation("library", title);
  const user = agent.appendMessage({ conversationId: c.id, role: "user", text: "do it", context: CTX });
  return { scope, agent, id: c.id, user };
}
/** A journal an earlier server left: another boot id, a writer that is gone. */
function leftJournal(c: ReturnType<typeof conversation>, over: Partial<JournalHeaderInput> = {}) {
  const runId = `r_${randomBytes(16).toString("hex")}`;
  const journal = openRunJournal(recovery.journalRoot(), {
    runId, boot: randomBytes(16).toString("hex"), pid: 2 ** 22 + 21, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 600_000,
    workspaceId: c.scope.workspaceId, userId: c.scope.userId, scope: "library", conversationId: c.id, userMessageId: c.user.id,
    store: recovery.storeName(), ...over,
  });
  return { runId, journal };
}
const receiptOf = (c: ReturnType<typeof conversation>, runId: string) => new ReceiptStore(getStore(c.scope)).get(recovery.receiptIdFor(runId));
/** A real "database or disk is full" error from node:sqlite, as a store that ran out of space throws it. */
function sqliteFull(): Error & { code?: string; errcode?: number } {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA max_page_count = 2; CREATE TABLE t(x)");
    for (;;) db.prepare("INSERT INTO t VALUES (?)").run("x".repeat(4096));
  } catch (e) { return e as Error & { code?: string; errcode?: number }; } finally { db.close(); }
}
const sleeper = () => { const p = spawn("sleep", ["30"], { detached: true, stdio: "ignore" }); sleepers.push(p); return p; };

describe("recovery finishes only what is certainly the run's own", () => {
  it("a reply saved before its id reached the journal is found by its run and settled once; no second reply appears", () => {
    const c = conversation("Saved first"), { runId, journal } = leftJournal(c);
    // The run's first save committed (its start, a tool call, the live placeholder); the server stopped before the
    // journal got the reply's id. The person then went on in the same conversation.
    const start: ChatEvent = { type: "start", conversationId: c.id, runId, model: "claude-opus-5-6" };
    const call: ChatEvent = { type: "tool_call", callId: "t1", name: "create_board", input: {} };
    const saved = c.agent.appendMessage({ conversationId: c.id, role: "assistant", text: "Making it", events: [start, call, interrupted], context: null });
    c.agent.appendMessage({ conversationId: c.id, role: "user", text: "and then?", context: CTX });
    expect(journal.change({ action: "create_board", boardId: "b_saved" }, "Created board")).toBe(1);
    markAgentChange(getStore(c.scope), runId, 1);
    // No end line: the server stopped here.
    const before = c.agent.listMessages(c.id);

    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [runId], failed: [] });
    const receipt = receiptOf(c, runId)!;
    const after = c.agent.listMessages(c.id);
    expect(after.map((m) => m.id)).toEqual(before.map((m) => m.id));
    expect(after.find((m) => m.id === saved.id)!.events).toEqual([
      start, call, { type: "receipt", receiptId: receipt.id, summary: "Created board", undoable: true, changeCount: 1 }, restartError,
    ]);
    // Only that reply changed, and a second pass changes nothing.
    expect(after.filter((m) => m.id !== saved.id)).toEqual(before.filter((m) => m.id !== saved.id));
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([]);
    expect(c.agent.listMessages(c.id)).toEqual(after);
  });

  it("keeps the journal and its marks when a line before a committed change cannot be read", () => {
    const c = conversation("Damaged"), store = getStore(c.scope), { runId, journal } = leftJournal(c);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(journal.change({ action: "create_board", boardId: "b_one" }, "One")).toBe(1);
    markAgentChange(store, runId, 1);
    appendFileSync(journal.path, "{\"t\":\"change\",\"n\":2,\"change\":{\"act\n"); // damaged on disk
    expect(journal.change({ action: "create_board", boardId: "b_two" }, "Two")).toBe(2);
    markAgentChange(store, runId, 2);
    journal.keep();
    expect(readRunJournal(journal.path)).toMatchObject({ damaged: true, changes: [{ n: 1 }] });

    // Change 2 committed but the journal no longer shows it: nothing is stored, nothing is cleared, nothing is deleted.
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [runId] });
    expect([existsSync(journal.path), [...agentChangeMarks(store, runId)], receiptOf(c, runId)]).toEqual([true, [1, 2], null]);
    // After the last attempt it is set aside for a person to look at, still with both marks.
    recovery.recoverInterruptedRuns(); recovery.recoverInterruptedRuns();
    expect([existsSync(`${journal.path}.failed`), [...agentChangeMarks(store, runId)], receiptOf(c, runId)]).toEqual([true, [1, 2], null]);
    expect(warn.mock.calls.at(-1)).toEqual(["[agent] run recovery failed; journal set aside"]);
    // Its damaged line may name media, so until a person deals with the file the sweep keeps this workspace's uploads.
    expect(() => recovery.pendingRunChanges(c.scope.workspaceId)).toThrow(/cannot be read/);
    rmSync(`${journal.path}.failed`);
  });

  it("keeps a damaged journal even when every committed change was read: lines after the damage may take one back", () => {
    const c = conversation("Damaged tail"), store = getStore(c.scope), { runId, journal } = leftJournal(c);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(journal.change({ action: "create_board", boardId: "b_kept" }, "Kept")).toBe(1);
    markAgentChange(store, runId, 1);
    appendFileSync(journal.path, "not a line\n");
    journal.keep();
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [runId] });
    expect([existsSync(journal.path), [...agentChangeMarks(store, runId)], receiptOf(c, runId)]).toEqual([true, [1], null]);
    rmSync(journal.path);
  });

  it("a committed last change cut off before its newline is never replayed: retried with its bytes untouched, then set aside byte for byte", () => {
    const c = conversation("Cut off"), store = getStore(c.scope), { runId, journal } = leftJournal(c);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const change = { action: "create_board", boardId: "b_committed_last" };
    expect(journal.change(change, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    // The file as an interrupted write leaves it: the change line whole but without its newline, nothing after it.
    const full = readFileSync(journal.path, "utf8"), cut = full.slice(0, lineStart(full, '"t":"end"', "last") - 1);
    writeFileSync(journal.path, cut);
    expect(readRunJournal(journal.path)).toMatchObject({ torn: true, uncertain: true, changes: [], attempts: 0 });
    expect([...agentChangeMarks(store, runId)]).toEqual([1]);

    // Each attempt fails, is counted beside the file and changes not one byte of it; nothing is replayed or cleared.
    for (const attempt of [1, 2]) {
      expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [runId] });
      expect([readFileSync(journal.path, "utf8"), readRunJournal(journal.path)!.attempts]).toEqual([cut, attempt]);
      expect([receiptOf(c, runId), [...agentChangeMarks(store, runId)]]).toEqual([null, [1]]);
      expect(warn.mock.calls.at(-1)).toEqual(["[agent] run recovery failed; retried on the next start"]);
    }
    // After the last attempt it is set aside exactly as it was, its mark kept.
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [runId] });
    expect([existsSync(journal.path), existsSync(`${journal.path}.attempts`), readFileSync(`${journal.path}.failed`, "utf8")]).toEqual([false, false, cut]);
    expect([receiptOf(c, runId), [...agentChangeMarks(store, runId)]]).toEqual([null, [1]]);
    expect(cut).toContain("b_committed_last");
    expect(warn.mock.calls.at(-1)).toEqual(["[agent] run recovery failed; journal set aside"]);
    // What the cut-off line names stays held for the upload sweep, and a later pass leaves the file alone.
    expect(recovery.pendingRunChanges(c.scope.workspaceId)).toContainEqual(change);
    const again = recovery.recoverInterruptedRuns();
    expect([again.recovered, again.failed].flat()).not.toContain(runId);
    expect(readFileSync(`${journal.path}.failed`, "utf8")).toBe(cut);
    rmSync(`${journal.path}.failed`);
  });

  it("a whole journal whose failed attempt cannot be counted on a full disk stays where it is, uncounted, and is recovered on a retry", () => {
    const c = conversation("Full disk"), store = getStore(c.scope), { runId, journal } = leftJournal(c);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(journal.change({ action: "create_board", boardId: "b_full_disk" }, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    expect(readRunJournal(journal.path)).toMatchObject({ torn: false, damaged: false, attempts: 0 });
    const bytes = readFileSync(journal.path, "utf8");
    // A failure that counts (not one on storage), and then the count itself cannot be written.
    vi.spyOn(ReceiptStore.prototype, "record").mockImplementationOnce(() => { throw new Error("receipt rejected"); });
    vi.spyOn(journalModule, "noteRecoveryAttempt").mockImplementationOnce(() => { throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" }); });

    const report = recovery.recoverInterruptedRuns();
    expect([report.failed, report.waiting, report.recovered]).toEqual([[runId], [runId], []]);
    // Not taken for a cut-off line: kept where recovery reads it, byte for byte, with no attempt counted.
    expect([existsSync(journal.path), existsSync(`${journal.path}.failed`), readFileSync(journal.path, "utf8")]).toEqual([true, false, bytes]);
    expect([readRunJournal(journal.path)!.attempts, [...agentChangeMarks(store, runId)], receiptOf(c, runId)]).toEqual([0, [1], null]);
    expect(warn.mock.calls.at(-1)).toEqual(["[agent] run recovery failed; attempt not counted; retried later"]);

    vi.restoreAllMocks();
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
    expect([receiptOf(c, runId)?.summary, [...agentChangeMarks(store, runId)], existsSync(journal.path)]).toEqual(["Created board", [], false]);
  });

  it("a store that is full is never counted, however often: an intact journal is not set aside for it, and is recovered once the store works", () => {
    const c = conversation("Store full"), store = getStore(c.scope), { runId, journal } = leftJournal(c);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(journal.change({ action: "create_board", boardId: "b_store_full" }, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    const bytes = readFileSync(journal.path, "utf8");
    const full = sqliteFull();
    expect([full.code, full.errcode]).toEqual(["ERR_SQLITE_ERROR", 13]);
    const record = vi.spyOn(ReceiptStore.prototype, "record").mockImplementation(() => { throw full; });
    // Before: each full store counted an attempt, and the third set the intact journal aside for good.
    for (let pass = 1; pass <= recovery.MAX_RECOVERY_ATTEMPTS + 2; pass++) {
      expect(recovery.recoverInterruptedRuns()).toMatchObject({ failed: [runId], waiting: [runId], recovered: [] });
      expect([existsSync(journal.path), existsSync(`${journal.path}.failed`), readFileSync(journal.path, "utf8"), readRunJournal(journal.path)!.attempts])
        .toEqual([true, false, bytes, 0]);
      expect([[...agentChangeMarks(store, runId)], receiptOf(c, runId)]).toEqual([[1], null]);
    }
    expect(record).toHaveBeenCalledTimes(recovery.MAX_RECOVERY_ATTEMPTS + 2);
    expect(warn.mock.calls.at(-1)).toEqual(["[agent] run recovery failed on storage; attempt not counted; retried later"]);
    vi.restoreAllMocks();
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
    expect([receiptOf(c, runId)?.summary, [...agentChangeMarks(store, runId)], existsSync(journal.path)]).toEqual(["Created board", [], false]);
  });

  it("a store that runs out of real pages under 25 typed board changes is retried, never counted: the run is recovered once there is room (Astra blocker 1 on 297c2e0)", () => {
    const c = conversation("Real pages"), store = getStore(c.scope), { runId, journal } = leftJournal(c);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ids: string[] = [];
    for (let i = 1; i <= 25; i++) {
      // As a route records one: the board, its typed change and the change's mark in one store transaction.
      store.transaction(() => {
        const { board, change } = createBoardWithChange(store, { title: `Board ${i}`, description: `${i} `.repeat(1500) });
        expect(journal.change(change, `Created board ${i}`)).toBe(i);
        markAgentChange(store, runId, i);
        ids.push(board.id);
      });
    }
    journal.keep();
    const bytes = readFileSync(journal.path, "utf8");
    const db = getIdentityStore().db, pages = Number(db.prepare("PRAGMA page_count").get()!.page_count);
    const boardsLeft = () => ids.filter((id) => store.getBoard(id)).length;
    // The database may not grow by one page: the receipt that holds 25 boards does not fit, and SQLite rolls the
    // recovery's whole transaction back by itself (SQLITE_FULL).
    db.exec(`PRAGMA max_page_count = ${pages}`);
    try {
      for (let pass = 1; pass <= recovery.MAX_RECOVERY_ATTEMPTS + 1; pass++) {
        // Before (#11 50f0ec1): a second ROLLBACK replaced the storage error with "no transaction is active", each pass
        // was counted, and the third set the intact journal aside with no receipt.
        expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [runId], waiting: [runId] });
        expect(warn.mock.calls.at(-1)).toEqual(["[agent] run recovery failed on storage; attempt not counted; retried later"]);
        expect([existsSync(journal.path), existsSync(`${journal.path}.failed`), readFileSync(journal.path, "utf8"), readRunJournal(journal.path)!.attempts])
          .toEqual([true, false, bytes, 0]);
        expect([boardsLeft(), agentChangeMarks(store, runId).size, receiptOf(c, runId)]).toEqual([25, 25, null]);
      }
    } finally { db.exec("PRAGMA max_page_count = 1073741823"); }
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
    const receipt = receiptOf(c, runId)!;
    expect([receipt.changes.length, receipt.summary.startsWith("Created board 1"), boardsLeft(), agentChangeMarks(store, runId).size, existsSync(journal.path)])
      .toEqual([25, true, 25, 0, false]);
  });

  it("a reply holding an event of a tool this server no longer has is left as it was, and never holds the receipt back (Astra warning on 297c2e0)", () => {
    const c = conversation("Retired tool"), store = getStore(c.scope), { runId, journal } = leftJournal(c);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const start = { type: "start", conversationId: c.id, runId, model: "claude-opus-5-6" } as ChatEvent;
    const reply = c.agent.appendMessage({ conversationId: c.id, role: "assistant", text: "Working", events: [start, interrupted], context: null });
    // Saved by an earlier server whose agent still had this tool: read back as tool_other, which the store refuses to write.
    const stored = [start, { type: "tool_call", callId: "call_retired", name: "retired_tool", input: {} }, interrupted];
    getIdentityStore().db.prepare("UPDATE agent_messages SET events = ? WHERE id = ?").run(JSON.stringify(stored), reply.id);
    expect(c.agent.listMessages(c.id).find((m) => m.id === reply.id)!.events.map((e) => e.type)).toEqual(["start", "tool_other", "error"]);
    journal.reply(reply.id);
    expect(journal.change({ action: "create_board", boardId: "b_retired" }, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    // Before: settling the reply threw, so each attempt failed and the third set the journal aside with no receipt.
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
    expect([receiptOf(c, runId)?.summary, [...agentChangeMarks(store, runId)], existsSync(journal.path)]).toEqual(["Created board", [], false]);
    expect(warn.mock.calls.at(-1)).toEqual(["[agent] run reply could not be settled; the receipt is stored without it"]);
    const row = getIdentityStore().db.prepare("SELECT events FROM agent_messages WHERE id = ?").get(reply.id) as { events: string };
    expect(JSON.parse(row.events)).toEqual(stored);
  });

  it("a reply whose settling fails on storage still fails the whole attempt, uncounted", () => {
    const c = conversation("Reply on storage"), store = getStore(c.scope), { runId, journal } = leftJournal(c);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const start = { type: "start", conversationId: c.id, runId, model: "claude-opus-5-6" } as ChatEvent;
    const reply = c.agent.appendMessage({ conversationId: c.id, role: "assistant", text: "Working", events: [start, interrupted], context: null });
    journal.reply(reply.id);
    expect(journal.change({ action: "create_board", boardId: "b_reply_full" }, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    const full = sqliteFull();
    const update = vi.spyOn(AgentStore.prototype, "updateReply").mockImplementation(() => { throw full; });
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [runId], waiting: [runId] });
    expect([receiptOf(c, runId), [...agentChangeMarks(store, runId)], readRunJournal(journal.path)!.attempts]).toEqual([null, [1], 0]);
    update.mockRestore();
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
    expect(c.agent.listMessages(c.id).find((m) => m.id === reply.id)!.events).toContainEqual(expect.objectContaining({ type: "receipt", changeCount: 1 }));
  });

  it("tells storage that may work later from failures of the journal itself", () => {
    const sqlite = (errcode: number) => Object.assign(new Error("sqlite"), { code: "ERR_SQLITE_ERROR", errcode });
    const transient = [
      sqliteFull(), sqlite(5), sqlite(6), sqlite(10 | (3 << 8)), sqlite(14), { code: "SQLITE_FULL" }, { code: "SQLITE_IOERR_WRITE" }, { code: "SQLITE_BUSY" },
      { code: "ENOSPC" }, { code: "EIO" }, new Error("wrapped", { cause: sqliteFull() }),
      // The store's transaction errors (#11): SQLite lost the transaction after the code that saw why caught it, and a
      // rollback that failed twice, whatever made it roll back.
      new TransactionLostError(), new TransactionRollbackError(sqliteFull(), sqlite(10)), new TransactionRollbackError(new Error("receipt rejected"), sqlite(10)),
    ];
    const lasting = [
      new Error("run journal is not certain"), new Error("run journal is missing committed changes"), sqlite(19), sqlite(1), { code: "SQLITE_CONSTRAINT" },
      { code: "ERR_SQLITE_ERROR" }, { code: "SQLITE_FULLY" }, { code: "ERR_STASH_TRANSACTION" }, null, "SQLITE_FULL",
    ];
    expect(transient.map((e) => recovery.storageTrouble(e))).toEqual(transient.map(() => true));
    expect(lasting.map((e) => recovery.storageTrouble(e))).toEqual(lasting.map(() => false));
  });

  it("a journal that cannot be read just now is retried later, never set aside or counted as an attempt", () => {
    const c = conversation("Transient"), { runId, journal } = leftJournal(c);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(journal.change({ action: "create_board", boardId: "b_later" }, "Later")).toBe(1);
    markAgentChange(getStore(c.scope), runId, 1);
    journal.keep();
    const eio = () => { throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }); };
    expect(recovery.recoverInterruptedRuns(Date.now(), eio)).toEqual({ recovered: [], skipped: [runId], waiting: [runId], failed: [], stopped: 0 });
    expect([existsSync(journal.path), existsSync(`${journal.path}.failed`), readRunJournal(journal.path)!.attempts]).toEqual([true, false, 0]);
    expect(warn.mock.calls.map((x) => x.join(" "))).toEqual(["[agent] run journal could not be read; retried later"]);
    // Through ensureRunsRecovered the pass is not finished, so a chat a minute later reads it again and recovers it.
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
    expect(receiptOf(c, runId)?.summary).toBe("Later");
  });

  it("a journal still getting its header waits; one past the grace, or with a whole header that is not valid, is set aside", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const root = recovery.journalRoot(), path = (id: string) => join(root, `${id}.jsonl`), id = () => `r_${randomBytes(16).toString("hex")}`;
    const fresh = id(), stale = id(), invalid = id(), t = Date.now();
    writeFileSync(path(fresh), "{\"v\":1,\"t\":\"run\",\"runId\":\"r_", { mode: 0o600 });
    writeFileSync(path(stale), "", { mode: 0o600 });
    utimesSync(path(stale), new Date(t - recovery.HEADER_GRACE_MS - 1000), new Date(t - recovery.HEADER_GRACE_MS - 1000));
    writeFileSync(path(invalid), "{\"v\":1,\"t\":\"run\"}\n", { mode: 0o600 });
    const report = recovery.recoverInterruptedRuns(t);
    expect(report.waiting).toEqual([fresh]);
    expect([existsSync(path(fresh)), existsSync(`${path(stale)}.failed`), existsSync(`${path(invalid)}.failed`)]).toEqual([true, true, true]);
    // Once it is past the grace too, it goes the same way.
    expect(recovery.recoverInterruptedRuns(t + recovery.HEADER_GRACE_MS + 1000).waiting).toEqual([]);
    expect(existsSync(`${path(fresh)}.failed`)).toBe(true);
    for (const p of [fresh, stale, invalid]) rmSync(`${path(p)}.failed`);
  });

  it("a writer that finishes its header between recovery's read and its check is not set aside, and its run keeps taking changes", () => {
    // Astra case 5: the first read found the file still empty; the writer then wrote its whole header, so the check
    // that a header is still coming said no. Before: the valid, live journal was set aside, and the writer went on
    // accepting changes into a file recovery never reads.
    const c = conversation("Header race"), { runId, journal } = leftJournal(c, { boot: recovery.bootId(), pid: process.pid });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let raced = 0;
    const read = (path: string) => (path === journal.path && raced++ === 0 ? null : readRunJournal(path));
    const report = recovery.recoverInterruptedRuns(Date.now(), read);
    expect([raced, report.skipped.includes(runId), existsSync(journal.path), existsSync(`${journal.path}.failed`)]).toEqual([2, true, true, false]);
    expect(warn.mock.calls.map((x) => x.join(" "))).not.toContain("[agent] run journal unreadable; set aside");
    expect(journal.change({ action: "create_board", boardId: "b_race" })).toBe(1);
    expect(readRunJournal(journal.path)!.changes.map((x) => x.n)).toEqual([1]);
    journal.discard();
  });

  it("a writer whose file someone else moved takes no more changes: recovery would never find them", () => {
    const c = conversation("Moved"), warn = vi.fn(), runId = `r_${randomBytes(16).toString("hex")}`;
    const journal = openRunJournal(recovery.journalRoot(), {
      runId, boot: recovery.bootId(), pid: process.pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 600_000,
      workspaceId: c.scope.workspaceId, userId: c.scope.userId, scope: "library", conversationId: c.id, userMessageId: c.user.id, store: recovery.storeName(),
    }, warn);
    expect(journal.change({ action: "create_board", boardId: "b_before" })).toBe(1);
    const path = journal.path;
    renameSync(path, `${path}.failed`);
    expect([journal.failed, journal.change({ action: "create_board", boardId: "b_after" }), journal.room]).toEqual([true, "failed", 0]);
    expect(warn.mock.calls).toEqual([["run journal is no longer where recovery reads it; it takes no more changes"]]);
    expect(readRunJournal(`${path}.failed`)!.changes.map((x) => x.n)).toEqual([1]);
    journal.discard();
    rmSync(`${path}.failed`, { force: true });
  });

  it("never settles a reply that another run started, or that no run started, even when the journal names it", () => {
    for (const events of [
      (c: ReturnType<typeof conversation>) => [{ type: "start", conversationId: c.id, runId: `r_${randomBytes(16).toString("hex")}`, model: "claude-opus-5-6" }, interrupted] as ChatEvent[],
      () => [interrupted] as ChatEvent[],
    ]) {
      const c = conversation("Not its reply"), { runId, journal } = leftJournal(c);
      const theirs = c.agent.appendMessage({ conversationId: c.id, role: "assistant", text: "Theirs", events: events(c), context: null });
      journal.reply(theirs.id);
      expect(journal.change({ action: "create_board", boardId: "b_not_theirs" }, "Created board")).toBe(1);
      markAgentChange(getStore(c.scope), runId, 1);
      const before = c.agent.listMessages(c.id);
      expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [runId], failed: [] });
      // Before: that reply got this run's receipt and the restart line. The receipt is stored all the same.
      expect([c.agent.listMessages(c.id), receiptOf(c, runId)?.summary]).toEqual([before, "Created board"]);
    }
  });

  it("settles its own reply, found by its start, when the journal names another run's", () => {
    const c = conversation("Own by start"), { runId, journal } = leftJournal(c), other = `r_${randomBytes(16).toString("hex")}`;
    const mine: ChatEvent = { type: "start", conversationId: c.id, runId, model: "claude-opus-5-6" };
    const theirsStart: ChatEvent = { type: "start", conversationId: c.id, runId: other, model: "claude-opus-5-6" };
    const own = c.agent.appendMessage({ conversationId: c.id, role: "assistant", text: "Mine", events: [mine, interrupted], context: null });
    const theirs = c.agent.appendMessage({ conversationId: c.id, role: "assistant", text: "Theirs", events: [theirsStart, interrupted], context: null });
    journal.reply(theirs.id);
    expect(journal.change({ action: "create_board", boardId: "b_own_start" }, "Created board")).toBe(1);
    markAgentChange(getStore(c.scope), runId, 1);
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [runId] });
    const after = c.agent.listMessages(c.id), receipt = receiptOf(c, runId)!;
    expect(after.find((m) => m.id === own.id)!.events).toEqual([mine, { type: "receipt", receiptId: receipt.id, summary: "Created board", undoable: true, changeCount: 1 }, restartError]);
    expect(after.find((m) => m.id === theirs.id)!.events).toEqual([theirsStart, interrupted]);
  });

  it("does not take the reply after its message for an appended one when another run started it", () => {
    const c = conversation("Next is theirs"), { runId, journal } = leftJournal(c);
    const theirsStart: ChatEvent = { type: "start", conversationId: c.id, runId: `r_${randomBytes(16).toString("hex")}`, model: "claude-opus-5-6" };
    const theirs = c.agent.appendMessage({ conversationId: c.id, role: "assistant", text: "Theirs", events: [theirsStart, restartError], context: null });
    expect(journal.change({ action: "create_board", boardId: "b_next" }, "Created board")).toBe(1);
    markAgentChange(getStore(c.scope), runId, 1);
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [runId] });
    expect(c.agent.listMessages(c.id).find((m) => m.id === theirs.id)!.events).toEqual([theirsStart, restartError]);
  });

  it("a server on another database in the same folder, with the same actor, leaves the journal, its orphan and its media alone", async () => {
    const c = conversation("Database A"), { runId, journal } = leftJournal(c), change = { action: "delete_item", media: { root: "store", path: "uploads/only-a.png" } };
    expect(journal.change(change, "Deleted")).toBe(1);
    markAgentChange(getStore(c.scope), runId, 1);
    const own = sleeper();
    journal.child(own.pid!, recovery.processStartTime(own.pid!));
    journal.keep();

    // Database B: another file in the same folder, whose personal workspace has the very same owner.
    vi.stubEnv("STASH_DB", join(dirname(process.env.STASH_DB!), "other.db"));
    vi.stubEnv("STASH_CANVAS_DB", join(dirname(process.env.STASH_DB!), "other-canvas.db"));
    vi.stubEnv("STASH_STORE_MEDIA", join(dirname(process.env.STASH_DB!), "other-media"));
    expect([recovery.storeName(), recovery.journalRoot()]).toEqual(["other.db", dirname(journal.path)]);
    const b = getIdentityStore().db;
    b.prepare("INSERT INTO users(id,created_at) VALUES (?,0)").run(c.scope.userId);
    b.prepare("INSERT INTO workspaces(id,name,created_at) VALUES (?,'Personal',0)").run(c.scope.workspaceId);
    b.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,?,'owner',0,0)").run(c.scope.workspaceId, c.scope.userId);
    expect(fixtureScope()).toEqual(c.scope);
    const report = recovery.recoverInterruptedRuns();
    expect(report).toMatchObject({ recovered: [], waiting: [], failed: [], stopped: 0 });
    expect(report.skipped).toContain(runId);
    expect([existsSync(journal.path), alive(own.pid!), receiptOf(c, runId)]).toEqual([true, true, null]);
    expect(recovery.pendingRunChanges(c.scope.workspaceId)).not.toContainEqual(change);

    // Back on database A, its own server recovers it, orphan included.
    vi.unstubAllEnvs();
    expect(recovery.pendingRunChanges(c.scope.workspaceId)).toContainEqual(change);
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [runId], stopped: 1 });
    await vi.waitFor(() => expect(alive(own.pid!)).toBe(false), { timeout: 5000 });
    expect(receiptOf(c, runId)?.changes).toEqual([change]);
  });

  it("a journal that names no database is never recovered, but its media stays protected", () => {
    const c = conversation("No database"), { runId, journal } = leftJournal(c, { store: undefined }), change = { action: "delete_item", media: { root: "store", path: "uploads/unknown.png" } };
    expect(journal.change(change)).toBe(1);
    markAgentChange(getStore(c.scope), runId, 1);
    journal.keep();
    const report = recovery.recoverInterruptedRuns();
    expect(report.skipped).toContain(runId);
    expect([report.recovered, report.waiting, report.failed].flat()).not.toContain(runId);
    expect([existsSync(journal.path), receiptOf(c, runId)]).toEqual([true, null]);
    expect(recovery.pendingRunChanges(c.scope.workspaceId)).toContainEqual(change);
    rmSync(journal.path);
  });

  it.skipIf(process.platform !== "linux")("stops an orphaned agent only when OS boot, pid and start time all match; anything uncertain is left running", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const noStart = sleeper(), otherBoot = sleeper(), otherStart = sleeper(), unreadable = sleeper(), own = sleeper();
    const boot = recovery.osBootId()!, id = (p: ChildProcess) => recovery.processStartTime(p.pid!)!;
    expect(id(own)).toMatch(new RegExp(`^proc:${boot}:\\d+$`));
    // Synthetic mismatches: the same process recorded under another OS boot, or with another start tick.
    const children = [
      { pid: noStart.pid!, start: null },
      { pid: otherBoot.pid!, start: id(otherBoot).replace(boot, "00000000-0000-4000-8000-000000000000") },
      { pid: otherStart.pid!, start: id(otherStart).replace(/:(\d+)$/, (_, t: string) => `:${Number(t) + 1}`) },
    ];
    expect(recovery.stopOrphanedAgent(`r_${"0".repeat(32)}`, children)).toBe(0);
    // The live identity cannot be read (this OS boot unknown): not confirmed either.
    const recorded = { pid: unreadable.pid!, start: id(unreadable) };
    (globalThis as Record<symbol, unknown>)[OS_BOOT] = null;
    expect([recovery.processStartTime(unreadable.pid!), recovery.stopOrphanedAgent(`r_${"1".repeat(32)}`, [recorded])]).toEqual([null, 0]);
    Reflect.deleteProperty(globalThis, OS_BOOT);
    // Only the exact identity is stopped.
    expect(recovery.stopOrphanedAgent(`r_${"2".repeat(32)}`, [{ pid: own.pid!, start: id(own) }])).toBe(1);
    await vi.waitFor(() => expect(alive(own.pid!)).toBe(false), { timeout: 5000 });
    expect([noStart, otherBoot, otherStart, unreadable].map((p) => alive(p.pid!))).toEqual([true, true, true, true]);
  });
});
