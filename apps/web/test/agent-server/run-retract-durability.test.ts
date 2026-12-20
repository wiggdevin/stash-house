// @vitest-environment node
// A cancel or retract whose take-back reaches the run journal but cannot be made durable: the live receipt and the one
// a restarted server recovers must agree, and when a power loss could still part them the caller is told the take-back
// is not certain. Disk faults are stand-ins for node:fs calls on the journal that fail only while a test arms them:
// no disk is filled, nothing outside the test's own folder is touched.
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AgentContext } from "@stash/schema";
import type { LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { tempStore } from "../agent/server/helpers";
import { detachJournal, lineStart } from "./run-restart-helpers";

const faults = vi.hoisted(() => ({
  /** Journal flushes (fdatasync) still to fail. */
  sync: 0,
  /** The next journal write: "none" fails with nothing written, "torn" writes half of it and then fails. */
  write: null as null | "none" | "torn",
  /** Journal truncation (cutting a line back off) fails. */
  cut: false,
  /** Moving the journal aside fails. */
  rename: false,
  /** Deleting the journal fails. */
  unlink: false,
  /** Flushing the journal folder fails. */
  folderSync: false,
  /** What was asked of the journal and its folder, in order: rename, unlink, folder-sync. */
  calls: [] as string[],
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const opened = new Map<number, string>();
  const isJournal = (p: unknown) => typeof p === "string" && p.endsWith(".jsonl");
  const isFolder = (p: unknown) => typeof p === "string" && p.endsWith("agent-run-journal");
  const fault = (code: string) => Object.assign(new Error(`${code}: simulated`), { code });
  return {
    ...fs,
    openSync: (...a: Parameters<typeof fs.openSync>) => { const fd = fs.openSync(...a); opened.set(fd, String(a[0])); return fd; },
    closeSync: (fd: number) => { opened.delete(fd); fs.closeSync(fd); },
    writeSync: (fd: number, buf: Buffer, off: number, len: number) => {
      if (faults.write && isJournal(opened.get(fd))) {
        const how = faults.write;
        if (how === "torn") { faults.write = "none"; return fs.writeSync(fd, buf, off, Math.max(1, Math.floor(len / 2))); }
        faults.write = null;
        throw fault("ENOSPC");
      }
      return fs.writeSync(fd, buf, off, len);
    },
    fdatasyncSync: (fd: number) => {
      if (faults.sync > 0 && isJournal(opened.get(fd))) { faults.sync--; throw fault("EIO"); }
      return fs.fdatasyncSync(fd);
    },
    ftruncateSync: (fd: number, len?: number) => {
      if (faults.cut && isJournal(opened.get(fd))) throw fault("EIO");
      return fs.ftruncateSync(fd, len);
    },
    renameSync: (from: string, to: string) => {
      if (isJournal(from)) { faults.calls.push("rename"); if (faults.rename) throw fault("EIO"); }
      return fs.renameSync(from, to);
    },
    unlinkSync: (p: string) => {
      if (isJournal(p)) { faults.calls.push("unlink"); if (faults.unlink) throw fault("EIO"); }
      return fs.unlinkSync(p);
    },
    fsyncSync: (fd: number) => {
      if (isFolder(opened.get(fd))) { faults.calls.push("folder-sync"); if (faults.folderSync) throw fault("EIO"); }
      return fs.fsyncSync(fd);
    },
  };
});

const dir = tempStore("run-retract-durability");
const {
  agentGlobals, agentStore, cancelRunChange, cancelRunChangeOutcome, closeRun, confirmRunChange, preparedRunChange, prepareRunChange, recordRunChange,
  retractRunChange, runChangeRefusal, settleJobs, takeRunChanges,
} = await import("@/agent-server/state");
const recovery = await import("@/agent-server/recovery");
const { journalLine, journalSeal, openRunJournal, readRunJournal } = await import("@/agent-server/recovery/journal");
const { agentChangeMarks, getStore, ReceiptStore } = await import("@stash/data");

const CTX: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
const made: LiveRun[] = [];
const disarm = () => Object.assign(faults, { sync: 0, write: null, cut: false, rename: false, unlink: false, folderSync: false, calls: [] });
afterEach(() => {
  disarm();
  vi.restoreAllMocks();
  for (const run of made.splice(0)) { run.journal?.discard(); closeRun(run); agentGlobals().runs.delete(run.runId); }
  // Each test starts with an empty journal folder: what one leaves (set aside, or failing recovery) is not the next's.
  const root = recovery.journalRoot();
  if (existsSync(root)) for (const name of readdirSync(root)) rmSync(join(root, name), { force: true });
  faults.calls = [];
});
afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

/** A live library run as the routes see it, with a real journal, in a real conversation. */
function liveRun(): LiveRun {
  const runId = `r_${randomBytes(16).toString("hex")}`, storeScope = fixtureScope(), agent = agentStore(storeScope);
  const c = agent.createConversation("library", "Take-back");
  const user = agent.appendMessage({ conversationId: c.id, role: "user", text: "tidy up", context: CTX });
  const run: LiveRun = {
    runId, scope: "library", agentName: "chat", conversationId: c.id, storeScope,
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push: () => undefined,
  };
  run.journal = openRunJournal(recovery.journalRoot(), {
    runId, boot: randomBytes(16).toString("hex"), pid: process.pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 600_000,
    workspaceId: storeScope.workspaceId, userId: storeScope.userId, scope: "library", conversationId: c.id, userMessageId: user.id,
    store: recovery.storeName(),
  }, (what) => console.warn(`[agent] ${what}`));
  agentGlobals().runs.set(runId, run);
  made.push(run);
  return run;
}
const quiet = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
const board = (id: string) => ({ action: "create_board", boardId: id });
/** A kept canvas removal (keepUnconfirmed): it counts on a receipt without a mark, settled by its reader. */
const removal = (id: string) => ({ v: 2, kind: "canvas", action: "remove_nodes", canvasId: "cv_1", nodeIds: [id], clocks: { "4747": 2 } });
/** What the live run would store as its receipt now. */
const liveReceipt = (run: LiveRun) => {
  const marked = agentChangeMarks(getStore(run.storeScope), run.runId);
  return takeRunChanges(run, (n) => marked.has(n)).changes;
};
/** The server stops before the live receipt is stored, and starts again: what the recovered receipt holds. */
function restart(run: LiveRun) {
  agentGlobals().runs.delete(run.runId);
  // The process is gone, and with it the journal's open descriptor.
  detachJournal(run.journal!.path);
  const report = recovery.recoverInterruptedRuns();
  const receipt = new ReceiptStore(getStore(run.storeScope)).get(recovery.receiptIdFor(run.runId));
  return { report, changes: receipt?.changes ?? null };
}
/** A committed change, a kept removal, then another committed change: the removal is not the journal's last line. */
function threeChanges(run: LiveRun) {
  const first = board(`b_${randomBytes(4).toString("hex")}`), kept = removal(`n_${randomBytes(4).toString("hex")}`), last = board(`b_${randomBytes(4).toString("hex")}`);
  expect(recordRunChange(run.runId, first, "Created first")).toBe(true);
  expect(prepareRunChange(run.runId, kept, "Removed a node", { keepUnconfirmed: true })).toBe(2);
  expect(recordRunChange(run.runId, last, "Created last")).toBe(true);
  return { first, kept, last };
}

describe("a take-back written but not flushed", () => {
  it("retract written, flush fails, move and delete fail: the change leaves the live run, as a restart reads it, and the caller hears 'uncertain'", () => {
    const run = liveRun(), warn = quiet(), { first, kept, last } = threeChanges(run), path = run.journal!.path;
    Object.assign(faults, { sync: 1, rename: true, unlink: true });
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("uncertain");
    const calls = faults.calls;
    disarm();
    // The file was neither moved nor deleted (deleting it would lose the run's committed changes): it is where recovery
    // reads it, and it holds the whole retract line the OS took before the flush failed.
    expect([run.journal!.path, existsSync(path), calls]).toEqual([path, true, ["rename"]]);
    const text = readFileSync(path, "utf8"), before = text.slice(0, text.lastIndexOf("\n", text.length - 2) + 1);
    expect(text).toBe(`${before}${journalLine({ t: "retract", n: 2 }, journalSeal(before))}\n`);
    expect(warn.mock.calls.map((c) => c[0])).toEqual(["[agent] run journal flush failed", "[agent] run journal could not be set aside"]);
    // Off the live run for good: cancelling again finds nothing, and the yes-or-no form says it is off.
    expect([preparedRunChange(run.runId, 2), cancelRunChangeOutcome(run.runId, 2), cancelRunChange(run.runId, 2)]).toEqual([null, "none", false]);
    const live = liveReceipt(run);
    expect(live).toEqual([first, last]);
    // Before: the cancel said "kept" (HTTP 503 kept:true) and the live receipt held the removal, while the restart read
    // the retract and left it out.
    const after = restart(run);
    expect([after.report.recovered, after.changes]).toEqual([[run.runId], live]);
    expect(after.changes).not.toContainEqual(kept);
  });

  it("the same with the change as the last line: it is cut off with its retract and flushed, so the cancel is certain", () => {
    const run = liveRun(), warn = quiet(), first = board("b_cut_first"), kept = removal("n_cut");
    expect(recordRunChange(run.runId, first, "Created first")).toBe(true);
    expect(prepareRunChange(run.runId, kept, "Removed a node", { keepUnconfirmed: true })).toBe(2);
    const path = run.journal!.path, before = readFileSync(path, "utf8");
    Object.assign(faults, { sync: 1, rename: true, unlink: true });
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("cancelled");
    expect(faults.calls).toEqual([]);
    disarm();
    expect(readFileSync(path, "utf8")).toBe(before.slice(0, lineStart(before, '"t":"change","n":2,', "last")));
    expect(warn.mock.calls.map((c) => c[0])).toEqual(["[agent] run journal flush failed"]);
    const live = liveReceipt(run);
    expect([live, restart(run).changes]).toEqual([[first], [first]]);
  });

  it("a cut that cannot be flushed either, with no move: the file the OS holds has lost the line, so the change leaves live, 'uncertain'", () => {
    const run = liveRun(), first = board("b_cut2_first"), kept = removal("n_cut2");
    quiet();
    expect(recordRunChange(run.runId, first, "Created first")).toBe(true);
    expect(prepareRunChange(run.runId, kept, "Removed a node", { keepUnconfirmed: true })).toBe(2);
    Object.assign(faults, { sync: 2, rename: true, unlink: true });
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("uncertain");
    disarm();
    expect(readRunJournal(run.journal!.path)!.changes.map((c) => c.n)).toEqual([1]);
    const live = liveReceipt(run);
    expect([live, restart(run).changes]).toEqual([[first], [first]]);
  });

  it("a retract that writes nothing, then a cut that is not flushed: the line is gone from the file the OS holds, so 'uncertain', never 'kept'", () => {
    const run = liveRun(), first = board("b_cut3_first"), kept = removal("n_cut3");
    quiet();
    expect(recordRunChange(run.runId, first, "Created first")).toBe(true);
    expect(prepareRunChange(run.runId, kept, "Removed a node", { keepUnconfirmed: true })).toBe(2);
    Object.assign(faults, { write: "none", sync: 1, rename: true });
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("uncertain");
    disarm();
    expect(preparedRunChange(run.runId, 2)).toBeNull();
    const live = liveReceipt(run);
    expect([live, restart(run).changes]).toEqual([[first], [first]]);
  });

  it("a cut-off retract that cannot be cut back or moved: the change leaves live, and a restart replays none of the run", () => {
    const run = liveRun(), { first, last } = threeChanges(run), path = run.journal!.path;
    quiet();
    Object.assign(faults, { write: "torn", cut: true, rename: true });
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("uncertain");
    disarm();
    const bytes = readFileSync(path, "utf8");
    expect(bytes.endsWith("\n")).toBe(false);
    expect(liveReceipt(run)).toEqual([first, last]);
    // The journal is not certain any more, so it is kept byte for byte and never replayed (no receipt brings the
    // removal back): the run's other changes wait for a person, as for any uncertain journal.
    const after = restart(run);
    expect([after.report.failed, after.changes, readFileSync(path, "utf8")]).toEqual([[run.runId], null, bytes]);
  });
});

describe("setting a journal aside", () => {
  it("flushes the folder after the move, and only a flushed move makes the cancel certain", () => {
    const run = liveRun(), { first, last } = threeChanges(run), path = run.journal!.path;
    const warn = quiet();
    Object.assign(faults, { sync: 1 });
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("cancelled");
    expect(faults.calls).toEqual(["rename", "folder-sync"]);
    disarm();
    expect([run.journal!.path, existsSync(path)]).toEqual([`${path}.failed`, false]);
    expect(warn.mock.calls.at(-1)).toEqual(["[agent] run journal set aside: a change whose write did not happen could not be taken back"]);
    expect(liveReceipt(run)).toEqual([first, last]);
  });

  it("a move whose folder flush fails may not survive a power loss: the change leaves live, 'uncertain'", () => {
    const run = liveRun(), { first, last } = threeChanges(run), path = run.journal!.path;
    const warn = quiet();
    Object.assign(faults, { sync: 1, folderSync: true });
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("uncertain");
    expect(faults.calls).toEqual(["rename", "folder-sync"]);
    disarm();
    expect(run.journal!.path).toBe(`${path}.failed`);
    expect(warn.mock.calls.at(-1)).toEqual(["[agent] run journal set aside: a change whose write did not happen could not be taken back; the move may not survive a power loss"]);
    expect(liveReceipt(run)).toEqual([first, last]);
  });

  it("is never done by deleting the file: a take-back that reached nothing keeps the change, here and after a restart", () => {
    const run = liveRun(), { first, kept, last } = threeChanges(run), path = run.journal!.path, bytes = readFileSync(path, "utf8");
    const warn = quiet();
    // The retract write fails with nothing written, and the move fails. Deleting would work, but it would also lose the
    // two committed changes, the only record a restart has of them.
    Object.assign(faults, { write: "none", rename: true });
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("kept");
    expect(faults.calls).toEqual(["rename"]);
    expect([existsSync(path), readFileSync(path, "utf8")]).toEqual([true, bytes]);
    expect(warn.mock.calls.at(-1)).toEqual(["[agent] run journal could not be set aside"]);
    // Still prepared, and still kept while the move keeps failing.
    expect([preparedRunChange(run.runId, 2), cancelRunChange(run.runId, 2)]).toEqual([kept, false]);
    disarm();
    const live = liveReceipt(run);
    expect(live).toEqual([first, kept, last]);
    expect(restart(run).changes).toEqual(live);
  });
});

describe("retractRunChange", () => {
  it("takes a marked change's mark off first, so even a take-back that reaches nothing in the journal is certain", () => {
    const run = liveRun(), store = getStore(run.storeScope), first = board("b_r_first"), mid = board("b_r_mid"), last = board("b_r_last");
    quiet();
    for (const c of [first, mid, last]) expect(recordRunChange(run.runId, c, "Created board")).toBe(true);
    // The mark of `mid` committed on its own. The retract write fails and the move fails, but the mark comes off the
    // store, so recovery cannot count it: the file stays where recovery reads it, with the run's other changes.
    Object.assign(faults, { write: "none", rename: true });
    expect(retractRunChange(run.runId, mid)).toBe(true);
    expect(faults.calls).toEqual([]);
    disarm();
    expect([run.changes, [...agentChangeMarks(store, run.runId)]]).toEqual([[first, last], [1, 3]]);
    const live = liveReceipt(run);
    expect([live, restart(run).changes]).toEqual([[first, last], [first, last]]);
  });

  it("leaves a change on the live run when its mark cannot come off and its take-back reached nothing", () => {
    const run = liveRun(), store = getStore(run.storeScope), first = board("b_k_first"), mid = board("b_k_mid"), last = board("b_k_last");
    quiet();
    for (const c of [first, mid, last]) expect(recordRunChange(run.runId, c, "Created board")).toBe(true);
    vi.spyOn(store, "transaction").mockImplementation(() => { throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 }); });
    Object.assign(faults, { write: "none", rename: true });
    expect(retractRunChange(run.runId, mid)).toBe(false);
    disarm();
    vi.restoreAllMocks();
    // Before the journal-first take-back it was dropped here whatever the journal said, while a restart still counted it.
    expect(run.changes).toEqual([first, mid, last]);
    const live = liveReceipt(run);
    expect([live, restart(run).changes]).toEqual([[first, mid, last], [first, mid, last]]);
  });

  it("never cuts a change off the file while the store may still hold its mark: the run's other changes are not held back", () => {
    // Astra case 3: two marked changes; the last one's retract is written but not flushed, and the cut that follows
    // works. Before: the cut left mark 2 without its line, recovery read a committed change missing from the file,
    // and after three attempts set the journal aside with change 1's receipt.
    const run = liveRun(), store = getStore(run.storeScope), first = board("b_m_first"), second = board("b_m_second");
    quiet();
    for (const c of [first, second]) expect(recordRunChange(run.runId, c, "Created board")).toBe(true);
    Object.assign(faults, { sync: 1 });
    expect(retractRunChange(run.runId, second)).toBe(true);
    disarm();
    expect([[...agentChangeMarks(store, run.runId)], readRunJournal(run.journal!.path)!.retracted]).toEqual([[1], [2]]);
    const live = liveReceipt(run), after = restart(run);
    expect([live, after.report.recovered, after.report.failed, after.changes]).toEqual([[first], [run.runId], [], [first]]);
  });

  it("when the mark cannot come off either, the journal is set aside instead of cut, and nothing it cannot read is recovered", () => {
    const run = liveRun(), store = getStore(run.storeScope), first = board("b_m2_first"), second = board("b_m2_second");
    quiet();
    for (const c of [first, second]) expect(recordRunChange(run.runId, c, "Created board")).toBe(true);
    const path = run.journal!.path;
    vi.spyOn(store, "transaction").mockImplementation(() => { throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 }); });
    Object.assign(faults, { sync: 1 });
    expect(retractRunChange(run.runId, second)).toBe(true);
    expect(faults.calls).toEqual(["rename", "folder-sync"]);
    disarm();
    vi.restoreAllMocks();
    // Moved whole, the change line and its retract still in it: a person can see both. No cut left mark 2 without its line.
    expect([run.journal!.path, existsSync(path), readRunJournal(`${path}.failed`)!.retracted]).toEqual([`${path}.failed`, false, [2]]);
    expect(liveReceipt(run)).toEqual([first]);
  });

  it("drops it when the take-back is durable, and when it is uncertain (a restart reads it as taken back too)", () => {
    const run = liveRun(), a = board("b_ok_a"), b = board("b_ok_b"), c = board("b_ok_c");
    quiet();
    for (const x of [a, b, c]) expect(recordRunChange(run.runId, x, "Created board")).toBe(true);
    expect(retractRunChange(run.runId, c)).toBe(true);
    Object.assign(faults, { sync: 1, rename: true });
    expect(retractRunChange(run.runId, a)).toBe(true);
    disarm();
    expect(run.changes).toEqual([b]);
    const live = liveReceipt(run);
    expect([live, restart(run).changes]).toEqual([[b], [b]]);
  });
});

