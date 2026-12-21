// @vitest-environment node
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AgentContext, ChatEvent } from "@stash/schema";
import type { LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { PNG_1X1 } from "../library/_helpers";
import { ndjson, post, tempStore } from "../agent/server/helpers";
import { breakJournal, canBreakJournal, scripted, writeScriptedCli } from "./run-restart-helpers";

const dir = tempStore("run-changes");
const chat = await import("@/app/api/agent/chat/route");
const boards = await import("@/app/api/boards/route");
const {
  agentGlobals, closeRun, MAX_RUN_CHANGES, recordRunChange, retractRunChange, runChangeRefusal, settleJobs, takeRunChanges,
} = await import("@/agent-server/state");
const { listRunJournals, openRunJournal, readRunJournal, setJournalAside } = await import("@/agent-server/recovery/journal");
const { ensureRunsRecovered, pendingRunChanges } = await import("@/agent-server/recovery");
const { agentChangeMarks, clearAgentChangeMarks, deleteUploads, getIdentityStore, getStore, saveUpload, setPendingAgentChanges, uploadExists } = await import("@stash/data");

const cli = writeScriptedCli(dir);
const LIB = { type: "library" } as const;
const CTX: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
const made: string[] = [];
const streams: Array<() => Promise<unknown>> = [];
afterEach(() => {
  for (const id of made.splice(0)) {
    const run = agentGlobals().runs.get(id);
    if (run) { if (typeof run.journal?.discard === "function") run.journal.discard(); closeRun(run); agentGlobals().runs.delete(id); }
    // A run's marks go with its journal, as its receipt takes them: one left without its line holds the sweep back.
    getIdentityStore().db.prepare("DELETE FROM agent_change_marks WHERE run_id=?").run(id);
  }
});
afterAll(async () => {
  for (const run of agentGlobals().runs.values()) run.shutdown?.();
  await Promise.all(streams.map((s) => s().catch(() => undefined)));
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

const journalDir = () => join(dirname(process.env.STASH_DB!), "agent-run-journal");
const newRunId = () => `r_${randomBytes(16).toString("hex")}`;
/** Another workspace the fixture owner is an active member of (or, with `member` false, is not). */
function workspace(workspaceId: string, member = true): string {
  const db = getIdentityStore().db, { userId } = fixtureScope();
  db.prepare("INSERT OR IGNORE INTO workspaces(id,name,created_at) VALUES (?,?,0)").run(workspaceId, workspaceId);
  if (member) db.prepare("INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,?,'owner',0,0)").run(workspaceId, userId);
  return workspaceId;
}
/** A live run as the routes see it: with a real journal, one that could not be opened (null), a failed one, or none. */
function liveRun(journal: "real" | "none" | "null" | "failed" = "real", workspaceId?: string): LiveRun {
  const runId = newRunId(), storeScope = workspaceId ? { ...fixtureScope(), workspaceId } : fixtureScope();
  const run: LiveRun = {
    runId, scope: "library", agentName: "chat", conversationId: `c_${"a".repeat(32)}`, storeScope,
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push: () => undefined,
  };
  if (journal === "real") run.journal = openRunJournal(journalDir(), {
    runId, boot: randomBytes(16).toString("hex"), pid: process.pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 60_000,
    workspaceId: storeScope.workspaceId, userId: storeScope.userId, scope: "library", conversationId: run.conversationId, userMessageId: `m_${"b".repeat(32)}`,
  });
  if (journal === "null") run.journal = null;
  if (journal === "failed") run.journal = { failed: true } as NonNullable<LiveRun["journal"]>;
  agentGlobals().runs.set(runId, run);
  made.push(runId);
  return run;
}
const journalChanges = (run: LiveRun) => readRunJournal(run.journal!.path)!.changes.map((c) => [c.n, c.change, c.label]);
const snapshot = (run: LiveRun) => JSON.stringify([run.changes ?? [], run.changeLabels ?? [], run.journal ? readFileSync(run.journal.path, "utf8") : null]);

describe("recording an agent run's changes (contract for the routes)", () => {
  it("MAX_RUN_CHANGES is 500", () => expect(MAX_RUN_CHANGES).toBe(500));

  it("records a change in memory and in the journal, with its label, before returning true", () => {
    const run = liveRun();
    expect(runChangeRefusal(run.runId)).toBeNull();
    const a = { action: "create_board", boardId: "b_1" }, b = { action: "rename_board", boardId: "b_1", before: { title: "x" } };
    expect([recordRunChange(run.runId, a, "  Created board  "), recordRunChange(run.runId, b)]).toEqual([true, true]);
    expect([run.changes, run.changeLabels]).toEqual([[a, b], ["Created board"]]);
    // Written to the file by the time the call returns: another reader sees it at once.
    expect(journalChanges(run)).toEqual([[1, a, "Created board"], [2, b, undefined]]);
  });

  it("refuses without keeping anything: no run, a closed run, a journal that did not open or has failed", () => {
    const change = { action: "create_board", boardId: "b_x" };
    expect([runChangeRefusal(undefined), runChangeRefusal(null), runChangeRefusal("r_missing")]).toEqual(["no-run", "no-run", "no-run"]);
    expect([recordRunChange(undefined, change), recordRunChange("r_missing", change)]).toEqual([false, false]);

    const closed = liveRun();
    recordRunChange(closed.runId, { action: "first" });
    closeRun(closed);
    const closedBefore = snapshot(closed);
    expect([runChangeRefusal(closed.runId), recordRunChange(closed.runId, change, "late")]).toEqual(["no-run", false]);
    expect(snapshot(closed)).toBe(closedBefore);

    for (const kind of ["null", "failed"] as const) {
      const run = liveRun(kind);
      expect([runChangeRefusal(run.runId), recordRunChange(run.runId, change, "label")]).toEqual(["journal-unavailable", false]);
      expect([run.changes, run.changeLabels]).toEqual([undefined, undefined]);
    }

    // A run made without a journal at all (as tests make them) still records, in memory.
    const bare = liveRun("none");
    expect([runChangeRefusal(bare.runId), recordRunChange(bare.runId, change, "label"), bare.changes]).toEqual([null, true, [change]]);
  });

  it("500 changes fill the run: the next mutation is refused and nothing of it is kept", () => {
    const run = liveRun();
    for (let i = 1; i <= MAX_RUN_CHANGES; i++) expect(recordRunChange(run.runId, { action: "create_board", boardId: `b_${i}` }, `board ${i}`)).toBe(true);
    const before = snapshot(run);
    expect([runChangeRefusal(run.runId), recordRunChange(run.runId, { action: "create_board", boardId: "b_501" }, "board 501")]).toEqual(["full", false]);
    expect(snapshot(run)).toBe(before);
    expect(readRunJournal(run.journal!.path)!.changes).toHaveLength(MAX_RUN_CHANGES);
    // A retract frees a place again.
    expect(retractRunChange(run.runId, run.changes![499]!)).toBe(true);
    expect([runChangeRefusal(run.runId), recordRunChange(run.runId, { action: "create_board", boardId: "b_again" })]).toEqual([null, true]);
  });

  it("runChangeRefusal writes nothing and changes nothing", () => {
    const run = liveRun();
    recordRunChange(run.runId, { action: "create_board", boardId: "b_1" }, "one");
    const before = snapshot(run);
    for (let i = 0; i < 5; i++) runChangeRefusal(run.runId);
    expect(snapshot(run)).toBe(before);
  });

  it("a change that is not JSON is refused and keeps nothing; the journal stays usable", () => {
    for (const kind of ["real", "none"] as const) {
      const run = liveRun(kind);
      const cyclic: Record<string, unknown> = { action: "loop" }; cyclic.self = cyclic;
      expect(recordRunChange(run.runId, cyclic, "loop")).toBe(false);
      expect([run.changes, run.changeLabels, runChangeRefusal(run.runId)]).toEqual([undefined, undefined, null]);
      expect(recordRunChange(run.runId, { action: "after" })).toBe(true);
    }
  });

  it.skipIf(!canBreakJournal)("a journal write that fails keeps nothing of the change and refuses every later one", () => {
    const run = liveRun();
    expect(recordRunChange(run.runId, { action: "create_board", boardId: "b_1" }, "one")).toBe(true);
    breakJournal(run.journal!.path);
    const before = snapshot(run);
    expect(recordRunChange(run.runId, { action: "create_board", boardId: "b_2" }, "two")).toBe(false);
    expect(snapshot(run)).toBe(before);
    expect([run.journal!.failed, runChangeRefusal(run.runId), recordRunChange(run.runId, { action: "create_board", boardId: "b_3" })]).toEqual([true, "journal-unavailable", false]);
    expect([run.changes, run.changeLabels]).toEqual([[{ action: "create_board", boardId: "b_1" }], ["one"]]);
  });

  it.skipIf(!canBreakJournal)("a failed flush to disk after a recorded change refuses the changes that follow", async () => {
    const run = liveRun();
    expect(recordRunChange(run.runId, { action: "create_board", boardId: "b_1" })).toBe(true);
    breakJournal(run.journal!.path);
    expect(runChangeRefusal(run.runId)).toBeNull(); // the flush has not run yet
    await new Promise((r) => setImmediate(r));
    expect([runChangeRefusal(run.runId), recordRunChange(run.runId, { action: "create_board", boardId: "b_2" })]).toEqual(["journal-unavailable", false]);
    expect(run.changes).toEqual([{ action: "create_board", boardId: "b_1" }]);
  });

  it("retracts a change whose write did not commit, from memory and from the journal, labels kept in step", () => {
    const run = liveRun();
    const a = { action: "a" }, b = { action: "b" }, c = { action: "c" }, d = { action: "d" };
    recordRunChange(run.runId, a, "A"); recordRunChange(run.runId, b); recordRunChange(run.runId, c, "C"); recordRunChange(run.runId, d, "D");
    expect(retractRunChange(run.runId, c)).toBe(true);
    expect([run.changes, run.changeLabels]).toEqual([[a, b, d], ["A", "D"]]);
    expect(retractRunChange(run.runId, b)).toBe(true);
    expect([run.changes, run.changeLabels]).toEqual([[a, d], ["A", "D"]]);
    expect([retractRunChange(run.runId, c), retractRunChange(run.runId, { action: "a" }), retractRunChange("r_missing", a)]).toEqual([false, false, false]);
    expect(journalChanges(run)).toEqual([[1, a, "A"], [4, d, "D"]]);
    // The same object recorded twice: the latest record goes first.
    recordRunChange(run.runId, a, "A again");
    expect(retractRunChange(run.runId, a)).toBe(true);
    expect([run.changes, run.changeLabels, journalChanges(run).map(([n]) => n)]).toEqual([[a, d], ["A", "D"], [1, 4]]);
    // Once the run has ended, its changes are in its receipt and stay there.
    const taken = takeRunChanges(run);
    closeRun(run);
    expect([taken, retractRunChange(run.runId, a)]).toEqual([{ changes: [a, d], labels: ["A", "D"] }, false]);
  });

  it("marks each change in the caller's store transaction: a write that rolls back leaves no mark, and the receipt drops it", () => {
    const run = liveRun(), store = getStore(run.storeScope);
    const a = { action: "a" }, b = { action: "b" }, c = { action: "c" };
    store.transaction(() => expect(recordRunChange(run.runId, a, "A")).toBe(true));
    // The server stops between b's journal line and its COMMIT, and nothing takes b back: its mark rolls back with it.
    expect(() => store.transaction(() => { expect(recordRunChange(run.runId, b, "B")).toBe(true); throw new Error("stopped"); })).toThrow("stopped");
    // A record after the commit (no open transaction) commits its mark on its own.
    expect(recordRunChange(run.runId, c, "C")).toBe(true);
    const marked = agentChangeMarks(store, run.runId);
    expect([[...marked], journalChanges(run).map(([n]) => n)]).toEqual([[1, 3], [1, 2, 3]]);
    expect(takeRunChanges(run, (n) => marked.has(n))).toEqual({ changes: [a, c], labels: ["A", "C"] });
  });

  it("a mark the store refuses refuses the change and takes its journal line back; the journal stays usable", () => {
    const run = liveRun("real", workspace("ws_marks_refused", false));
    const before = snapshot(run);
    expect(recordRunChange(run.runId, { action: "x" }, "X")).toBe(false);
    expect([run.changes, run.changeLabels, journalChanges(run), runChangeRefusal(run.runId)]).toEqual([undefined, undefined, [], null]);
    expect(snapshot(run)).not.toBe(before); // the journal holds the line and its retract
  });

  it("pendingRunChanges returns live runs' changes and every journal's change lines, by workspace", () => {
    for (const id of [...agentGlobals().runs.keys()]) if (!made.includes(id)) agentGlobals().runs.delete(id);
    const a = liveRun("real", workspace("ws_pending_a")), b = liveRun("none", workspace("ws_pending_b"));
    const media = (name: string) => ({ action: "delete_item", media: { root: "store", path: `uploads/${name}.png` } });
    const ma = media("pa"), mb = media("pb"), mc = media("pc"), md = media("pd");
    recordRunChange(a.runId, ma); recordRunChange(b.runId, mb);
    // Journals only (no live run): one of workspace b that a crashed server left, and one set aside, of workspace a.
    const journalOnly = (workspaceId: string, change: Record<string, unknown>) => {
      const j = openRunJournal(journalDir(), {
        runId: newRunId(), boot: randomBytes(16).toString("hex"), pid: 2 ** 22 + 3, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 60_000,
        workspaceId, userId: fixtureScope().userId, scope: "library", conversationId: `c_${"a".repeat(32)}`, userMessageId: `m_${"b".repeat(32)}`,
      });
      j.change(change); j.keep();
      return j.path;
    };
    const cPath = journalOnly("ws_pending_b", mc), dPath = journalOnly("ws_pending_a", md);
    setJournalAside(dPath);
    const count = (list: Array<Record<string, unknown>>, c: Record<string, unknown>) => list.filter((x) => JSON.stringify(x) === JSON.stringify(c)).length;
    const all = pendingRunChanges(), onlyA = pendingRunChanges("ws_pending_a"), onlyB = pendingRunChanges("ws_pending_b");
    // a's change is live and on disk (callers collect references, so the repeat is harmless); the rest once each.
    expect([ma, mb, mc, md].map((c) => count(all, c))).toEqual([2, 1, 1, 1]);
    expect([ma, mb, mc, md].map((c) => count(onlyA, c))).toEqual([2, 0, 0, 1]);
    expect([ma, mb, mc, md].map((c) => count(onlyB, c))).toEqual([0, 1, 1, 0]);
    // A journal folder that is not private makes it throw, so the sweep skips instead of deleting.
    chmodSync(journalDir(), 0o755);
    try { expect(() => pendingRunChanges()).toThrow(/unsafe/); } finally { chmodSync(journalDir(), 0o700); }
    rmSync(cPath); rmSync(`${dPath}.failed`);
  });

  it.skipIf(!canBreakJournal)("a change marked on its own and taken back after its journal failed loses its mark, so recovery never counts it, and its media stays protected", async () => {
    const run = liveRun(), store = getStore(run.storeScope), a = { action: "delete_item", media: { root: "store", path: "uploads/retracted.png" } };
    expect(recordRunChange(run.runId, a)).toBe(true);
    const first = run.journal!.path;
    breakJournal(first);
    await new Promise((r) => setImmediate(r)); // the flush fails: the journal is failed
    expect(retractRunChange(run.runId, a)).toBe(true);
    // The mark comes off the store first, so the file stays where recovery reads it (with the run's other changes),
    // and recovery cannot count `a` whatever became of its retract line.
    expect([run.changes, run.journal!.path, [...agentChangeMarks(store, run.runId)], listRunJournals(journalDir()).includes(first)]).toEqual([[], first, [], true]);
    expect(pendingRunChanges().map((c) => JSON.stringify(c))).toContain(JSON.stringify(a));
  });

  it.skipIf(!canBreakJournal)("the same when the store cannot take the mark off: the journal is set aside, never cut, so no mark outlives its line", async () => {
    const run = liveRun(), store = getStore(run.storeScope), a = { action: "delete_item", media: { root: "store", path: "uploads/retracted2.png" } };
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(recordRunChange(run.runId, a)).toBe(true);
    const first = run.journal!.path;
    breakJournal(first);
    await new Promise((r) => setImmediate(r));
    vi.spyOn(store, "transaction").mockImplementation(() => { throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 }); });
    expect(retractRunChange(run.runId, a)).toBe(true);
    vi.restoreAllMocks();
    expect([run.changes, run.journal!.path, existsSync(first), listRunJournals(journalDir()).includes(first)]).toEqual([[], `${first}.failed`, false, false]);
    expect([...agentChangeMarks(store, run.runId)]).toEqual([1]);
    expect(pendingRunChanges().map((c) => JSON.stringify(c))).toContain(JSON.stringify(a));
  });

  it.skipIf(!canBreakJournal)("a change whose write rolled back, taken back after its journal failed, leaves the run's committed changes to recovery", () => {
    const run = liveRun(), store = getStore(run.storeScope), a = { action: "a" }, b = { action: "b" };
    store.transaction(() => expect(recordRunChange(run.runId, a, "A")).toBe(true));
    // b's write fails to commit, and the journal breaks before its retract can be written (as a full disk would).
    expect(() => store.transaction(() => {
      expect(recordRunChange(run.runId, b, "B")).toBe(true);
      breakJournal(run.journal!.path);
      throw new Error("commit failed");
    })).toThrow("commit failed");
    expect(retractRunChange(run.runId, b)).toBe(true);
    // b has no commit mark, so the file stays where recovery reads it, and recovery keeps a alone.
    const path = run.journal!.path, marked = agentChangeMarks(store, run.runId);
    expect([run.journal!.failed, path.endsWith(".jsonl"), listRunJournals(journalDir()).includes(path)]).toEqual([true, true, true]);
    expect(readRunJournal(path)!.changes.filter((c) => marked.has(c.n)).map((c) => c.change)).toEqual([a]);
  });

  it("the live receipt is built from the run itself, so another copy of this module sees what this one recorded", async () => {
    const run = liveRun(), a = { action: "a" }, b = { action: "b" };
    expect([recordRunChange(run.runId, a, "A"), recordRunChange(run.runId, b)]).toEqual([true, true]);
    vi.resetModules(); // as a route bundle or a dev reload loads its own copy
    const other = await import("@/agent-server/state");
    expect(other.takeRunChanges).not.toBe(takeRunChanges);
    expect(other.takeRunChanges(run, (n) => n === 1)).toEqual({ changes: [a], labels: ["A"] });
  });
});

describe("a live run whose journal was set aside takes no write (Astra blocker 3 on 8f4ef28)", () => {
  // This is the #5 dependency, and how #10 is gated on it: main's routes record a change only after their write has
  // committed, so on #10 alone the board below is made with no journal line, no mark and no receipt (201). #5's
  // commitAgentChange checks the run before the write and refuses. This test is not skipped: it fails on #10 until #10
  // carries #5, so #10 cannot pass its check, and cannot land, before #5 has landed and #10 has merged it.
  it("a board POST with the run's header is refused before anything is written: 503 journal-unavailable, no board, no mark", async () => {
    const run = liveRun(), store = getStore(run.storeScope), path = run.journal!.path;
    const titles = () => store.listBoards().map((b) => b.title);
    const before = titles();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setJournalAside(path);
    expect(runChangeRefusal(run.runId)).toBe("journal-unavailable");
    try {
      const res = await boards.POST(post("/api/boards", { title: "Board after set aside" }, { "x-stash-agent-run": run.runId }));
      expect([res.status, await res.json()]).toEqual([503, expect.objectContaining({ reason: "journal-unavailable", changed: false })]);
      expect([titles(), [...agentChangeMarks(store, run.runId)], run.changes ?? []]).toEqual([before, [], []]);
    } finally { rmSync(`${path}.failed`, { force: true }); vi.restoreAllMocks(); }
  });
});

describe("uploads that recorded changes still name", () => {
  it("after ensureRunsRecovered, an upload a live run's change or a crashed run's journal names is not deleted", () => {
    setPendingAgentChanges(null);
    const store = getStore(fixtureScope());
    const upload = () => saveUpload(PNG_1X1, store).path;
    const [live, crashed, loose] = [upload(), upload(), upload()];
    ensureRunsRecovered();

    const run = liveRun();
    expect(recordRunChange(run.runId, { action: "delete_item", item: { media: { root: "store", path: live } } }, "Deleted")).toBe(true);
    const gone = openRunJournal(journalDir(), {
      runId: newRunId(), boot: randomBytes(16).toString("hex"), pid: 2 ** 22 + 7, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 60_000,
      workspaceId: store.scope.workspaceId, userId: store.scope.userId, scope: "library", conversationId: `c_${"d".repeat(32)}`, userMessageId: `m_${"e".repeat(32)}`,
    });
    gone.change({ action: "delete_item", item: { media: { root: "store", path: crashed } } });
    gone.keep();

    expect(deleteUploads([live, crashed, loose], store)).toBe(1);
    expect([uploadExists(live, store), uploadExists(crashed, store), uploadExists(loose, store)]).toEqual([true, true, false]);

    // Once the run's receipt is stored (taking its marks) and its journal gone (or retracted and discarded), the upload
    // is free again.
    takeRunChanges(run); clearAgentChangeMarks(store, run.runId); run.journal!.discard();
    expect(deleteUploads([live], store)).toBe(1);
    rmSync(gone.path);
    expect(deleteUploads([crashed], store)).toBe(1);
  });
});

describe("runs the runner starts", () => {
  it("a run whose journal cannot be opened is marked unavailable, and its changes are refused", async () => {
    mkdirSync(journalDir(), { recursive: true, mode: 0o700 });
    chmodSync(journalDir(), 0o755); // not private: the journal will not open there
    try {
      process.env.STASH_CLAUDE_BIN = cli;
      const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: scripted("hold on", { hold: true }), context: CTX }));
      expect(res.status).toBe(200);
      const stream = ndjson(res);
      streams.push(() => stream.rest());
      const start = (await stream.until((e) => e.type === "start")) as Extract<ChatEvent, { type: "start" }>;
      const run = agentGlobals().runs.get(start.runId)!;
      expect(run.journal).toBeNull();
      expect([runChangeRefusal(start.runId), recordRunChange(start.runId, { action: "create_board", boardId: "b_1" })]).toEqual(["journal-unavailable", false]);
      expect(run.changes).toBeUndefined();
      run.shutdown?.();
      await stream.rest();
    } finally { chmodSync(journalDir(), 0o700); }
    expect(existsSync(journalDir())).toBe(true);
  });
});
