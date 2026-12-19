/**
 * Recovery of agent runs that a server stop interrupted.
 *
 * While a run is live, ./journal.ts keeps its progress on disk. On the next start (the first chat after it, or the
 * startup hook) every journal left by an earlier process is finished here, once:
 *   1. the run's agent CLI, if it outlived the server, is stopped, so it cannot keep writing outside any receipt;
 *   2. the changes it recorded become its receipt, under an id derived from the run id, so it is never stored twice;
 *   3. its reply in its own conversation gets that receipt and a line saying the reply was cut off by the restart.
 * Nothing the agent did is run again, and recovery reads and writes only the run's own conversation.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AgentStore, assertOutsideDataHome, defaultStorePath, getStore, ReceiptStore, setPendingAgentChanges } from "@stash/data";
import type { AgentReceipt, ChatEvent, ChatMessage } from "@stash/schema";
import { agentGlobals } from "../state";
import { record } from "../telemetry";
import {
  listRunJournals, noteRecoveryAttempt, openRunJournal, readRunJournal, removeJournal, scanJournalChanges, setJournalAside,
  type JournalHeaderInput, type JournalState, type RunJournal,
} from "./journal";

export type { RunJournal } from "./journal";

/** The placeholder a live reply carries until the run ends; a reply that still has it at the end was cut off. */
export const INTERRUPTED_MESSAGE = "The reply was interrupted.";
export const RESTART_MESSAGE = "The reply was interrupted when Stash House restarted. The work it saved so far is kept.";
/** Failed recovery attempts before a journal is set aside instead of retried on every start. */
export const MAX_RECOVERY_ATTEMPTS = 3;

type ErrorEvent = Extract<ChatEvent, { type: "error" }>;
type ReceiptEvent = Extract<ChatEvent, { type: "receipt" }>;
const BOOT = Symbol.for("stash.agent-boot");
const warn = (what: string) => console.warn(`[agent] ${what}`);

/** A random id for this server process. A journal written under another one belongs to an earlier process. */
export function bootId(): string {
  const g = globalThis as typeof globalThis & { [BOOT]?: string };
  return (g[BOOT] ??= randomBytes(16).toString("hex"));
}

/** Next to the store database and outside the read-only data home, like the run credential folder. */
export const journalRoot = (): string => assertOutsideDataHome(join(/*turbopackIgnore: true*/ dirname(defaultStorePath()), "agent-run-journal"), "agent run journal");

/** The run's one receipt id. The same run always gets the same id, so a receipt can be stored only once. */
export const receiptIdFor = (runId: string): string => `rc_${createHash("sha256").update(`stash.agent-receipt:${runId}`).digest("hex").slice(0, 32)}`;

export function receiptSummary(labels: readonly string[], changeCount: number): string {
  const unique = [...new Set(labels)];
  return (
    unique.length
      ? unique.slice(0, 4).join(", ") + (unique.length > 4 ? ` (+${unique.length - 4} more)` : "")
      : `${changeCount} workspace ${changeCount === 1 ? "change" : "changes"}`
  ).slice(0, 1000);
}

/**
 * Opens the run's journal. Null when it cannot be opened: the run still answers, but recordRunChange refuses its
 * changes, so routes do not commit writes that a crash would leave without a receipt.
 */
export function openJournalFor(run: Omit<JournalHeaderInput, "boot" | "pid">): RunJournal | null {
  try { return openRunJournal(journalRoot(), { ...run, boot: bootId(), pid: process.pid }, warn); }
  catch { warn("run journal unavailable"); return null; }
}

const isErrorWith = (e: ChatEvent, message: string): e is ErrorEvent => e.type === "error" && e.code === "agent_error" && e.message === message;
/**
 * Every change an agent run recorded that is not (yet) in a stored receipt: the changes live runs hold, and every
 * change line in the journal folder, pending or set aside, retracted ones included. For the upload sweep, which must
 * keep the media they name. With a workspace id, journals of other workspaces are left out (a journal whose header
 * cannot be read counts for every workspace). Throws when the journal folder cannot be read safely: skip the sweep.
 */
export function pendingRunChanges(workspaceId?: string): Array<Record<string, unknown>> {
  const live = [...agentGlobals().runs.values()]
    .filter((run) => workspaceId === undefined || run.storeScope.workspaceId === workspaceId)
    .flatMap((run) => run.changes ?? []);
  return [...live, ...scanJournalChanges(journalRoot(), workspaceId)];
}

/**
 * Tells the upload sweep and upload deletes about pendingRunChanges, so media that a recorded but not yet stored change
 * names is kept. ensureRunsRecovered calls it; call it (or ensureRunsRecovered) at server start, before serving.
 */
export function registerPendingRunChanges(): void {
  setPendingAgentChanges((workspaceId) => pendingRunChanges(workspaceId));
}

/** A reply that ended while its run was cut off: the run stopped before it could finish the reply. */
export const wasCutOff = (m: Pick<ChatMessage, "role" | "events">): boolean =>
  m.role === "assistant" && m.events.some((e) => isErrorWith(e, INTERRUPTED_MESSAGE) || isErrorWith(e, RESTART_MESSAGE));

export interface RecoveryReport { recovered: string[]; skipped: string[]; failed: string[]; stopped: number }

/** Runs recovery once per server process. Never throws: a failure leaves the journals for the next start. */
export function ensureRunsRecovered(): void {
  registerPendingRunChanges();
  const g = agentGlobals();
  if (g.runsRecovered) return;
  g.runsRecovered = true;
  try { recoverInterruptedRuns(); } catch { warn("run recovery deferred"); }
}