describe("a later take-back after a failed one (Astra cases 1 and 2)", () => {
  it("a cut never erases an earlier cut-off retract: the earlier cancel stays a take-back after a restart", () => {
    // Change 2's retract is cut off mid-line and can be neither cut back nor moved ("uncertain"). Once storage works
    // again, cancelling change 3 (the last change line) used to cut the file back to before change 3, taking the
    // cut-off retract of change 2 with it: both cancels answered 200, but a restart put removal 2 back on the receipt.
    const run = liveRun(), first = board("b_t_first"), two = removal("n_t_two"), three = removal("n_t_three");
    quiet();
    expect(recordRunChange(run.runId, first, "Created first")).toBe(true);
    expect(prepareRunChange(run.runId, two, "Removed a node", { keepUnconfirmed: true })).toBe(2);
    expect(prepareRunChange(run.runId, three, "Removed a node", { keepUnconfirmed: true })).toBe(3);
    const path = run.journal!.path;
    Object.assign(faults, { write: "torn", cut: true, rename: true });
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("uncertain");
    disarm();
    const torn = readFileSync(path, "utf8");
    expect(torn.endsWith("\n")).toBe(false);
    // Storage works again. Change 3 is not cut (that would erase the cut-off retract); the file is set aside whole.
    expect(cancelRunChangeOutcome(run.runId, 3)).toBe("cancelled");
    expect(faults.calls).toEqual(["rename", "folder-sync"]);
    expect([run.journal!.path, readFileSync(`${path}.failed`, "utf8")]).toEqual([`${path}.failed`, torn]);
    expect(liveReceipt(run)).toEqual([first]);
    // Recovery never reads a set-aside journal: neither removal comes back on a receipt.
    const after = restart(run);
    expect([after.report.recovered, after.changes]).toEqual([[], null]);
  });

  it("the same, with the move failing too: the change stays and the journal stays uncertain, so a restart replays nothing", () => {
    const run = liveRun(), first = board("b_t2_first"), two = removal("n_t2_two"), three = removal("n_t2_three");
    quiet();
    expect(recordRunChange(run.runId, first, "Created first")).toBe(true);
    expect(prepareRunChange(run.runId, two, "Removed a node", { keepUnconfirmed: true })).toBe(2);
    expect(prepareRunChange(run.runId, three, "Removed a node", { keepUnconfirmed: true })).toBe(3);
    const path = run.journal!.path;
    Object.assign(faults, { write: "torn", cut: true, rename: true });
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("uncertain");
    Object.assign(faults, { write: null, cut: false, rename: true });
    const torn = readFileSync(path, "utf8");
    expect(cancelRunChangeOutcome(run.runId, 3)).toBe("kept");
    disarm();
    expect(readFileSync(path, "utf8")).toBe(torn);
    expect(readRunJournal(path)).toMatchObject({ uncertain: true });
    expect(liveReceipt(run)).toEqual([first, three]);
    const after = restart(run);
    expect([after.report.failed, after.changes]).toEqual([[run.runId], null]);
  });

  it("no change is confirmed once the journal is set aside: a restart could never count it, and its mark would be left behind", () => {
    // Change 2's retract is written but not flushed; the move works but the folder flush fails, so the file is in
    // `.failed`. Before: confirming change 3 still answered true (HTTP 200 confirmed:true) and wrote mark 3, while a
    // restart, which never reads a set-aside file, had no receipt, and marks 1 and 3 stayed on the store.
    const run = liveRun(), store = getStore(run.storeScope), first = board("b_c_first"), two = removal("n_c_two"), three = removal("n_c_three");
    quiet();
    expect(recordRunChange(run.runId, first, "Created first")).toBe(true);
    expect(prepareRunChange(run.runId, two, "Removed a node", { keepUnconfirmed: true })).toBe(2);
    expect(prepareRunChange(run.runId, three, "Removed a node")).toBe(3);
    Object.assign(faults, { sync: 1, folderSync: true });
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("uncertain");
    disarm();
    expect(run.journal!.path.endsWith(".failed")).toBe(true);
    expect([confirmRunChange(run.runId, 3), runChangeRefusal(run.runId)]).toEqual([false, "journal-unavailable"]);
    expect([[...agentChangeMarks(store, run.runId)], preparedRunChange(run.runId, 3)]).toEqual([[1], three]);
    expect(liveReceipt(run)).toEqual([first]);
  });

  it("nor once someone else moved the journal: the run records and confirms nothing more, since recovery would never read it", () => {
    const run = liveRun(), store = getStore(run.storeScope), first = board("b_mv_first"), two = removal("n_mv_two");
    const warn = quiet();
    expect(recordRunChange(run.runId, first, "Created first")).toBe(true);
    expect(prepareRunChange(run.runId, two, "Removed a node")).toBe(2);
    const path = run.journal!.path;
    renameSync(path, `${path}.failed`); // as recovery did to a live writer's file in Astra case 5
    expect([runChangeRefusal(run.runId), recordRunChange(run.runId, board("b_mv_late")), confirmRunChange(run.runId, 2)]).toEqual(["journal-unavailable", false, false]);
    expect([...agentChangeMarks(store, run.runId)]).toEqual([1]);
    expect(warn.mock.calls.map((x) => x[0])).toEqual(["[agent] run journal is no longer where recovery reads it; it takes no more changes"]);
    renameSync(`${path}.failed`, path);
  });

  it("nor once the journal failed where it is: the change it holds may not be on disk, and a mark without it would hold the run back", () => {
    const run = liveRun(), store = getStore(run.storeScope), first = board("b_c2_first"), two = removal("n_c2_two");
    quiet();
    expect(recordRunChange(run.runId, first, "Created first")).toBe(true);
    expect(prepareRunChange(run.runId, two, "Removed a node")).toBe(2);
    Object.assign(faults, { sync: 1 });
    run.journal!.child(4_000_002, null); // flushed at once: the flush fails, and the journal fails where it is
    disarm();
    expect([run.journal!.failed, run.journal!.path.endsWith(".jsonl")]).toEqual([true, true]);
    expect(confirmRunChange(run.runId, 2)).toBe(false);
    expect([...agentChangeMarks(store, run.runId)]).toEqual([1]);
    const live = liveReceipt(run);
    expect([live, restart(run).changes]).toEqual([[first], [first]]);
  });
});

