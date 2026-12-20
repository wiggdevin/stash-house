// @vitest-environment node
// Recovery acts on a journal only once the process that wrote it is certainly gone, and then only on what it reads
// after that. Until then the writer can still add a change or take one back. Its other steps happen outside any store
// transaction that someone else holds, and nothing is done for a journal (its orphan stop included) before all of it
// is checked. The writer here is a second, real Node process on the same database folder.
import { spawn, type ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AgentContext } from "@stash/schema";
import type { JournalHeaderInput, JournalState } from "@/agent-server/recovery/journal";
import { fixtureScope } from "../fixture-store";
import { alive, tempStore } from "../agent/server/helpers";
import { nextLine } from "./run-restart-helpers";

const dir = tempStore("run-recovery-writer");
const { agentStore, settleJobs } = await import("@/agent-server/state");
const recovery = await import("@/agent-server/recovery");
const { openRunJournal, readRunJournal } = await import("@/agent-server/recovery/journal");
const { agentChangeMarks, getStore, markAgentChange, ReceiptStore, unmarkAgentChange } = await import("@stash/data");

const CTX: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
const processes: ChildProcess[] = [];
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { for (const p of processes) p.kill("SIGKILL"); await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

function conversation(title: string) {
  const scope = fixtureScope(), agent = agentStore(scope), c = agent.createConversation("library", title);
  const user = agent.appendMessage({ conversationId: c.id, role: "user", text: "do it", context: CTX });
  return { scope, agent, id: c.id, user };
}
const headerFor = (c: ReturnType<typeof conversation>, runId: string): Omit<JournalHeaderInput, "pid" | "start"> => ({
  runId, boot: randomBytes(16).toString("hex"), startedAt: new Date().toISOString(),
  // Long past: the deadline says nothing about whether the writer is still there.
  deadlineAt: Date.now() - 600_000,
  workspaceId: c.scope.workspaceId, userId: c.scope.userId, scope: "library", conversationId: c.id, userMessageId: c.user.id,
  store: recovery.storeName(),
});
const receiptOf = (c: ReturnType<typeof conversation>, runId: string) => new ReceiptStore(getStore(c.scope)).get(recovery.receiptIdFor(runId));
const quiet = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
/** A kept canvas removal: it counts on a receipt without a mark, for the receipt's reader to settle against the canvas. */
const kept = (id: string) => ({ v: 2, kind: "canvas", action: "remove_nodes", canvasId: "cv_1", nodeIds: [id], clocks: { "4242": 3 } });
/** Blocks this thread for a moment, so a test can wait inside a synchronous read for the other process to act. */
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function until(done: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; !done(); pause(5)) if (Date.now() > end) throw new Error("the writer did not act in time");
}

const JOURNAL = pathToFileURL(fileURLToPath(new URL("../../src/agent-server/recovery/journal.ts", import.meta.url))).href;
/**
 * A second server process, as far as the journal goes: it opens the run's journal with its own pid and the start
 * identity this process read for it, then follows commands appended to a file, one per line, in order.
 */
const WRITER = `const j = await import(${JSON.stringify(JOURNAL)});
const { existsSync, readFileSync, renameSync, writeFileSync } = await import("node:fs");
const [dir, ctl, input] = process.argv.slice(1);
let journal = null, done = 0;
setInterval(() => {
  if (!journal) {
    if (!existsSync(ctl + "/start")) return;
    journal = j.openRunJournal(dir, { ...JSON.parse(input), pid: process.pid, start: readFileSync(ctl + "/start", "utf8") });
    // Whole or not at all: the test may look for it at any moment.
    writeFileSync(ctl + "/ready.tmp", journal.path);
    renameSync(ctl + "/ready.tmp", ctl + "/ready");
    return;
  }
  // Only whole commands: one the test is still appending has no newline yet.
  const cmds = existsSync(ctl + "/cmd") ? readFileSync(ctl + "/cmd", "utf8").split("\\n").slice(0, -1) : [];
  for (; done < cmds.length; done++) {
    const [op, arg] = cmds[done].split(" ");
    if (op === "kept") journal.change({ v: 2, kind: "canvas", action: "remove_nodes", canvasId: "cv_1", nodeIds: [arg], clocks: { "4242": 3 } }, "Removed 1 node", true);
    if (op === "retract") journal.retract(Number(arg), true, false);
    if (op === "exit") process.exit(0);
  }
}, 5);`;