export function recoverInterruptedRuns(now = Date.now()): RecoveryReport {
  const report: RecoveryReport = { recovered: [], skipped: [], failed: [], stopped: 0 };
  for (const path of listRunJournals(journalRoot())) {
    let state: JournalState | null;
    try { state = readRunJournal(path); } catch { state = null; }
    if (!state) { try { setJournalAside(path); } catch { /* gone */ } warn("run journal unreadable; set aside"); continue; }
    const h = state.header;
    if (!abandoned(state, now)) { report.skipped.push(h.runId); continue; }
    try {
      report.stopped += stopOrphanedAgent(h.runId, state.children);
      finishRun(state);
      removeJournal(path);
      record((l) => l.finish(h.runId, "error"), h.workspaceId);
      report.recovered.push(h.runId);
    } catch {
      report.failed.push(h.runId);
      try {
        if (state.attempts + 1 >= MAX_RECOVERY_ATTEMPTS) { setJournalAside(path); warn("run recovery failed; journal set aside"); }
        else { noteRecoveryAttempt(path); warn("run recovery failed; retried on the next start"); }
      } catch { warn("run recovery failed"); }
    }
  }
  return report;
}

/** Written by an earlier process that is gone, or by any process past the run's hard deadline. */
function abandoned(state: JournalState, now: number): boolean {
  const h = state.header;
  if (h.boot === bootId() || agentGlobals().runs.has(h.runId)) return false;
  if (h.pid === process.pid || now >= h.deadlineAt) return true;
  return !processAlive(h.pid);
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

function commandLine(pid: number): string | null {
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "); } catch { /* not Linux, or gone */ }
  try {
    const ps = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    return ps.status === 0 && ps.stdout.trim() ? ps.stdout : null;
  } catch { return null; }
}

/**
 * Stops an agent CLI process group that outlived its server. The group leader must still carry this run's id on its
 * command line (the drivers pass it in the MCP settings), so a reused process id is never touched.
 */
export function stopOrphanedAgent(runId: string, pids: readonly number[]): number {
  let stopped = 0;
  for (const pid of new Set(pids)) {
    if (pid <= 1 || pid === process.pid) continue;
    try { process.kill(-pid, 0); } catch { continue; }
    if (!commandLine(pid)?.includes(runId)) { warn("orphaned agent not confirmed; left running"); continue; }
    try { process.kill(-pid, "SIGKILL"); stopped++; } catch { /* gone */ }
  }
  return stopped;
}

/** Stores the run's receipt and settles its reply, in one transaction on the run's own store. */
function finishRun(state: JournalState): void {
  const h = state.header, store = getStore({ workspaceId: h.workspaceId, userId: h.userId });
  const receipts = new ReceiptStore(store), agent = new AgentStore(store), receiptId = receiptIdFor(h.runId);
  store.transaction(() => {
    let receipt: AgentReceipt | null = receipts.get(receiptId);
    if (!receipt && state.changes.length) {
      const labels = state.changes.flatMap((c) => (c.label ? [c.label] : []));
      receipt = receipts.record({ id: receiptId, runId: h.runId, scope: h.scope, summary: receiptSummary(labels, state.changes.length), changes: state.changes.map((c) => c.change) });
    }
    settleReply(agent, state, receipt);
  });
}

function settleReply(agent: AgentStore, state: JournalState, receipt: AgentReceipt | null): void {
  const h = state.header;
  if (!agent.getConversation(h.conversationId)) return;
  const messages = agent.listMessages(h.conversationId);
  const receiptEvent: ReceiptEvent | null = receipt
    ? { type: "receipt", receiptId: receipt.id, summary: receipt.summary, undoable: receipt.undoneAt === null, changeCount: receipt.changes.length }
    : null;
  if (state.replyId) {
    const reply = messages.find((m) => m.id === state.replyId && m.role === "assistant");
    // A reply the user deleted stays deleted; the receipt is still there for undo.
    if (reply) update(agent, h.conversationId, reply, settledEvents(reply.events, receiptEvent, state.ended));
    return;
  }
  const at = messages.findIndex((m) => m.id === h.userMessageId);
  if (at < 0) return;
  const next = messages[at + 1];
  if (!next) agent.appendMessage({ conversationId: h.conversationId, role: "assistant", text: "", events: settledEvents([], receiptEvent, false), context: null });
  else if (next.role === "assistant" && next.events.some((e) => isErrorWith(e, RESTART_MESSAGE))) update(agent, h.conversationId, next, settledEvents(next.events, receiptEvent, true));
  // Otherwise the conversation went on without this run's reply: it is left as it is.
}

function update(agent: AgentStore, conversationId: string, reply: ChatMessage, events: ChatEvent[]): void {
  if (JSON.stringify(events) !== JSON.stringify(reply.events)) agent.updateReply(conversationId, reply.id, reply.text, events);
}

/**
 * The reply's events with the receipt and, unless the run had already ended, the restart line. The receipt goes before
 * a closing error, as a run that ends normally stores it. Applying it twice changes nothing.
 */
export function settledEvents(events: readonly ChatEvent[], receipt: ReceiptEvent | null, ended: boolean): ChatEvent[] {
  const out = [...events];
  const terminal = (e: ChatEvent | undefined) => !!e && e.type === "error" && !isErrorWith(e, INTERRUPTED_MESSAGE);
  if (!ended && !terminal(out.at(-1))) {
    while (out.length && isErrorWith(out.at(-1)!, INTERRUPTED_MESSAGE)) out.pop();
    out.push({ type: "error", code: "agent_error", message: RESTART_MESSAGE });
  }
  if (receipt && !out.some((e) => e.type === "receipt" && e.receiptId === receipt.receiptId)) {
    if (out.at(-1)?.type === "error") out.splice(out.length - 1, 0, receipt); else out.push(receipt);
  }
  return out;
}
