// @vitest-environment node
// POST /api/agent/undo {cancel} answers what the run journal did with the take-back (lane 3's cancelRunChangeOutcome):
// cancelled for good, off the run but not flushed ("uncertain"), kept, or none. Each answer must agree with the
// receipt the live run stores and with the one a restarted server recovers, and tell the caller whether asking again
// can help. Disk faults are stand-ins for node:fs calls on the run journal (as in lane 3's run-retract-durability
// test) that fail only while a test arms them: no disk is filled, nothing outside the test's folder is touched.
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createCanvasDoc, placeItem, removeNodesAutonomously } from "@stash/doc";
import type { AgentContext } from "@stash/schema";
import type { LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

const faults = vi.hoisted(() => ({
  /** Journal flushes (fdatasync) still to fail. */
  sync: 0,
  /** The next journal write fails with nothing written. */
  write: false,
  /** Moving the journal aside fails. */
  rename: false,
  /** Deleting the journal fails. */
  unlink: false,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const opened = new Map<number, string>();
  const isJournal = (p: unknown) => typeof p === "string" && p.endsWith(".jsonl");
  const fault = (code: string) => Object.assign(new Error(`${code}: simulated`), { code });
  return {
    ...fs,
    openSync: (...a: Parameters<typeof fs.openSync>) => { const fd = fs.openSync(...a); opened.set(fd, String(a[0])); return fd; },
    closeSync: (fd: number) => { opened.delete(fd); fs.closeSync(fd); },
    writeSync: (fd: number, buf: Buffer, off: number, len: number) => {
      if (faults.write && isJournal(opened.get(fd))) { faults.write = false; throw fault("ENOSPC"); }
      return fs.writeSync(fd, buf, off, len);
    },
    fdatasyncSync: (fd: number) => {
      if (faults.sync > 0 && isJournal(opened.get(fd))) { faults.sync--; throw fault("EIO"); }
      return fs.fdatasyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      if (isJournal(from) && faults.rename) throw fault("EIO");
      return fs.renameSync(from, to);
    },
    unlinkSync: (p: string) => {
      if (isJournal(p) && faults.unlink) throw fault("EIO");
      return fs.unlinkSync(p);
    },
  };
});

const dir = tempStore("undo-cancel");
const { agentGlobals, agentStore, closeRun, preparedRunChange, recordRunChange, settleJobs, takeRunChanges } = await import("@/agent-server/state");
const recovery = await import("@/agent-server/recovery");
const { openRunJournal } = await import("@/agent-server/recovery/journal");
const undoRoute = await import("@/app/api/agent/undo/route");
const { agentChangeMarks, getStore, ReceiptStore } = await import("@stash/data");

const CANVAS = "cv_undo_cancel";
const CTX: AgentContext = { surface: "canvas", selectedNodeIds: [], itemIds: [] };
const made: LiveRun[] = [];
const disarm = () => Object.assign(faults, { sync: 0, write: false, rename: false, unlink: false });
afterEach(() => {
  disarm();
  vi.restoreAllMocks();
  for (const run of made.splice(0)) { run.journal?.discard(); closeRun(run); agentGlobals().runs.delete(run.runId); }
  const root = recovery.journalRoot();
  if (existsSync(root)) for (const name of readdirSync(root)) rmSync(join(root, name), { force: true });
});
afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

/** A live agent run on the canvas, with a real journal, in a real conversation. */
function canvasRun(): LiveRun {
  const runId = `r_${randomBytes(16).toString("hex")}`, storeScope = fixtureScope(), agent = agentStore(storeScope);
  const c = agent.createConversation(`canvas:${CANVAS}`, "Cancel");
  const user = agent.appendMessage({ conversationId: c.id, role: "user", text: "tidy the canvas", context: CTX });
  const run: LiveRun = {
    runId, scope: `canvas:${CANVAS}`, agentName: "chat", conversationId: c.id, storeScope,
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push: () => undefined,
  };
  // Under another boot id, so a recovery in this process reads it as a journal its crashed server left.
  run.journal = openRunJournal(recovery.journalRoot(), {
    runId, boot: randomBytes(16).toString("hex"), pid: process.pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 600_000,
    workspaceId: storeScope.workspaceId, userId: storeScope.userId, scope: run.scope, conversationId: c.id, userMessageId: user.id,
    store: recovery.storeName(),
  }, (what) => console.warn(`[agent] ${what}`));
  expect(run.journal).not.toBeNull();
  agentGlobals().runs.set(runId, run);
  made.push(run);
  return run;
}
const quiet = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
const post = (body: unknown, runId: string) => new Request(`${BASE}/api/agent/undo`, {
  method: "POST", headers: { "content-type": "application/json", "x-stash-agent-run": runId }, body: JSON.stringify(body),
});
async function call(runId: string, body: unknown) {
  const res = await undoRoute.POST(post(body, runId));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
/**
 * The agent removes one item node from a scratch copy of the canvas and records it through the route as remove_nodes
 * does: with the clocks of its own write (so it is kept for the receipt), or without (so only {confirm} would add it).
 */
async function recordRemoval(runId: string, clocked = true): Promise<{ changeId: number; nodeId: string }> {
  const doc = createCanvasDoc();
  try {
    const nodeId = placeItem(doc, { itemId: "fx-undo-cancel", itemKind: "image", x: 0, y: 0 }, "local-user");
    const out = removeNodesAutonomously(doc, [nodeId], "agent:test", { ownerAutonomy: true });
    expect(out.refused).toEqual([]);
    const clocks = { [String(doc.clientID)]: Y.decodeStateVector(Y.encodeStateVector(doc)).get(doc.clientID) ?? 0 };
    const res = await call(runId, { record: { action: "remove_nodes", canvasId: CANVAS, inverse: out.inverse, ...(clocked ? { clocks } : {}) } });
    expect(res).toMatchObject({ status: 200, body: { recorded: true } });
    return { changeId: res.body.changeId as number, nodeId };
  } finally { doc.destroy(); }
}
const cancel = (runId: string, changeId: number) => call(runId, { cancel: { canvasId: CANVAS, changeId } });
/** A committed store change after the removal, so the removal is not the journal's last line (it cannot be cut off). */
const later = (run: LiveRun) => expect(recordRunChange(run.runId, { action: "create_board", boardId: `b_${randomBytes(4).toString("hex")}` }, "Created a board")).toBe(true);
/** The canvas changes the live run would store on its receipt now. */
const liveRemovals = (run: LiveRun) => {
  const marked = agentChangeMarks(getStore(run.storeScope), run.runId);
  return takeRunChanges(run, (n) => marked.has(n)).changes.filter((c) => c.kind === "canvas");
};
/**
 * The server stops before the live receipt is stored and starts again: the canvas changes the recovered receipt holds
 * (none when recovery finds no journal to replay: one the journal set aside for good).
 */
function recoveredRemovals(run: LiveRun) {
  agentGlobals().runs.delete(run.runId);
  // A crash drops the writer's descriptor, and recovery takes a journal's writer for gone only then (lane 3's rule from
  // #10 d41e07c): the journal becomes a copy renamed over its own path, so no descriptor of this process holds it.
  const path = run.journal?.path;
  if (path && existsSync(path)) {
    const copy = join(dirname(path), `detach-${randomBytes(8).toString("hex")}.tmp`);
    writeFileSync(copy, readFileSync(path), { mode: 0o600, flag: "wx" });
    renameSync(copy, path);
  }
  recovery.recoverInterruptedRuns();
  const receipt = new ReceiptStore(getStore(run.storeScope)).get(recovery.receiptIdFor(run.runId));
  return (receipt?.changes ?? []).filter((c) => c.kind === "canvas");
}

describe("the cancel answer says what the take-back did", () => {
  it("cancelled for good: 200 cancelled true and durable, gone live and after a restart, and a repeat finds nothing", async () => {
    const run = canvasRun(), { changeId } = await recordRemoval(run.runId);
    later(run);
    expect(await cancel(run.runId, changeId)).toEqual({
      status: 200, body: { ok: true, cancelled: true, durable: true, runId: run.runId, canvasId: CANVAS, changeId },
    });
    expect(preparedRunChange(run.runId, changeId)).toBeNull();
    expect((await cancel(run.runId, changeId)).status).toBe(404);
    expect(liveRemovals(run)).toEqual([]);
    expect(recoveredRemovals(run)).toEqual([]);
  });

  it("written but not flushed (Devin's #5 + #10 case): 200 cancelled 'uncertain', not durable, not retryable; live and a restart agree", async () => {
    const run = canvasRun(), warn = quiet(), { changeId } = await recordRemoval(run.runId);
    later(run);
    // The retract line is written, its flush fails, and the journal can be neither moved aside nor deleted.
    Object.assign(faults, { sync: 1, rename: true, unlink: true });
    const res = await cancel(run.runId, changeId);
    disarm();
    expect(res).toEqual({
      status: 200,
      body: {
        ok: true, cancelled: "uncertain", durable: false, retryable: false, runId: run.runId, canvasId: CANVAS, changeId,
        warning: expect.stringMatching(/could not be flushed to disk.*only if the canvas holds the run's own write.*Cancelling again cannot change that/),
      },
    });
    expect(warn).toHaveBeenCalled();
    // Off the live run: asking again finds nothing to cancel, and the live receipt and the recovered one agree.
    expect(preparedRunChange(run.runId, changeId)).toBeNull();
    expect((await cancel(run.runId, changeId)).status).toBe(404);
    expect(liveRemovals(run)).toEqual([]);
    expect(recoveredRemovals(run)).toEqual([]);
  });

  it("a removal recorded without clocks under the same faults is cancelled for certain: recovery never counts an unconfirmed one", async () => {
    const run = canvasRun(), { changeId } = await recordRemoval(run.runId, false);
    quiet();
    later(run);
    Object.assign(faults, { sync: 1, rename: true, unlink: true });
    const res = await cancel(run.runId, changeId);
    disarm();
    expect(res).toEqual({ status: 200, body: { ok: true, cancelled: true, durable: true, runId: run.runId, canvasId: CANVAS, changeId } });
    expect(liveRemovals(run)).toEqual([]);
    expect(recoveredRemovals(run)).toEqual([]);
  });

  it("nothing reached the journal: 503 kept and retryable, the removal stays on both receipts, and a retry then cancels it", async () => {
    const run = canvasRun(), { changeId, nodeId } = await recordRemoval(run.runId);
    quiet();
    later(run);
    Object.assign(faults, { write: true, rename: true });
    expect(await cancel(run.runId, changeId)).toEqual({
      status: 503,
      body: {
        ok: false, cancelled: false, kept: true, durable: true, retryable: true, runId: run.runId, canvasId: CANVAS, changeId,
        error: expect.stringContaining("stays on the run's receipt"),
      },
    });
    disarm();
    expect(preparedRunChange(run.runId, changeId)).toMatchObject({ kind: "canvas", nodeIds: [nodeId] });
    // As it said: asking again, once the disk works, takes it back for good.
    expect(await cancel(run.runId, changeId)).toMatchObject({ status: 200, body: { cancelled: true, durable: true } });
    expect(liveRemovals(run)).toEqual([]);
    expect(recoveredRemovals(run)).toEqual([]);
  });

  it("kept, then the server restarts: the recovered receipt holds the removal the live run kept", async () => {
    const run = canvasRun(), { changeId, nodeId } = await recordRemoval(run.runId);
    quiet();
    later(run);
    Object.assign(faults, { write: true, rename: true });
    expect((await cancel(run.runId, changeId)).body).toMatchObject({ cancelled: false, kept: true, retryable: true });
    disarm();
    expect(recoveredRemovals(run)).toEqual([expect.objectContaining({ kind: "canvas", nodeIds: [nodeId], clocks: expect.any(Object) })]);
  });

  it("none: a change the run does not hold answers 404 and touches nothing", async () => {
    const run = canvasRun(), { changeId, nodeId } = await recordRemoval(run.runId);
    expect(await cancel(run.runId, changeId + 1000)).toMatchObject({ status: 404, body: { ok: false, cancelled: false } });
    expect(preparedRunChange(run.runId, changeId)).toMatchObject({ nodeIds: [nodeId] });
  });
});
