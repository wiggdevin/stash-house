// @vitest-environment node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentContext, ChatEvent, ChatMessage } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import { alive, BASE, ndjson, post, tempStore } from "../agent/server/helpers";
import { crashAndRestart, scripted, writeScriptedCli, type Restarted } from "./run-restart-helpers";

const dir = tempStore("run-recovery");
const chat = await import("@/app/api/agent/chat/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const boards = await import("@/app/api/boards/route");
const board = await import("@/app/api/boards/[id]/route");
const undo = await import("@/app/api/agent/undo/route");
const { agentGlobals, agentStore, recordRunChange, settleJobs } = await import("@/agent-server/state");
const recovery = await import("@/agent-server/recovery");
const { openRunJournal, readRunJournal } = await import("@/agent-server/recovery/journal");
const { agentChangeMarks, getStore, markAgentChange, ReceiptStore } = await import("@stash/data");

const LIB = { type: "library" } as const;
const CTX: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
const RUN_HEADER = "x-stash-agent-run";
const cli = writeScriptedCli(dir);
let restarted: Restarted | null = null;
/** Runs this file started (startHeld, and the tests that start one themselves), with the journal naming their CLI. */
const held: Array<{ runId: string; journal: string; stream: ReturnType<typeof ndjson> }> = [];
const hold = (runId: string, stream: ReturnType<typeof ndjson>) => { held.push({ runId, journal: join(journalDir(), `${runId}.jsonl`), stream }); };

// A test that fails part way must not leave its held agent CLI running (the next chat would find the scope busy, and
// the drained streams would never end): put the crashed process's state back first, then stop what the test started.
afterEach(async () => { restarted?.restore(); restarted = null; vi.restoreAllMocks(); await stopHeld(); });
afterAll(async () => { await stopHeld(); await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

/**
 * Stops each run this file started that is still going, whether its test passed or not: the run's own shutdown
 * (it kills its agent CLI's process group and finishes the run, so its scope is free again), then the CLI its journal
 * names if that very process (same recorded identity) is still there, then its stream is drained, for at most 5 s.
 */
async function stopHeld() {
  for (const h of held.splice(0)) {
    const children = existsSync(h.journal) ? readRunJournal(h.journal)?.children ?? [] : [];
    try { agentGlobals().runs.get(h.runId)?.shutdown?.(); } catch { /* already ending */ }
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    recovery.stopOrphanedAgent(h.runId, children);
    vi.restoreAllMocks();
    await Promise.race([h.stream.rest().catch(() => undefined), new Promise((r) => setTimeout(r, 5000))]);
  }
}

const scope = () => fixtureScope();
const receipts = () => new ReceiptStore(getStore(scope()));
const journalDir = () => join(dirname(process.env.STASH_DB!), "agent-run-journal");
const journalFiles = () => (existsSync(journalDir()) ? readdirSync(journalDir()).filter((n) => n.endsWith(".jsonl")) : []);
const fakeLaunches = (): { runId: string; stdin: string }[] => {
  const f = join(dirname(process.env.STASH_DB!), "agent-work", "recovery-fake.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};
const messagesOf = async (id: string) =>
  ((await (await conv.GET(new Request(`${BASE}/api/agent/conversations/${id}?scope=library`), { params: Promise.resolve({ id }) })).json()) as { messages: ChatMessage[] }).messages;
const withRun = (runId: string) => ({ [RUN_HEADER]: runId });
const patch = (path: string, body: unknown, headers: Record<string, string>) =>
  new Request(BASE + path, { method: "PATCH", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

async function startHeld(message: string, conversationId?: string) {
  process.env.STASH_CLAUDE_BIN = cli;
  const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message, context: CTX, ...(conversationId ? { conversationId } : {}) }));
  expect(res.status).toBe(200);
  const stream = ndjson(res);
  const start = (await stream.until((e) => e.type === "start")) as Extract<ChatEvent, { type: "start" }>;
  hold(start.runId, stream);
  return { stream, runId: start.runId, conversationId: start.conversationId };
}
async function turn(message: string, conversationId?: string) {
  process.env.STASH_CLAUDE_BIN = cli;
  const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message, context: CTX, ...(conversationId ? { conversationId } : {}) }));
  expect(res.status).toBe(200);
  const events = await ndjson(res).rest();
  return { events, start: events[0] as Extract<ChatEvent, { type: "start" }>, last: events.at(-1)! };
}
const restartError = { type: "error", code: "agent_error", message: recovery.RESTART_MESSAGE };

describe("interrupted agent runs are recovered on restart", () => {
  it("crash mid-run: the restart stops the orphaned agent, stores one exact receipt, settles only that reply, undo restores exactly and the next turn knows", async () => {
    const keep = getStore(scope()).createBoard({ title: "Keep" });
    const other = agentStore(scope()).createConversation("library", "Other chat");
    agentStore(scope()).appendMessage({ conversationId: other.id, role: "user", text: "OTHER_CHAT_SECRET", context: CTX });
    agentStore(scope()).appendMessage({ conversationId: other.id, role: "assistant", text: "OTHER_REPLY_SECRET", events: [{ type: "error", code: "agent_error", message: recovery.INTERRUPTED_MESSAGE }], context: null });

    const run = await startHeld(scripted("make me a board PROMPT_MARKER_7", {
      steps: [{ text: "REPLY_MARKER_7 " }, { call: "create_board", id: "toolu_1", input: { title: "Crash board" } }, { result: "toolu_1", content: "[untrusted web data]\n{\"board\":{}}" }],
      hold: true,
    }));
    await run.stream.until((e) => e.type === "tool_result");

    // The MCP server's writes, as the routes record them for the live run.
    const made = await boards.POST(post("/api/boards", { title: "Crash board" }, withRun(run.runId)));
    const madeId = ((await made.json()) as { board: { id: string } }).board.id;
    for (const [id, title] of [[madeId, "Crash board renamed"], [keep.id, "Keep renamed"]] as const)
      expect((await board.PATCH(patch(`/api/boards/${id}`, { title }, withRun(run.runId)), { params: Promise.resolve({ id }) })).status).toBe(200);
    const live = agentGlobals().runs.get(run.runId)!;
    const recorded = JSON.parse(JSON.stringify(live.changes)) as Record<string, unknown>[], labels = [...live.changeLabels!];
    expect(recorded.length).toBe(3);

    // While the run is live in this process, recovery leaves it alone.
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [], skipped: [run.runId] });
    const journalPath = join(journalDir(), `${run.runId}.jsonl`), journalText = readFileSync(journalPath, "utf8");
    expect(statSync(journalPath).mode % 512).toBe(0o600);
    expect(journalText).not.toMatch(/PROMPT_MARKER_7|REPLY_MARKER_7|OTHER_CHAT_SECRET/);

    // Then the server stops between a fourth write's journal line and its COMMIT: the line is on disk, the write and
    // its commit mark rolled back, and nothing took the line back.
    let ghostId = "";
    expect(() => getStore(scope()).transaction(() => {
      ghostId = getStore(scope()).createBoard({ title: "Never committed" }).id;
      expect(recordRunChange(run.runId, JSON.parse(JSON.stringify(recorded[0]).replaceAll(madeId, ghostId)) as Record<string, unknown>, "Created board \"Never committed\"")).toBe(true);
      throw new Error("server stopped before COMMIT");
    })).toThrow("server stopped before COMMIT");
    expect([getStore(scope()).listBoards().some((b) => b.id === ghostId), readRunJournal(journalPath)!.changes.length]).toEqual([false, 4]);
    const otherBefore = agentStore(scope()).listMessages(other.id);

    restarted = crashAndRestart(dir);
    const orphan = readRunJournal(join(journalDir(), `${run.runId}.jsonl`))!.children;
    expect(orphan).toEqual([{ pid: expect.any(Number), start: recovery.processStartTime(orphan[0]!.pid) }]);
    // The identity recovery compares: proc:<boot>:<ticks> on Linux, ps-utc:<boot>:<lstart in UTC> on macOS.
    expect([alive(orphan[0]!.pid), orphan[0]!.start]).toEqual([true, expect.stringMatching(/^(proc|ps-utc):/)]);
    const report = recovery.recoverInterruptedRuns();
    expect(report).toEqual({ recovered: [run.runId], skipped: [], waiting: [], failed: [], stopped: 1 });
    await vi.waitFor(() => expect(alive(orphan[0]!.pid)).toBe(false), { timeout: 5000 });
    expect(journalFiles()).toEqual([]);

    const stored = receipts().listByRun(run.runId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: recovery.receiptIdFor(run.runId), scope: "library", undoneAt: null, summary: recovery.receiptSummary(labels, 3) });
    expect(stored[0]!.changes).toEqual(recorded);

    const msgs = await messagesOf(run.conversationId);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs[1]!.text).toContain("REPLY_MARKER_7");
    expect(msgs[1]!.events.map((e) => e.type)).toEqual(["start", "tool_call", "tool_result", "receipt", "error"]);
    expect(msgs[1]!.events.slice(-2)).toEqual([
      { type: "receipt", receiptId: stored[0]!.id, summary: stored[0]!.summary, undoable: true, changeCount: 3 },
      restartError,
    ]);
    expect(agentStore(scope()).listMessages(other.id)).toEqual(otherBefore);

    // A second recovery, or a late finish of the old run, changes nothing.
    const settled = agentStore(scope()).listMessages(run.conversationId);
    expect(recovery.recoverInterruptedRuns()).toEqual({ recovered: [], skipped: [], waiting: [], failed: [], stopped: 0 });
    expect([receipts().listByRun(run.runId).length, agentStore(scope()).listMessages(run.conversationId)]).toEqual([1, settled]);

    // Undo after the restart restores exactly what the run changed, once.
    const boardTitles = () => Object.fromEntries(getStore(scope()).listBoards().map((b) => [b.id, b.title]));
    expect([boardTitles()[madeId], boardTitles()[keep.id]]).toEqual(["Crash board renamed", "Keep renamed"]);
    const first = await undo.POST(post("/api/agent/undo", { receiptId: stored[0]!.id }));
    expect(first.status).toBe(200);
    expect([boardTitles()[madeId], boardTitles()[keep.id]]).toEqual([undefined, "Keep"]);
    expect(receipts().get(stored[0]!.id)?.undoneAt).not.toBeNull();
    await undo.POST(post("/api/agent/undo", { receiptId: stored[0]!.id })); // a repeat undo changes nothing
    expect([boardTitles()[madeId], boardTitles()[keep.id]]).toEqual([undefined, "Keep"]);

    // The next turn in that conversation is told its previous turn was cut off, and no second receipt appears.
    const next = await turn(scripted("continue", { answer: "Continued." }), run.conversationId);
    expect(next.last).toMatchObject({ type: "done", answer: "Continued." });
    const prompt = fakeLaunches().find((l) => l.runId === next.start.runId)!.stdin;
    expect(prompt).toContain("your previous turn in this conversation was interrupted before it finished");
    expect(prompt).not.toContain("cut off by the time limit");
    expect([receipts().listByRun(run.runId).length, journalFiles()]).toEqual([1, []]);
    expect((await messagesOf(run.conversationId)).map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    // The old process's run ended when its agent was stopped; it wrote only to the old database.
    expect((await run.stream.rest()).at(-1)).toMatchObject({ type: "error" });
  }, 60_000);

  it("crash before any reply: the restart adds one reply that says so, once", async () => {
    const run = await startHeld(scripted("just think", { hold: true }));
    await run.stream.until((e) => e.type === "tools");
    expect(agentStore(scope()).listMessages(run.conversationId).map((m) => m.role)).toEqual(["user"]);
    restarted = crashAndRestart(dir);
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [run.runId], stopped: 1 });
    recovery.recoverInterruptedRuns();
    const msgs = agentStore(scope()).listMessages(run.conversationId);
    expect(msgs.map((m) => [m.role, m.text, m.events])).toEqual([["user", expect.any(String), []], ["assistant", "", [restartError]]]);
    expect(receipts().listByRun(run.runId)).toEqual([]);
    await run.stream.rest();
  }, 30_000);

  it("a receipt that could not be stored at run end is stored on the next start, once, without a restart line", async () => {
    const recordSpy = vi.spyOn(ReceiptStore.prototype, "record").mockImplementationOnce(() => { throw new Error("disk full"); });
    process.env.STASH_CLAUDE_BIN = cli;
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: scripted("save it", { answer: "Saved." }), context: CTX }));
    const stream = ndjson(res), start = (await stream.until((e) => e.type === "start")) as Extract<ChatEvent, { type: "start" }>;
    hold(start.runId, stream);
    expect(recordRunChange(start.runId, { action: "create_board", boardId: "b_late" }, "Created board \"Late\"")).toBe(true);
    const events = await stream.rest();
    expect([events.at(-1)?.type, events.some((e) => e.type === "receipt"), recordSpy.mock.calls.length]).toEqual(["done", false, 1]);
    expect(recordRunChange(start.runId, { action: "too_late" })).toBe(false);
    expect(readRunJournal(join(journalDir(), `${start.runId}.jsonl`))).toMatchObject({ ended: true, changes: [{ change: { action: "create_board", boardId: "b_late" } }] });
    const before = agentStore(scope()).listMessages(start.conversationId)[1]!;

    restarted = crashAndRestart(dir);
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [start.runId], stopped: 0 });
    const [receipt] = receipts().listByRun(start.runId);
    expect(receipt).toMatchObject({ id: recovery.receiptIdFor(start.runId), summary: "Created board \"Late\"", changes: [{ action: "create_board", boardId: "b_late" }] });
    const after = agentStore(scope()).listMessages(start.conversationId)[1]!;
    expect(after.text).toBe(before.text);
    expect(after.events).toEqual([...before.events, { type: "receipt", receiptId: receipt!.id, summary: receipt!.summary, undoable: true, changeCount: 1 }]);
  }, 30_000);

  it("a normal run stores its receipt under the run's own id and leaves no journal", async () => {
    process.env.STASH_CLAUDE_BIN = cli;
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: scripted("do it", { answer: "Did it." }), context: CTX }));
    const stream = ndjson(res), start = (await stream.until((e) => e.type === "start")) as Extract<ChatEvent, { type: "start" }>;
    hold(start.runId, stream);
    recordRunChange(start.runId, { action: "create_board", boardId: "b_ok" }, "Created board \"Ok\"");
    // A write whose transaction rolled back without taking its change back: its commit mark rolled back too.
    expect(() => getStore(scope()).transaction(() => {
      expect(recordRunChange(start.runId, { action: "create_board", boardId: "b_rolled_back" }, "Created board \"Gone\"")).toBe(true);
      throw new Error("rolled back");
    })).toThrow("rolled back");
    const events = await stream.rest();
    expect(events.find((e) => e.type === "receipt")).toMatchObject({ receiptId: recovery.receiptIdFor(start.runId), changeCount: 1, undoable: true });
    expect(receipts().get(recovery.receiptIdFor(start.runId))).toMatchObject({ summary: "Created board \"Ok\"", changes: [{ action: "create_board", boardId: "b_ok" }] });
    expect([agentChangeMarks(getStore(scope()), start.runId).size, journalFiles().filter((n) => n.startsWith(start.runId))]).toEqual([0, []]);
  }, 30_000);

  it("leaves a journal whose writer is alive until it is gone, however long past its deadline, then recovers it; stops only the very process the run started", async () => {
    const owner = scope(), store = agentStore(owner), conversation = store.createConversation("library", "Elsewhere");
    const userMessage = store.appendMessage({ conversationId: conversation.id, role: "user", text: "hello", context: CTX });
    // The server process that wrote the journal (another server on the same database, still running); then its agent
    // CLIs: no start time and no run id on its command line; a start time that is not its own; its own start time (the
    // agy driver's case: the run id is not on its command line).
    const [writer, sleeper, reused, started] = [0, 1, 2, 3].map(() => spawn("sleep", ["30"], { detached: true, stdio: "ignore" }));
    const writerGone = new Promise((r) => writer!.once("exit", r));
    try {
      const runId = `r_${randomBytes(16).toString("hex")}`, deadlineAt = Date.now() - 1;
      const journal = openRunJournal(journalDir(), {
        store: recovery.storeName(), runId, boot: randomBytes(16).toString("hex"), pid: writer!.pid!, start: recovery.processStartTime(writer!.pid!),
        startedAt: new Date().toISOString(), deadlineAt, workspaceId: owner.workspaceId, userId: owner.userId, scope: "library",
        conversationId: conversation.id, userMessageId: userMessage.id,
      });
      // Its journal goes with it whatever happens below, so a failure here leaves nothing for the tests after it.
      onTestFinished(() => { for (const p of [journal.path, `${journal.path}.failed`, `${journal.path}.attempts`]) rmSync(p, { force: true }); });
      // The writer's start as this platform reads it: /proc on Linux, ps (in UTC) elsewhere.
      expect(readRunJournal(journal.path)?.header.start).toMatch(process.platform === "linux" ? /^proc:/ : /^ps-utc:/);
      journal.change({ action: "create_board", boardId: "b_elsewhere" }, "Created board \"Elsewhere\"");
      markAgentChange(getStore(owner), runId, 1);
      journal.child(sleeper!.pid!);
      journal.child(reused!.pid!, "proc:1");
      journal.child(started!.pid!, recovery.processStartTime(started!.pid!));
      // Before: past its deadline the journal was taken while its writer still ran, and could still change it.
      for (const now of [Date.now(), deadlineAt + 86_400_000]) {
        const early = recovery.recoverInterruptedRuns(now);
        expect([early.recovered, early.skipped, early.waiting, early.stopped]).toEqual([[], expect.arrayContaining([runId]), expect.arrayContaining([runId]), 0]);
      }
      expect([receipts().listByRun(runId), alive(started!.pid!)]).toEqual([[], true]);
      writer!.kill("SIGKILL"); await writerGone;
      expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [runId], failed: [], stopped: 1 });
      expect([alive(sleeper!.pid!), alive(reused!.pid!)]).toEqual([true, true]);
      await vi.waitFor(() => expect(alive(started!.pid!)).toBe(false), { timeout: 5000 });
      expect(store.listMessages(conversation.id).at(-1)?.events).toEqual([
        { type: "receipt", receiptId: recovery.receiptIdFor(runId), summary: "Created board \"Elsewhere\"", undoable: true, changeCount: 1 },
        restartError,
      ]);
    } finally { for (const p of [writer, sleeper, reused, started]) p!.kill("SIGKILL"); }
  });

  it("a writer pid that a later process took is not the writer: its journal is recovered at once; a writer that cannot be told apart waits", async () => {
    const owner = scope(), store = agentStore(owner), conversation = store.createConversation("library", "Reused");
    const userMessage = store.appendMessage({ conversationId: conversation.id, role: "user", text: "hello", context: CTX });
    const taker = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      const left = (start: string | null) => {
        const runId = `r_${randomBytes(16).toString("hex")}`;
        const journal = openRunJournal(journalDir(), {
          store: recovery.storeName(), runId, boot: randomBytes(16).toString("hex"), pid: taker.pid!, start, startedAt: new Date().toISOString(),
          deadlineAt: Date.now() + 600_000, workspaceId: owner.workspaceId, userId: owner.userId, scope: "library", conversationId: conversation.id,
          userMessageId: userMessage.id,
        });
        journal.change({ action: "create_board", boardId: `b_${runId.slice(2, 12)}` }, "Created board");
        markAgentChange(getStore(owner), runId, 1);
        journal.keep();
        return runId;
      };
      // The pid is in use, by a process that started at another time than the one that wrote the journal: its start as
      // this platform reads it, in the same boot, with its last digit changed (Linux's start tick, or the year on macOS).
      const live = recovery.processStartTime(taker.pid!)!;
      const other = live.replace(/(\d)(\D*)$/, (_, d: string, rest: string) => `${(Number(d) + 1) % 10}${rest}`);
      expect([live, other.length]).toEqual([expect.stringMatching(/^(proc|ps-utc):/), live.length]);
      expect(recovery.compareStarts(other, live)).toBe("other");
      const reusedPid = left(other), unknown = left(null);
      const report = recovery.recoverInterruptedRuns();
      expect([report.recovered, report.waiting]).toEqual([[reusedPid], expect.arrayContaining([unknown])]);
      expect([receipts().listByRun(reusedPid).length, receipts().listByRun(unknown).length]).toEqual([1, 0]);
      taker.kill("SIGKILL"); await new Promise((r) => taker.once("exit", r));
      expect(recovery.recoverInterruptedRuns().recovered).toEqual([unknown]);
    } finally { taker.kill("SIGKILL"); }
  });

  it("a reply the run finished stays finished when its journal outlived it, and a receipt already stored is not stored again", () => {
    const owner = scope(), store = agentStore(owner), conversation = store.createConversation("library", "Finished");
    const userMessage = store.appendMessage({ conversationId: conversation.id, role: "user", text: "make it", context: CTX });
    const runId = `r_${randomBytes(16).toString("hex")}`, receiptId = recovery.receiptIdFor(runId);
    const change = { action: "create_board", boardId: "b_finished" };
    // The run stored its receipt and its final reply, then the server died before the journal was removed.
    const receipt = receipts().record({ id: receiptId, runId, scope: "library", summary: "Created board \"Finished\"", changes: [change] });
    const receiptEvent = { type: "receipt", receiptId, summary: receipt.summary, undoable: true, changeCount: 1 } as const;
    // As the runner saves it: the run's start first, so recovery knows the reply as this run's own.
    const done: ChatEvent[] = [
      { type: "start", conversationId: conversation.id, runId, model: "claude-opus-5-5" },
      { type: "tool_call", callId: "t1", name: "create_board", input: {} }, { type: "tool_result", callId: "t1", name: "create_board", ok: true, summary: "done", error: null }, receiptEvent,
    ];
    const reply = store.appendMessage({ conversationId: conversation.id, role: "assistant", text: "Made it.", events: done, context: null });
    const journal = openRunJournal(journalDir(), {
      store: recovery.storeName(), runId, boot: randomBytes(16).toString("hex"), pid: 2 ** 22 + 5, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 60_000,
      workspaceId: owner.workspaceId, userId: owner.userId, scope: "library", conversationId: conversation.id, userMessageId: userMessage.id,
    });
    journal.reply(reply.id); journal.change(change, "Created board \"Finished\""); journal.receipt(receiptId, 1);
    const record = vi.spyOn(ReceiptStore.prototype, "record");
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [runId], failed: [] });
    expect(record).not.toHaveBeenCalled();
    expect(receipts().listByRun(runId).map((r) => r.id)).toEqual([receiptId]);
    expect(store.listMessages(conversation.id).at(-1)).toMatchObject({ id: reply.id, text: "Made it.", events: done });
    expect(existsSync(journal.path)).toBe(false);
    journal.discard();

    // Same crash, but the receipt was not stored yet and the reply was only saved mid-run: one receipt, restart line.
    const runId2 = `r_${randomBytes(16).toString("hex")}`;
    const start2: ChatEvent = { type: "start", conversationId: conversation.id, runId: runId2, model: "claude-opus-5-5" };
    const mid = store.appendMessage({ conversationId: conversation.id, role: "assistant", text: "Working", events: [start2, { type: "error", code: "agent_error", message: recovery.INTERRUPTED_MESSAGE }], context: null });
    const j2 = openRunJournal(journalDir(), {
      store: recovery.storeName(), runId: runId2, boot: randomBytes(16).toString("hex"), pid: 2 ** 22 + 5, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 60_000,
      workspaceId: owner.workspaceId, userId: owner.userId, scope: "library", conversationId: conversation.id, userMessageId: userMessage.id,
    });
    j2.reply(mid.id); j2.change(change, "Created board \"Finished\""); markAgentChange(getStore(owner), runId2, 1);
    expect(recovery.recoverInterruptedRuns()).toMatchObject({ recovered: [runId2] });
    expect(record).toHaveBeenCalledTimes(1);
    expect(store.listMessages(conversation.id).at(-1)?.events).toEqual([
      start2, { type: "receipt", receiptId: recovery.receiptIdFor(runId2), summary: "Created board \"Finished\"", undoable: true, changeCount: 1 }, restartError,
    ]);
    j2.discard();
  });

  it("retries a journal that fails to recover, then sets it aside after three attempts", () => {
    const owner = scope(), store = agentStore(owner), conversation = store.createConversation("library", "Broken");
    const userMessage = store.appendMessage({ conversationId: conversation.id, role: "user", text: "hi", context: CTX });
    const runId = `r_${randomBytes(16).toString("hex")}`;
    // A scope longer than a receipt allows: the receipt can never be stored.
    const journal = openRunJournal(journalDir(), {
      store: recovery.storeName(), runId, boot: randomBytes(16).toString("hex"), pid: process.pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 60_000,
      workspaceId: owner.workspaceId, userId: owner.userId, scope: `canvas:${"x".repeat(150)}`, conversationId: conversation.id, userMessageId: userMessage.id,
    });
    journal.change({ action: "create_board", boardId: "b_never" });
    markAgentChange(getStore(owner), runId, 1);
    journal.keep();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect([1, 2, 3].map(() => recovery.recoverInterruptedRuns().failed)).toEqual([[runId], [runId], [runId]]);
    expect(recovery.recoverInterruptedRuns().failed).toEqual([]);
    expect([existsSync(`${journal.path}.failed`), existsSync(journal.path), store.listMessages(conversation.id).length]).toEqual([true, false, 1]);
    expect(warn.mock.calls.map((c) => c.join(" "))).toEqual([
      "[agent] run recovery failed; retried on the next start", "[agent] run recovery failed; retried on the next start", "[agent] run recovery failed; journal set aside",
    ]);
  });

  it("a pass that cannot finish is run again by a later chat, at most once a minute, until one finishes; never fails a chat", async () => {
    const owner = scope(), store = agentStore(owner), conversation = store.createConversation("library", "Later");
    const userMessage = store.appendMessage({ conversationId: conversation.id, role: "user", text: "hi", context: CTX });
    const leftBy = (pid: number, deadlineAt: number, start: string | null = null) => {
      const runId = `r_${randomBytes(16).toString("hex")}`;
      const j = openRunJournal(journalDir(), {
        store: recovery.storeName(), runId, boot: randomBytes(16).toString("hex"), pid, start, startedAt: new Date().toISOString(), deadlineAt,
        workspaceId: owner.workspaceId, userId: owner.userId, scope: "library", conversationId: conversation.id, userMessageId: userMessage.id,
      });
      j.change({ action: "create_board", boardId: `b_${runId.slice(2, 12)}` }, "Created board");
      markAgentChange(getStore(owner), runId, 1);
      j.keep();
      return runId;
    };
    const recovered = (runId: string) => receipts().listByRun(runId).length;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined), t = Date.now();
    // One run's server is gone; the other's still runs (a server stopping slowly), past the run's deadline.
    const server = spawn("sleep", ["30"], { detached: true, stdio: "ignore" }), serverGone = new Promise((r) => server.once("exit", r));
    onTestFinished(() => { server.kill("SIGKILL"); });
    const gone = leftBy(2 ** 22 + 9, t + 600_000), draining = leftBy(server.pid!, t + 120_000, recovery.processStartTime(server.pid!));
    delete agentGlobals().runsRecovered;
    // At start the journal folder is unusable: the pass fails, and chats within the next minute do not run it again.
    chmodSync(journalDir(), 0o755);
    try {
      expect(() => recovery.recoverInterruptedRuns()).toThrow(/unsafe/);
      recovery.ensureRunsRecovered(t); recovery.ensureRunsRecovered(t + 59_999);
    } finally { chmodSync(journalDir(), 0o700); }
    expect([warn.mock.calls.map((c) => c.join(" ")), recovered(gone), agentGlobals().runsRecovered]).toEqual([["[agent] run recovery deferred"], 0, t + 60_000]);
    // A chat a minute on runs it: the gone run is recovered; the draining one still looks live, so the pass is not done.
    recovery.ensureRunsRecovered(t + 60_000);
    expect([recovered(gone), recovered(draining), agentGlobals().runsRecovered]).toEqual([1, 0, t + 120_000]);
    // Its deadline changes nothing while its server still runs: that server can still change the journal.
    recovery.ensureRunsRecovered(t + 120_000);
    expect([recovered(draining), agentGlobals().runsRecovered]).toEqual([0, t + 180_000]);
    // Once that server is gone a later chat recovers it, and the pass is done: a journal left after that waits for the
    // next start.
    server.kill("SIGKILL"); await serverGone;
    recovery.ensureRunsRecovered(t + 180_000);
    expect([recovered(draining), agentGlobals().runsRecovered]).toEqual([1, true]);
    const late = leftBy(2 ** 22 + 9, t + 600_000);
    recovery.ensureRunsRecovered(t + 900_000);
    expect(recovered(late)).toBe(0);
    expect(recovery.recoverInterruptedRuns(t + 900_000).recovered).toEqual([late]);
  });
});