/**
 * Starts a writer. `recorded` is the start identity it puts in its journal: by default the one this process reads for
 * it now, as a writer on this machine records its own.
 */
async function writer(c: ReturnType<typeof conversation>, recorded: (live: string) => string = (live) => live) {
  const runId = `r_${randomBytes(16).toString("hex")}`, ctl = mkdtempSync(join(dir, "writer-"));
  const child = spawn(process.execPath, ["--input-type=module", "-e", WRITER, recovery.journalRoot(), ctl, JSON.stringify(headerFor(c, runId))], { stdio: "ignore" });
  processes.push(child);
  const exited = new Promise((r) => child.once("exit", r));
  await vi.waitFor(() => expect(recovery.processStartTime(child.pid!)).not.toBeNull());
  const start = recorded(recovery.processStartTime(child.pid!)!);
  // Each control file appears whole or not at all, so neither side reads one half written.
  writeFileSync(join(ctl, "start.tmp"), start);
  renameSync(join(ctl, "start.tmp"), join(ctl, "start"));
  await vi.waitFor(() => expect(existsSync(join(ctl, "ready"))).toBe(true), { timeout: 10_000 });
  const path = readFileSync(join(ctl, "ready"), "utf8");
  expect(readRunJournal(path)?.header).toMatchObject({ pid: child.pid, start });
  const send = (cmd: string) => appendFileSync(join(ctl, "cmd"), `${cmd}\n`);
  return { runId, child, path, send, exit: async () => { send("exit"); await exited; } };
}
const holds = (path: string, text: string) => existsSync(path) && readFileSync(path, "utf8").includes(text);
/**
 * The commit mark a live run writes for a kept change when it prepares it (journal version 4), and takes off first
 * when it cancels it. The writers here use the journal alone, so the test writes the mark for them.
 */
const markKept = (c: ReturnType<typeof conversation>, runId: string, n: number) => markAgentChange(getStore(c.scope), runId, n);

