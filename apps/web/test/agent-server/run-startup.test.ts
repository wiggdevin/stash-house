// @vitest-environment node
import { randomBytes } from "node:crypto";
import type { EventEmitter } from "node:events";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AgentContext } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import { tempStore } from "../agent/server/helpers";
import { PNG_1X1 } from "../library/_helpers";

const dir = tempStore("run-startup");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const recovery = await import("@/agent-server/recovery");
const { openRunJournal } = await import("@/agent-server/recovery/journal");
const {
  agentChangeMarks, clearAgentChangeMarks, deleteUploads, getIdentityStore, getStore, holdChangeMedia, markAgentChange, ReceiptStore, saveUpload,
  setPendingAgentChanges, sweepWorkspaceUploads, uploadExists,
} = await import("@stash/data");
const { sweepUploadsSometimes } = await import("@/library/server/upload-sweep");

const STARTUP = Symbol.for("stash.agent.startup"), SWEPT = Symbol.for("stash.uploads.lastSweep");
const CTX: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
const journalDir = () => join(dirname(process.env.STASH_DB!), "agent-run-journal");
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.doUnmock("@/agent-server/recovery"); setPendingAgentChanges(null); });
afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

/** Runs the Next startup hook as a fresh server process would, then removes the exit and signal hooks it adds. */
async function boot(runtime: string | undefined = "nodejs") {
  vi.stubEnv("NEXT_RUNTIME", runtime); vi.stubEnv("NEXT_PHASE", undefined);
  const g = globalThis as Record<symbol, unknown>, events = ["exit", "SIGTERM", "SIGINT"] as const, em = process as unknown as EventEmitter;
  delete g[STARTUP]; delete agentGlobals().runsRecovered;
  const before = events.map((e) => new Set(em.listeners(e)));
  try { await (await import("@/instrumentation")).register(); }
  finally {
    events.forEach((e, i) => { for (const fn of em.listeners(e)) if (!before[i]!.has(fn)) em.removeListener(e, fn as () => void); });
    delete g[STARTUP]; delete agentGlobals().shuttingDown;
  }
}

/** A journal a crashed earlier server left: another boot id, a writer pid that is not running (or, given, one that is). */
function crashedRun(upload: string, pid = 2 ** 22 + 11) {
  const scope = fixtureScope(), store = agentStore(scope);
  const conversation = store.createConversation("library", "Before the crash");
  const user = store.appendMessage({ conversationId: conversation.id, role: "user", text: "delete it", context: CTX });
  const runId = `r_${randomBytes(16).toString("hex")}`;
  const journal = openRunJournal(journalDir(), {
    store: recovery.storeName(), runId, boot: randomBytes(16).toString("hex"), pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 600_000,
    workspaceId: scope.workspaceId, userId: scope.userId, scope: "library", conversationId: conversation.id, userMessageId: user.id,
  });
  const change = { action: "delete_item", item: { media: { root: "store", path: upload } } };
  expect(journal.change(change, "Deleted an item")).toBe(1);
  markAgentChange(getStore(scope), runId, 1); // its write committed
  return { runId, path: journal.path, conversationId: conversation.id, change };
}
/**
 * A crashed run's journal goes away the way a person settles it: the file and the run's commit marks together. A mark
 * left without its line would hold the sweep back (pendingRunChanges).
 */
const forget = (run: ReturnType<typeof crashedRun>) => { rmSync(run.path); clearAgentChangeMarks(getStore(fixtureScope()), run.runId); };