describe("a store transaction around a take-back or a confirm that rolls back (Astra warnings on 297c2e0)", () => {
  it("a take-back inside a transaction that rolls back, its retract write failed: the live and recovered receipts never differ", () => {
    for (const setAsideWorks of [true, false]) {
      const run = liveRun(), store = getStore(run.storeScope), warn = quiet();
      const changes = [board(`b_${randomBytes(4).toString("hex")}`), board(`b_${randomBytes(4).toString("hex")}`), board(`b_${randomBytes(4).toString("hex")}`)];
      for (const c of changes) expect(recordRunChange(run.runId, c, "Created board")).toBe(true);
      expect([...agentChangeMarks(store, run.runId)]).toEqual([1, 2, 3]);
      let taken: boolean | undefined;
      expect(() => store.transaction(() => {
        Object.assign(faults, { write: "none", rename: !setAsideWorks });
        taken = retractRunChange(run.runId, changes[1]!);
        throw new Error("the write around it failed");
      })).toThrow("the write around it failed");
      disarm();
      // The rollback put change 2's mark back. Before: the mark taken off inside the transaction was trusted, the failed
      // retract was not needed for a change "with no mark", so the live receipt dropped it ([1,3]) while a restart
      // read its line and its mark again ([1,2,3]).
      expect([...agentChangeMarks(store, run.runId)]).toEqual([1, 2, 3]);
      const live = liveReceipt(run), after = restart(run);
      if (setAsideWorks) {
        // Taken back here, and the journal is set aside, where no restart replays it: no recovered receipt at all.
        expect([taken, run.journal!.path.endsWith(".failed"), live, after.changes]).toEqual([true, true, [changes[0], changes[2]], null]);
        expect(warn.mock.calls.map((c) => c[0])).toContain("[agent] run journal set aside: a change whose write did not happen could not be taken back");
      } else {
        // Nothing could take it back: it stays here as on disk, and both receipts hold all three.
        expect([taken, live, after.changes]).toEqual([false, changes, changes]);
      }
      rmSync(`${run.journal!.path.replace(/\.failed$/, "")}.failed`, { force: true });
    }
  });

  it("the same take-back whose retract is written: the change is off both receipts, its returning mark notwithstanding", () => {
    const run = liveRun(), store = getStore(run.storeScope), first = board("b_tx_1"), second = board("b_tx_2");
    expect([recordRunChange(run.runId, first, "Created first"), recordRunChange(run.runId, second, "Created second")]).toEqual([true, true]);
    expect(() => store.transaction(() => { expect(retractRunChange(run.runId, second)).toBe(true); throw new Error("rolled back"); })).toThrow("rolled back");
    expect([...agentChangeMarks(store, run.runId)]).toEqual([1, 2]);
    // Inside a transaction the take-back never cuts the line off on the mark's word: a retract line says it.
    expect(readRunJournal(run.journal!.path)).toMatchObject({ retracted: [2], uncertain: false });
    const live = liveReceipt(run);
    expect([live, restart(run).changes]).toEqual([[first], [first]]);
  });

  it("a change whose mark the store refused inside the caller's transaction, its retract write failing too, never sets the journal aside", () => {
    const run = liveRun(), store = getStore(run.storeScope), first = board("b_fresh_1"), second = board("b_fresh_2");
    quiet();
    expect(recordRunChange(run.runId, first, "Created first")).toBe(true);
    const real = store.transaction.bind(store), full = Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
    let depth = 0;
    // The caller's own transaction runs; the mark's write inside it fails, and so does the retract that follows.
    vi.spyOn(store, "transaction").mockImplementation(<T>(fn: () => T): T => {
      if (depth > 0) { faults.write = "none"; throw full; }
      depth++;
      try { return real(fn); } finally { depth--; }
    });
    expect(() => store.transaction(() => { if (!recordRunChange(run.runId, second, "Created second")) throw new Error("refused"); })).toThrow("refused");
    vi.restoreAllMocks();
    disarm();
    // Change 2 was numbered in that transaction, so no mark of it can come back: the failed retract does not matter,
    // and the run's committed change is still recovered from the journal where it was.
    expect([run.changes, run.journal!.failed, existsSync(run.journal!.path), run.journal!.path.endsWith(".jsonl")]).toEqual([[first], true, true, true]);
    const live = liveReceipt(run);
    expect([live, restart(run).changes]).toEqual([[first], [first]]);
  });

  it("a confirm whose transaction rolls back is not reported as counted: the change waits for its confirm again, or can be cancelled", () => {
    const run = liveRun(), store = getStore(run.storeScope), a = removal("n_confirm_a"), b = removal("n_confirm_b");
    expect([prepareRunChange(run.runId, a, "Removed a"), prepareRunChange(run.runId, b, "Removed b")]).toEqual([1, 2]);
    for (const n of [1, 2]) {
      expect(() => store.transaction(() => { expect(confirmRunChange(run.runId, n)).toBe(true); throw new Error("rolled back"); })).toThrow("rolled back");
    }
    // Before: a repeated confirm said true with no mark left, so the caller took the change as counted, and it was
    // no longer prepared, so it could not be cancelled either.
    expect([...agentChangeMarks(store, run.runId)]).toEqual([]);
    expect([preparedRunChange(run.runId, 1), preparedRunChange(run.runId, 2)]).toEqual([a, b]);
    expect(confirmRunChange(run.runId, 1)).toBe(true);
    expect([[...agentChangeMarks(store, run.runId)], preparedRunChange(run.runId, 1), confirmRunChange(run.runId, 1), cancelRunChangeOutcome(run.runId, 1)])
      .toEqual([[1], null, true, "none"]);
    expect(cancelRunChangeOutcome(run.runId, 2)).toBe("cancelled");
    expect([confirmRunChange(run.runId, 2), preparedRunChange(run.runId, 2)]).toEqual([false, null]);
    const live = liveReceipt(run);
    expect([live, restart(run).changes]).toEqual([[a], [a]]);
  });

  it("a confirm rolled back and never repeated counts on no receipt, live or after a restart", () => {
    const run = liveRun(), store = getStore(run.storeScope), first = board("b_tx_kept"), lost = removal("n_confirm_lost");
    expect(recordRunChange(run.runId, first, "Created board")).toBe(true);
    expect(prepareRunChange(run.runId, lost, "Removed lost")).toBe(2);
    expect(() => store.transaction(() => { confirmRunChange(run.runId, 2); throw new Error("rolled back"); })).toThrow("rolled back");
    expect([...agentChangeMarks(store, run.runId)]).toEqual([1]);
    expect(restart(run).changes).toEqual([first]);
  });
});