describe("ownership first, then the read (Astra blocker 1 on 8f4ef28)", () => {
  it("a kept removal the live writer takes back after recovery first looked is never stored", async () => {
    const c = conversation("Taken back while recovering"), w = await writer(c);
    quiet();
    w.send("kept n_back");
    await vi.waitFor(() => expect(readRunJournal(w.path)?.changes).toHaveLength(1), { timeout: 10_000 });
    markKept(c, w.runId, 1);
    // Recovery looks at the file while the writer runs; right after that look the writer takes the removal back.
    let looked: JournalState | null = null;
    const read = (path: string) => {
      const state = readRunJournal(path);
      if (path === w.path && !looked) {
        looked = state;
        unmarkAgentChange(getStore(c.scope), w.runId, 1);
        w.send("retract 1"); until(() => holds(path, '"t":"retract"'));
      }
      return state;
    };
    const first = recovery.recoverInterruptedRuns(Date.now(), read);
    expect(looked).toMatchObject({ changes: [{ n: 1, keep: true }], retracted: [] });
    // Before: past its deadline the writer counted as gone, so the removal it took back was stored from that first
    // look, and the journal holding the take-back was deleted.
    expect([first.recovered, first.waiting, receiptOf(c, w.runId), existsSync(w.path), alive(w.child.pid!)]).toEqual([[], expect.arrayContaining([w.runId]), null, true, true]);
    await w.exit();
    const second = recovery.recoverInterruptedRuns();
    expect([second.recovered, receiptOf(c, w.runId), existsSync(w.path)]).toEqual([[w.runId], null, false]);
    expect(c.agent.listMessages(c.id).at(-1)?.events).toEqual([{ type: "error", code: "agent_error", message: recovery.RESTART_MESSAGE }]);
  });

  it("a kept removal the live writer adds after recovery first looked is stored once the writer is gone", async () => {
    const c = conversation("Added while recovering"), w = await writer(c);
    quiet();
    let looked: JournalState | null = null;
    const read = (path: string) => {
      const state = readRunJournal(path);
      if (path === w.path && !looked) { looked = state; w.send("kept n_late"); until(() => holds(path, '"n_late"')); markKept(c, w.runId, 1); }
      return state;
    };
    const first = recovery.recoverInterruptedRuns(Date.now(), read);
    expect(looked).toMatchObject({ changes: [] });
    // Before: recovered from that first look with nothing in it: no receipt, the journal deleted, the removal lost.
    expect([first.recovered, first.waiting, receiptOf(c, w.runId), existsSync(w.path)]).toEqual([[], expect.arrayContaining([w.runId]), null, true]);
    await w.exit();
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([w.runId]);
    expect(receiptOf(c, w.runId)).toMatchObject({ summary: "Removed 1 node", changes: [kept("n_late")] });
  });

  it("acts only on what it reads once the writer is gone, never on an earlier look", () => {
    const c = conversation("Read after"), store = getStore(c.scope), runId = `r_${randomBytes(16).toString("hex")}`;
    quiet();
    // A writer that is gone (a pid no process has), whose last line reached the file just after recovery first looked.
    const journal = openRunJournal(recovery.journalRoot(), { ...headerFor(c, runId), pid: 2 ** 22 + 31 });
    expect(journal.change({ action: "create_board", boardId: "b_first" }, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    let reads = 0;
    const read = (path: string) => {
      const state = readRunJournal(path);
      if (path === journal.path && ++reads === 1) {
        appendFileSync(path, `${nextLine(path, { t: "change", n: 2, change: kept("n_last"), label: "Removed 1 node", keep: true })}\n`);
        markAgentChange(store, runId, 2);
      }
      return state;
    };
    expect(recovery.recoverInterruptedRuns(Date.now(), read).recovered).toEqual([runId]);
    expect(reads).toBe(2);
    expect(receiptOf(c, runId)?.changes).toEqual([{ action: "create_board", boardId: "b_first" }, kept("n_last")]);
  });
});

describe("a writer is taken for gone only on positive evidence (Astra blocker 1 on 2906c9b)", () => {
  const U1 = "0f1e2d3c-4b5a-4968-8776-655443322110", U2 = "1f1e2d3c-4b5a-4968-8776-655443322110";
  const L1 = "Sun Nov 1 08:30:00 2026", L2 = "Sun Nov 1 09:30:00 2026", T1 = "boottime:1798000000.123456", T2 = "boottime:1798000001.123456";

  it("compares two start identities only when they were read the same way, and says when they cannot be compared", () => {
    const cases: Array<[string | null, string | null, "same" | "other" | "unknown"]> = [
      [`proc:${U1}:100`, `proc:${U1}:100`, "same"], [`proc:${U1}:100`, `proc:${U1.toUpperCase()}:100`, "same"],
      [`proc:${U1}:100`, `proc:${U1}:101`, "other"], [`proc:${U1}:100`, `proc:${U2}:100`, "other"],
      [`ps-utc:session:${U1}:${L1}`, `ps-utc:session:${U1}:${L1}`, "same"], [`ps-utc:session:${U1}:${L1}`, `ps-utc:session:${U1}:${L2}`, "other"],
      [`ps-utc:session:${U1}:${L1}`, `ps-utc:session:${U2}:${L1}`, "other"], [`ps-utc:${T1}:${L1}`, `ps-utc:${T1}:${L2}`, "other"],
      // The macOS case: the writer read its boot session UUID and recovery fell back to the boot time, or the other way
      // round. Before: any two that differed counted as a pid that a later process took.
      [`ps-utc:session:${U1}:${L1}`, `ps-utc:${T1}:${L1}`, "unknown"], [`ps-utc:${T1}:${L1}`, `ps-utc:session:${U1}:${L1}`, "unknown"],
      [`ps-utc:session:${U1}:${L1}`, `ps-utc:${T1}:${L2}`, "unknown"],
      // A boot time read as a fallback can move with the clock: two of them never prove another boot.
      [`ps-utc:${T1}:${L1}`, `ps-utc:${T2}:${L1}`, "unknown"],
      [`proc:${U1}:100`, `ps-utc:session:${U1}:${L1}`, "unknown"], [null, `proc:${U1}:100`, "unknown"], [`proc:${U1}:100`, null, "unknown"],
      ["proc:1", `proc:${U1}:1`, "unknown"], [`ps-utc:session:${U1}:yesterday`, `ps-utc:session:${U1}:${L1}`, "unknown"],
    ];
    expect(cases.map(([a, b]) => recovery.compareStarts(a, b))).toEqual(cases.map((x) => x[2]));
  });

  it("knows whether this process holds a file open, through any of its descriptors", () => {
    const path = join(dir, `held-${randomBytes(4).toString("hex")}`);
    writeFileSync(path, "x");
    expect(recovery.heldOpenHere(path)).toBe(false);
    const fd = openSync(path, "r");
    try { expect(recovery.heldOpenHere(path)).toBe(true); } finally { closeSync(fd); }
    expect([recovery.heldOpenHere(path), recovery.heldOpenHere(`${path}.missing`)]).toEqual([false, null]);
    rmSync(path);
  });

  // A live writer whose recorded start cannot be compared with the one recovery reads now: it recorded its boot session
  // UUID and recovery's read fell back to the boot time; or the other way round.
  const OS_BOOT = Symbol.for("stash.os-boot");
  for (const [how, recorded, fallBack] of [
    ["the writer read its boot session and recovery falls back to the boot time", `ps-utc:session:${U1}:${L1}`, true],
    ["the writer fell back to the boot time and recovery reads its own form", `ps-utc:${T1}:${L1}`, false],
  ] as const) {
    it(`a live writer whose start cannot be compared waits (${how}); once it is gone, its journal is recovered`, async () => {
      const c = conversation(`Incomparable ${String(fallBack)}`), w = await writer(c, () => recorded);
      quiet();
      w.send("kept n_alive");
      await vi.waitFor(() => expect(readRunJournal(w.path)?.changes).toHaveLength(1), { timeout: 10_000 });
      markKept(c, w.runId, 1);
      const g = globalThis as typeof globalThis & { [OS_BOOT]?: string | null };
      if (fallBack) g[OS_BOOT] = T2;
      let first: ReturnType<typeof recovery.recoverInterruptedRuns>;
      try { first = recovery.recoverInterruptedRuns(); } finally { Reflect.deleteProperty(globalThis, OS_BOOT); }
      // Before: the two identities differed, so the live writer counted as a reused pid: its journal was stored as the
      // run's receipt and deleted while the writer could still change it.
      expect([first.recovered, first.waiting, receiptOf(c, w.runId), existsSync(w.path), alive(w.child.pid!)]).toEqual([[], expect.arrayContaining([w.runId]), null, true, true]);
      await w.exit();
      expect(recovery.recoverInterruptedRuns().recovered).toEqual([w.runId]);
      expect(receiptOf(c, w.runId)).toMatchObject({ changes: [kept("n_alive")] });
    });
  }

  it("a writer in another realm of this very process (a worker thread, its own globals and boot id) waits while it holds its journal open", async () => {
    const c = conversation("Same pid"), runId = `r_${randomBytes(16).toString("hex")}`;
    quiet();
    const header = { ...headerFor(c, runId), pid: process.pid, start: recovery.processStartTime(process.pid) };
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData.journal).then((j) => {
        const journal = j.openRunJournal(workerData.dir, workerData.header);
        parentPort.on("message", (m) => {
          if (m === "kept") journal.change({ v: 2, kind: "canvas", action: "remove_nodes", canvasId: "cv_1", nodeIds: ["n_worker"], clocks: { "4242": 3 } }, "Removed 1 node", true);
          if (m === "keep") journal.keep();
          parentPort.postMessage(m);
        });
        parentPort.postMessage(journal.path);
      });`, { eval: true, workerData: { journal: JOURNAL, dir: recovery.journalRoot(), header } });
    try {
      const replies: unknown[] = [];
      worker.on("message", (m) => replies.push(m));
      const ask = async (m: string) => { const n = replies.length; worker.postMessage(m); await vi.waitFor(() => expect(replies.length).toBeGreaterThan(n), { timeout: 10_000 }); };
      await vi.waitFor(() => expect(replies).toHaveLength(1), { timeout: 10_000 });
      const path = replies[0] as string;
      await ask("kept");
      markKept(c, runId, 1);
      expect(readRunJournal(path)).toMatchObject({ header: { pid: process.pid, start: header.start }, changes: [{ n: 1, keep: true }] });
      // Before: a journal with this process's pid and another boot id counted as a crashed earlier server's, so the
      // live worker's journal was stored and deleted.
      const first = recovery.recoverInterruptedRuns();
      expect([first.recovered, first.waiting, receiptOf(c, runId), existsSync(path)]).toEqual([[], expect.arrayContaining([runId]), null, true]);
      // Its run ends with something not stored: the journal is closed and kept for recovery, which now takes it.
      await ask("keep");
      expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
      expect([receiptOf(c, runId)?.changes, existsSync(path)]).toEqual([[kept("n_worker")], false]);
    } finally { await worker.terminate(); }
  });
});

describe("never inside someone else's store transaction (Astra warning on 8f4ef28)", () => {
  it("a pass run inside an outer transaction that rolls back leaves the journal, marks and receipt as they were; a later pass recovers it", () => {
    const c = conversation("Outer transaction"), store = getStore(c.scope), runId = `r_${randomBytes(16).toString("hex")}`;
    quiet();
    const journal = openRunJournal(recovery.journalRoot(), { ...headerFor(c, runId), pid: 2 ** 22 + 33 });
    expect(journal.change({ action: "create_board", boardId: "b_outer" }, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    let inside: ReturnType<typeof recovery.recoverInterruptedRuns> | null = null;
    expect(() => store.transaction(() => { inside = recovery.recoverInterruptedRuns(); throw new Error("the caller rolls back"); })).toThrow("the caller rolls back");
    // Before: the receipt went into the caller's transaction and the journal was deleted at once; the rollback then
    // took the receipt away and put the mark back, with no journal left to recover it from.
    expect(inside).toMatchObject({ recovered: [], waiting: expect.arrayContaining([runId]) });
    expect([existsSync(journal.path), receiptOf(c, runId), [...agentChangeMarks(store, runId)]]).toEqual([true, null, [1]]);
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
    expect([existsSync(journal.path), receiptOf(c, runId)?.changes.length, [...agentChangeMarks(store, runId)]]).toEqual([false, 1, []]);
  });

  it("a store left in a transaction its rollback could not end is rolled back by the pass, not taken for someone else's (Astra warning on 2906c9b)", () => {
    const c = conversation("Stuck transaction"), store = getStore(c.scope), runId = `r_${randomBytes(16).toString("hex")}`;
    quiet();
    const journal = openRunJournal(recovery.journalRoot(), { ...headerFor(c, runId), pid: 2 ** 22 + 37 });
    expect(journal.change({ action: "create_board", boardId: "b_stuck" }, "Created board")).toBe(1);
    markAgentChange(store, runId, 1);
    journal.keep();
    // A transaction whose write failed and whose rollback failed twice: the store leaves it open, and its next
    // statement rolls it back. Nobody holds it.
    const exec = DatabaseSync.prototype.exec;
    let denied = 0;
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "ROLLBACK" && denied < 2) { denied++; throw new Error("rollback denied"); }
      return exec.call(this, sql);
    });
    expect(() => store.transaction(() => { throw new Error("write failed"); })).toThrow(/rolling back failed/);
    spy.mockRestore();
    expect([denied, store.inTransaction]).toEqual([2, true]);
    // Before: every pass found the store in a transaction, took it for a caller's and waited, however often it ran.
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [runId], waiting: [] });
    expect([store.inTransaction, existsSync(journal.path), receiptOf(c, runId)?.changes.length, [...agentChangeMarks(store, runId)]]).toEqual([false, false, 1, []]);
  });
});

describe("the whole journal is checked before its orphan is stopped (Astra warning on 8f4ef28)", () => {
  for (const how of ["uncertain", "missing a committed change"] as const) {
    it(`a journal ${how} leaves the run's agent CLI running`, async () => {
      const c = conversation(`Orphan ${how}`), store = getStore(c.scope), runId = `r_${randomBytes(16).toString("hex")}`;
      quiet();
      const cli = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
      processes.push(cli);
      await vi.waitFor(() => expect(recovery.processStartTime(cli.pid!)).not.toBeNull());
      const journal = openRunJournal(recovery.journalRoot(), { ...headerFor(c, runId), pid: 2 ** 22 + 35 });
      journal.child(cli.pid!, recovery.processStartTime(cli.pid!));
      expect(journal.change({ action: "create_board", boardId: `b_${how.length}` }, "Created board")).toBe(1);
      markAgentChange(store, runId, 1);
      if (how === "uncertain") { journal.keep(); appendFileSync(journal.path, '{"t":"change","n":2,"change":{"action":"remo'); }
      else { markAgentChange(store, runId, 7); journal.keep(); }
      const report = recovery.recoverInterruptedRuns();
      // Before: the CLI was killed first, and only then did the check find that nothing could be done for the run.
      expect([report.recovered, report.failed, report.stopped, alive(cli.pid!), receiptOf(c, runId)]).toEqual([[], [runId], 0, true, null]);
      cli.kill("SIGKILL");
      rmSync(journal.path, { force: true }); rmSync(`${journal.path}.attempts`, { force: true });
    });
  }
});
