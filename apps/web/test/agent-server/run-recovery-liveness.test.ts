// @vitest-environment node
// Recovery takes a journal's writer for gone only when the OS says so plainly. A descriptor it cannot look at, or a
// process probe that fails any other way than "no such process", may belong to the live writer, so the run waits.
// The faults are stand-ins for node:fs and process.kill calls that fail only while a test arms them.
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AgentContext } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import { tempStore } from "../agent/server/helpers";
import { clearRunLeftovers } from "./run-restart-helpers";

const faults = vi.hoisted(() => ({
  /** The code fstatSync throws for a descriptor of a run journal, or null for none. */
  fstat: null as null | string,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const opened = new Map<number, string>();
  const fault = (code: string) => Object.assign(new Error(`${code}: simulated`), { code });
  return {
    ...fs,
    openSync: (...a: Parameters<typeof fs.openSync>) => { const fd = fs.openSync(...a); opened.set(fd, String(a[0])); return fd; },
    closeSync: (fd: number) => { opened.delete(fd); fs.closeSync(fd); },
    fstatSync: ((fd: number, opts?: Parameters<typeof fs.fstatSync>[1]) => {
      if (faults.fstat && opened.get(fd)?.endsWith(".jsonl")) throw fault(faults.fstat);
      return fs.fstatSync(fd, opts);
    }) as typeof fs.fstatSync,
  };
});

const dir = tempStore("run-recovery-liveness");
const { agentStore, settleJobs } = await import("@/agent-server/state");
const recovery = await import("@/agent-server/recovery");
const { openRunJournal } = await import("@/agent-server/recovery/journal");
const { agentChangeMarks, getStore, markAgentChange, ReceiptStore } = await import("@stash/data");

const CTX: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
afterEach(() => { faults.fstat = null; vi.restoreAllMocks(); clearRunLeftovers(recovery.journalRoot()); });
afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

function conversation(title: string) {
  const scope = fixtureScope(), agent = agentStore(scope), c = agent.createConversation("library", title);
  const user = agent.appendMessage({ conversationId: c.id, role: "user", text: "do it", context: CTX });
  return { scope, id: c.id, user };
}
/** A journal of run `runId` under another boot id than this process's, with one committed change. */
function journalOf(c: ReturnType<typeof conversation>, runId: string, pid: number, start: string | null) {
  const journal = openRunJournal(recovery.journalRoot(), {
    store: recovery.storeName(), runId, boot: randomBytes(16).toString("hex"), pid, start, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 600_000,
    workspaceId: c.scope.workspaceId, userId: c.scope.userId, scope: "library", conversationId: c.id, userMessageId: c.user.id,
  });
  expect(journal.change({ action: "create_board", boardId: `b_${runId.slice(2, 12)}` }, "Created board")).toBe(1);
  markAgentChange(getStore(c.scope), runId, 1);
  return journal;
}
const receiptOf = (c: ReturnType<typeof conversation>, runId: string) => new ReceiptStore(getStore(c.scope)).get(recovery.receiptIdFor(runId));
const quiet = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
const newRunId = () => `r_${randomBytes(16).toString("hex")}`;

describe("a writer is gone only when the OS says so plainly (Devin's blocker 2 on d41e07c)", () => {
  it("a descriptor that cannot be looked at (EIO) may be the live writer's: the run waits, its journal and mark kept", () => {
    const c = conversation("EIO"), store = getStore(c.scope), runId = newRunId();
    // A writer in another realm of this very process: this pid, this process's start, its own boot id, its file open.
    const journal = journalOf(c, runId, process.pid, recovery.processStartTime(process.pid));
    quiet();
    faults.fstat = "EIO";
    expect(recovery.heldOpenHere(journal.path)).toBeNull();
    // Before: the look that failed counted as a closed descriptor, so the live journal was stored and deleted.
    const report = recovery.recoverInterruptedRuns();
    expect([report.recovered, report.waiting, receiptOf(c, runId), existsSync(journal.path), [...agentChangeMarks(store, runId)]])
      .toEqual([[], [runId], null, true, [1]]);
    // A descriptor closed since it was listed (EBADF, as the listing's own is) is closed, and nothing else.
    faults.fstat = "EBADF";
    expect(recovery.heldOpenHere(journal.path)).toBe(false);
    faults.fstat = null;
    expect(recovery.heldOpenHere(journal.path)).toBe(true);
    // The writer ends with something not stored: its descriptor closes, and the run is recovered.
    journal.keep();
    expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
    expect(receiptOf(c, runId)?.changes).toEqual([{ action: "create_board", boardId: `b_${runId.slice(2, 12)}` }]);
  });

  for (const code of ["EINVAL", "EIO", undefined]) {
    it(`a process probe that fails with ${code ?? "no code"} may be the live writer: the run waits; only ESRCH means gone`, () => {
      const c = conversation(`Probe ${code}`), runId = newRunId(), pid = 2 ** 22 + 41;
      const journal = journalOf(c, runId, pid, null);
      journal.keep();
      quiet();
      const kill = process.kill.bind(process);
      vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: string | number) => {
        if (target === pid && signal === 0) throw Object.assign(new Error(`kill: ${code ?? "failed"}`), code ? { code } : {});
        return kill(target, signal);
      }) as typeof process.kill);
      // Before: any failure but EPERM counted as no such process, so the run was taken from a writer that may still run.
      const report = recovery.recoverInterruptedRuns();
      expect([report.recovered, report.waiting, receiptOf(c, runId), existsSync(journal.path)]).toEqual([[], [runId], null, true]);
      vi.restoreAllMocks();
      quiet();
      // The OS says no process has the pid (ESRCH): the writer is gone, and the run is recovered.
      expect(recovery.recoverInterruptedRuns().recovered).toEqual([runId]);
      expect(receiptOf(c, runId)?.summary).toBe("Created board");
    });
  }
});