describe("the server startup hook recovers interrupted agent runs", () => {
  it("stores the crashed run's receipt and reply before serving, and registers its pending changes with the upload sweep", async () => {
    const store = getStore(fixtureScope()), upload = saveUpload(PNG_1X1, store).path;
    const crashed = crashedRun(upload);
    // A run of this server that is still going has an upload in its journal. Before the hook, nothing tells the sweep.
    const pending = openRunJournal(journalDir(), {
      store: recovery.storeName(), runId: `r_${randomBytes(16).toString("hex")}`, boot: recovery.bootId(), pid: process.pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 600_000,
      workspaceId: store.scope.workspaceId, userId: store.scope.userId, scope: "library", conversationId: crashed.conversationId, userMessageId: `m_${"f".repeat(32)}`,
    });
    const [first, second] = [saveUpload(PNG_1X1, store).path, saveUpload(PNG_1X1, store).path];
    for (const path of [first, second]) pending.change({ action: "delete_item", item: { media: { root: "store", path } } });
    setPendingAgentChanges(null);
    expect([deleteUploads([first], store), uploadExists(first, store)]).toEqual([1, false]);

    await boot();

    const receipt = new ReceiptStore(store).get(recovery.receiptIdFor(crashed.runId));
    expect(receipt).toMatchObject({ runId: crashed.runId, summary: "Deleted an item", undoneAt: null, changes: [crashed.change] });
    expect(existsSync(crashed.path)).toBe(false);
    const reply = agentStore(fixtureScope()).listMessages(crashed.conversationId).at(-1)!;
    expect(reply.role).toBe("assistant");
    expect(reply.events).toEqual([
      { type: "receipt", receiptId: receipt!.id, summary: "Deleted an item", undoable: true, changeCount: 1 },
      { type: "error", code: "agent_error", message: recovery.RESTART_MESSAGE },
    ]);
    // The receipt keeps the crashed run's upload; the hook's registration keeps the one the pending journal names.
    expect([deleteUploads([upload, second], store), uploadExists(upload, store), uploadExists(second, store), existsSync(pending.path)]).toEqual([0, true, true, true]);
    pending.discard();
    expect(deleteUploads([second], store)).toBe(1);
  });

  it("keeps an old upload that only an earlier server's journal names through the first upload's sweep after a restart", async () => {
    const store = getStore(fixtureScope()), later = Date.now() + 2 * 86_400_000;
    // The upload route's sweep, as the first upload after the restart runs it, with every upload a day old by then.
    const sweep = () => { delete (globalThis as Record<symbol, unknown>)[SWEPT]; sweepUploadsSometimes(store.scope, later); };
    // Without the registration the sweep removes such an upload: the gap the startup hook closes.
    const bare = saveUpload(PNG_1X1, store).path, unregistered = crashedRun(bare, process.ppid);
    setPendingAgentChanges(null);
    sweep();
    expect(uploadExists(bare, store)).toBe(false);
    forget(unregistered);

    // One journal's writer is gone, so the hook recovers it; the other's writer still runs, so it waits until that writer is gone.
    const [recovered, waiting] = [saveUpload(PNG_1X1, store).path, saveUpload(PNG_1X1, store).path];
    const crashed = crashedRun(recovered), left = crashedRun(waiting, process.ppid);
    await boot();
    expect([existsSync(crashed.path), existsSync(left.path)]).toEqual([false, true]);
    sweep();
    // The receipt keeps the first; only the registration keeps the second, whose journal recovery left alone.
    expect([uploadExists(recovered, store), uploadExists(waiting, store)]).toEqual([true, true]);
    forget(left);
    sweep();
    expect([uploadExists(recovered, store), uploadExists(waiting, store)]).toEqual([true, false]);
  });

  it("never throws at boot: an unsafe journal folder defers recovery with a warning and the hook still finishes", async () => {
    const store = getStore(fixtureScope()), crashed = crashedRun(saveUpload(PNG_1X1, store).path);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    chmodSync(journalDir(), 0o755);
    try { await expect(boot()).resolves.toBeUndefined(); }
    finally { chmodSync(journalDir(), 0o700); }
    expect(warn.mock.calls.map((c) => c.join(" "))).toContain("[agent] run recovery deferred");
    expect([existsSync(crashed.path), new ReceiptStore(store).get(recovery.receiptIdFor(crashed.runId))]).toEqual([true, null]);
    // A chat a minute later runs the pass again and recovers it.
    recovery.ensureRunsRecovered();
    expect(new ReceiptStore(store).get(recovery.receiptIdFor(crashed.runId))).toBeNull();
    recovery.ensureRunsRecovered(Date.now() + 60_000);
    expect([existsSync(crashed.path), new ReceiptStore(store).get(recovery.receiptIdFor(crashed.runId))?.runId]).toEqual([false, crashed.runId]);
  });

  it("does nothing outside the Node server runtime or during a production build", async () => {
    const store = getStore(fixtureScope()), crashed = crashedRun(saveUpload(PNG_1X1, store).path);
    await boot("edge");
    vi.stubEnv("NEXT_RUNTIME", "nodejs"); vi.stubEnv("NEXT_PHASE", "phase-production-build");
    delete agentGlobals().runsRecovered;
    await (await import("@/instrumentation")).register();
    expect([existsSync(crashed.path), new ReceiptStore(store).get(recovery.receiptIdFor(crashed.runId))]).toEqual([true, null]);
    forget(crashed);
  });
});

describe("a startup whose run recovery cannot load holds every upload until it can (Devin's blocker on da6534a)", () => {
  for (const journal of ["intact", "missing"] as const) {
    it(`a committed deletion's upload outlives the media hold while mark 1 stands, its journal ${journal}`, async () => {
      const store = getStore(fixtureScope()), ws = store.scope.workspaceId, upload = saveUpload(PNG_1X1, store).path, loose = saveUpload(PNG_1X1, store).path;
      // The deletion as a route commits it: the upload held in the write's own transaction, the line journaled, the mark.
      const hold = store.transaction(() => holdChangeMedia(store, { action: "delete_item", itemId: `i_${randomBytes(8).toString("hex")}`, media: { root: "store", path: upload } }));
      expect(hold.mediaHoldId).toMatch(/^mh_/);
      const crashed = crashedRun(upload);
      if (journal === "missing") rmSync(crashed.path);
      // A fresh server process: no source yet, and the recovery module fails to load while the hook runs.
      setPendingAgentChanges(null);
      vi.doMock("@/agent-server/recovery", () => { throw new Error("simulated: the recovery module failed to load"); });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await expect(boot()).resolves.toBeUndefined();
      expect(warn.mock.calls.map((c) => c.join(" "))).toContain("[agent] run recovery deferred: Error");
      vi.doUnmock("@/agent-server/recovery");
      // Past the 30-day hold and the sweep's one-day grace for a fresh upload.
      const day = 86_400_000, start = Date.now();
      const swept = (days: number) => sweepWorkspaceUploads(getIdentityStore(), start + days * day).filter((g) => g.startsWith(`${ws}/`));
      // Before: the hook warned and went on with no source at all, so the first sweep after the hold deleted the upload
      // while mark 1 said its write had committed.
      expect([swept(32), swept(33), deleteUploads([upload, loose], store), uploadExists(upload, store), uploadExists(loose, store)]).toEqual([[], [], 0, true, true]);
      expect([...agentChangeMarks(store, crashed.runId)]).toEqual([1]);
      // A later chat loads recovery, which puts its own reader in place.
      recovery.ensureRunsRecovered();
      if (journal === "intact") {
        // The run is recovered: its receipt keeps the upload it names, and nothing holds the loose one any more.
        expect([existsSync(crashed.path), new ReceiptStore(store).get(recovery.receiptIdFor(crashed.runId))?.runId]).toEqual([false, crashed.runId]);
        const gone = swept(32);
        expect([gone.includes(`${ws}/${loose}`), gone.includes(`${ws}/${upload}`)]).toEqual([true, false]);
        expect([uploadExists(upload, store), uploadExists(loose, store)]).toEqual([true, false]);
      } else {
        // Mark 1 has no journal line anywhere: the sweep keeps everything until a person clears the run's marks.
        expect([swept(32), uploadExists(upload, store), uploadExists(loose, store)]).toEqual([[], true, true]);
        clearAgentChangeMarks(store, crashed.runId);
        expect(swept(32)).toEqual(expect.arrayContaining([`${ws}/${upload}`, `${ws}/${loose}`]));
      }
    });
  }
});
