import { agentChangeMarks, AgentStore, getStore, markAgentChange, unmarkAgentChange } from "@stash/data";
import type { ChatEvent, RunContext, StoreScope } from "@stash/schema";
import type { RetractOutcome, RunJournal } from "./recovery/journal";

export interface AttachmentDelivery { positions: number[]; hashes: string[] }
export interface LiveRun {
  runId: string; scope: string; agentName: string; conversationId: string; readonly replyId?: string; storeScope: StoreScope;
  allowGeneration: boolean; maxGenerations: number; generations: number; sourceItemIds: Set<string>;
  fenceFrameId?: string; resumeSession?: string; selectedNodeIds?: readonly string[]; siteSourceItemIds?: Set<string>;
  localItemIds?: Set<string>; refreshSources?: () => Promise<void>; siteReads?: Map<string, { makeId: string; rev: number }>; canvasSiteReads?: boolean;
  seat?: { loopId: string; seat: number; round: number }; canvasSnap?: import("./awareness").CanvasSnap | null;
  views?: number; /** Looks given back because rendering failed. */ freeLooks?: number; tools?: ReadonlySet<string>; closed?: boolean;
  /**
   * Images the user attached to this message, by position (1-based in tools). Handles stay server-side. `deliveries`
   * holds one record per successful view call, under the one-use token that call returned: the positions it returned
   * and the sha256 of each image's bytes. `views` counts attachment view calls (outside the item budget).
   */
  attachments?: { handles: readonly string[]; deliveries: Map<string, AttachmentDelivery>; views: number }; ended?: AbortController; shutdown?: () => void;
  changes?: Array<Record<string, unknown>>; changeLabels?: string[];
  /**
   * Each held change's journal line number and whether it added a label, in step with `changes`. Kept on the run (which
   * lives on globalThis), not in module state, so a second copy of this module sees it too.
   */
  changeMeta?: Array<{ change: Record<string, unknown>; n: number; labelled: boolean; pending?: true; keep?: true; confirmed?: true }>;
  /** The last change number given out on a run without a journal (a journal numbers its own lines). */
  changeSeq?: number;
  /**
   * On-disk progress of this run (./recovery), so its receipt and reply survive a server crash. The runner sets it on
   * every run it starts: null when the journal could not be opened. Runs made without it (tests) record in memory.
   */
  journal?: RunJournal | null;
  push(event: ChatEvent): void; request?(): () => void;
}
export interface LoopReservation {
  loopId: string; storeScope: StoreScope; stop(): void;
  lock: { acquire(holder: string): Promise<string | null>; release(holder: string, lease: string): boolean };
}
interface AgentGlobals {
  runs: Map<string, LiveRun>; loops: Map<string, LoopReservation>; settling: Map<string, { scope: string; frameId: string }>;
  busy: Set<string>; jobs: Map<string, Promise<void>>; starting: number; recovered: boolean; shuttingDown?: boolean;
  /** Runs that are not chat's (Motion Studio) and must also stop before the server drains. */
  onExit?: Set<() => void>;
  /**
   * Interrupted runs of earlier server processes: true once a recovery pass finished (./recovery); a time when a pass
   * could not finish and a later chat may run it again.
   */
  runsRecovered?: boolean | number;
}

const KEY = Symbol.for("stash.agent-layer");
export function agentGlobals(): AgentGlobals {
  const g = globalThis as typeof globalThis & { [KEY]?: AgentGlobals };
  const globals = (g[KEY] ??= { runs: new Map(), settling: new Map(), loops: new Map(), busy: new Set(), jobs: new Map(), starting: 0, recovered: false });
  globals.settling ??= new Map(); globals.loops ??= new Map();
  return globals;
}

export class AsyncQueue<T> implements AsyncIterableIterator<T> {
  private items: T[] = [];
  private waiting: ((r: IteratorResult<T>) => void) | null = null;
  private ended = false;
  constructor(private readonly onReturn?: () => void) {}
  push(item: T) {
    if (this.ended) return;
    if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: item, done: false }); } else this.items.push(item);
  }
  end() {
    this.ended = true;
    if (this.waiting && !this.items.length) { const w = this.waiting; this.waiting = null; w({ value: undefined, done: true }); }
  }
  next(): Promise<IteratorResult<T>> {
    if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
    if (this.ended) return Promise.resolve({ value: undefined, done: true });
    return new Promise((r) => (this.waiting = r));
  }
  return(): Promise<IteratorResult<T>> { this.onReturn?.(); this.items = []; this.end(); return Promise.resolve({ value: undefined, done: true }); }
  [Symbol.asyncIterator]() { return this; }
}

export const MAX_RUN_CHANGES = 500;
/** Why a run cannot take a change: no live run with that id, 500 changes held (or the journal full), no usable journal. */
export type RunChangeRefusal = "no-run" | "full" | "journal-unavailable";

const journalUnusable = (run: LiveRun) => run.journal === null || run.journal?.failed === true;

/**
 * Whether the run named by `runId` would refuse a change now, without writing anything. Null: recordRunChange in the
 * same synchronous turn records it, unless the journal write itself fails then or the change is not JSON.
 */
export function runChangeRefusal(runId: string | null | undefined): RunChangeRefusal | null {
  const run = liveRun(runId ?? undefined);
  if (!run) return "no-run";
  if ((run.changes?.length ?? 0) >= MAX_RUN_CHANGES) return "full";
  if (journalUnusable(run)) return "journal-unavailable";
  if (run.journal && run.journal.room <= 0) return "full";
  return null;
}

/**
 * Adds a change to the live run's receipt. Call it before the write commits (inside the store transaction) and do not
 * commit when it returns false. True: the change is in the run's receipt, its journal line is written to the file and
 * its commit mark is written on the run's store, inside the caller's open transaction, so the mark commits or rolls
 * back with the write. A crash from now on cannot lose a change that committed, and the receipt (live or recovered)
 * holds only changes whose mark committed. False: nothing was kept, in memory, in the journal or as a mark, because
 * runChangeRefusal refuses, the change is not JSON, it does not fit in the journal, the journal write failed (the
 * journal then refuses every later change of the run) or the mark could not be written.
 */
export function recordRunChange(runId: string | null | undefined, change: Record<string, unknown>, label?: string): boolean {
  return keepChange(runId, change, label, true) !== null;
}

/**
 * Two steps, for a write that does not commit in a store transaction (a canvas change goes through the sync server):
 * the change is recorded before the write and counts only once there is proof that this run's write happened.
 *
 * prepareRunChange records the change before the write: its journal line is on disk (so what undo needs, and the media
 * it names, survive a crash), but it has no commit mark, so no receipt holds it, live or recovered, until
 * confirmRunChange. Returns the change's number for confirmRunChange and cancelRunChange, or null when nothing was kept
 * (runChangeRefusal says why, as for recordRunChange). A write that does not happen after all (refused, nothing left to
 * change, a lost answer, a crash) leaves a prepared change that is never counted.
 *
 * With `keepUnconfirmed`, a change the run ends without confirming (and without cancelling) still goes on the receipt,
 * live or recovered, exactly as prepared: for a change that carries its own proof (a canvas removal names the Yjs
 * clocks only its own write reaches), which the receipt's reader checks before it acts on it. Nothing here decides
 * whether such a write happened. Such a change gets its commit mark now, with its line, and counts only while the
 * mark is there: a cancel takes the mark off first, so the cancel holds even if its retract line is later lost from
 * the file. Call it outside a store transaction: a mark that rolls back with one leaves the change on no receipt.
 * Null too when that mark cannot be written.
 */
export function prepareRunChange(runId: string | null | undefined, change: Record<string, unknown>, label?: string, opts: { keepUnconfirmed?: boolean } = {}): number | null {
  return keepChange(runId, change, label, false, opts.keepUnconfirmed === true);
}

/**
 * Counts prepared change `n` on the run's receipt: writes its commit mark. Call it only with proof that this run's own
 * write happened (it changed exactly what the change records). True when the change counts now, or already did (a
 * repeated confirm, after a lost answer, changes nothing). False when the run is no longer live, holds no change `n`,
 * its journal failed (it takes no more changes, as for recordRunChange; runChangeRefusal then says
 * "journal-unavailable"), or the mark could not be written: the change then stays off every receipt. A journal that
 * failed may have been set aside, where recovery never reads it, or may not hold the change's line safely on disk: a
 * mark written then would count the change on the live receipt but on no recovered one, or, without its line, hold the
 * whole run back from recovery.
 *
 * Inside a caller's store transaction the mark is part of it. When that transaction rolls back, the change waits for
 * its confirm again (awaitsConfirm): a later confirm writes the mark again, and until then it counts on no receipt and
 * can still be cancelled. False too when the store cannot say whether an earlier confirm's mark is still there.
 */
export function confirmRunChange(runId: string | null | undefined, n: number): boolean {
  const run = liveRun(runId ?? undefined), entry = run?.changeMeta?.find((e) => e.n === n);
  if (!run || !entry) return false;
  const waits = awaitsConfirm(run, entry);
  if (waits !== true) return waits === false;
  if (run.journal) {
    if (run.journal.failed) return false;
    try { markAgentChange(getStore(run.storeScope), run.runId, n); } catch { return false; }
    entry.confirmed = true;
  }
  delete entry.pending;
  return true;
}

/** Prepared change `n` of the live run while it waits for confirmRunChange (the very object recorded), else null. */
export function preparedRunChange(runId: string | null | undefined, n: number): Record<string, unknown> | null {
  const run = liveRun(runId ?? undefined), entry = run?.changeMeta?.find((e) => e.n === n);
  return run && entry && awaitsConfirm(run, entry) === true ? entry.change : null;
}

/**
 * Whether a held change still waits for confirmRunChange: it was prepared and never confirmed, or its confirm's
 * commit mark is gone (the caller's transaction that wrote it rolled back), so no receipt counts it. Null when the
 * store cannot say whether that mark is there.
 */
function awaitsConfirm(run: LiveRun, entry: NonNullable<LiveRun["changeMeta"]>[number]): boolean | null {
  if (entry.pending) return true;
  if (!entry.confirmed || !run.journal) return false;
  try { return !agentChangeMarks(getStore(run.storeScope), run.runId).has(entry.n); } catch { return null; }
}

/**
 * What cancelRunChangeOutcome did with prepared change n, so a caller can say exactly that:
 * - "cancelled": taken back for good, here and for recovery.
 * - "kept": it stays, here and on disk, exactly as before: the take-back reached nothing (the journal could be neither
 *   written, cut back nor set aside; or, for a kept change, the store could not certainly take its commit mark off,
 *   being busy, say, or inside a transaction), and a change recovery would count (a kept one, or one that may hold a
 *   commit mark) then stays counted on both receipts, which agree. A later cancel may still work.
 * - "uncertain": taken off here, and a restart does not count it either: it reads what the OS holds, the retract (or,
 *   when that was cut off mid-line, it replays none of the run's changes). But that could not be flushed to disk, so a
 *   power loss before the OS wrote it out could still bring it back on a recovered receipt. Cancelling again cannot
 *   change that (RetractOutcome "uncertain").
 * - "none": the run is no longer live, or it holds no unconfirmed change n.
 */
export type CancelOutcome = "cancelled" | "kept" | "uncertain" | "none";

/**
 * Takes back prepared change `n` that was not confirmed (its write did not happen), and says how (CancelOutcome).
 */
export function cancelRunChangeOutcome(runId: string | null | undefined, n: number): CancelOutcome {
  const run = liveRun(runId ?? undefined), meta = run?.changeMeta;
  const m = run && meta ? meta.findIndex((e) => e.n === n && awaitsConfirm(run, e) === true) : -1;
  if (!run || !meta || m < 0) return "none";
  const taken = takeBack(run, m);
  return taken === "done" ? "cancelled" : taken;
}

/**
 * cancelRunChangeOutcome as a yes or no: true when change `n` is off the live run ("cancelled" or "uncertain"), false
 * when it is still there ("kept") or there was none. Ask cancelRunChangeOutcome to tell those apart.
 */
export function cancelRunChange(runId: string | null | undefined, n: number): boolean {
  const outcome = cancelRunChangeOutcome(runId, n);
  return outcome === "cancelled" || outcome === "uncertain";
}

/**
 * Takes the run's held change at `m` (in changeMeta, kept in step with changes and labels) back. Its commit mark goes
 * first (the write it stands for did not happen), so recovery cannot count it by its mark whatever becomes of the
 * journal's retract line; then the journal, and only then this run: when the journal says "kept" nothing is touched
 * here, so the live receipt keeps what a recovered one would.
 */
function takeBack(run: LiveRun, m: number): RetractOutcome {
  const meta = run.changeMeta!, entry = meta[m]!;
  let taken: RetractOutcome = "done";
  if (run.journal) {
    // From journal version 4 a kept change counts on a recovered receipt by its mark alone, so its cancel holds only
    // once the mark is certainly off: a retract line is no proof of it, since a line lost exactly at a line boundary
    // cannot be seen in the file. Inside a store transaction (or when the store cannot say whether one is open) the
    // mark's removal could still roll back, so nothing is touched, store or journal; and when the store cannot take
    // the mark off (busy, say), nothing is written. Either way the change stays: both receipts count it, and a later
    // cancel outside a transaction, with the store working, can hold.
    if (entry.keep && inTransaction(run) !== false) return "kept";
    const off = unmark(run, entry.n);
    if (entry.keep && off !== "off") return "kept";
    const marked = off !== "off";
    taken = run.journal.retract(entry.n, entry.keep === true || marked, marked);
    // A kept change was marked when it was prepared, and from journal version 4 counts on a recovered receipt only while
    // that mark is there: with it off, the cancel holds even if its retract line is later lost from the file. When
    // nothing reached the journal ("kept") the mark goes back on, so a recovered receipt still counts the change as this
    // run does. If it cannot, the take-back stands on the store alone, and the change comes off here too.
    if (taken === "kept" && entry.keep && !marked) {
      try { markAgentChange(getStore(run.storeScope), run.runId, entry.n); } catch { taken = "done"; }
    }
  }
  if (taken === "kept") return taken;
  meta.splice(m, 1);
  run.changes?.splice(m, 1);
  if (entry.labelled && run.changeLabels) run.changeLabels.splice(meta.slice(0, m).filter((e) => e.labelled).length, 1);
  return taken;
}

function keepChange(runId: string | null | undefined, change: Record<string, unknown>, label: string | undefined, commit: boolean, keep = false): number | null {
  if (runChangeRefusal(runId) !== null) return null;
  const run = liveRun(runId ?? undefined)!;
  const trimmed = label?.trim() || undefined;
  const meta = run.changeMeta ?? [];
  let n: number;
  if (run.journal) {
    const wrote = run.journal.change(change, trimmed, keep);
    if (typeof wrote !== "number") return null;
    n = wrote;
    if (commit || keep) {
      // The caller does not commit (or, for a kept change, does not write) after this refusal, so a mark written in its
      // transaction rolls back with it. The retract keeps the line off any receipt even when the store cannot say
      // whether the mark is there.
      try { markAgentChange(getStore(run.storeScope), run.runId, n); }
      catch { const marked = !unmarked(run, n, true); run.journal.retract(n, marked, marked); return null; }
    }
  } else {
    if (!isJson(change)) return null;
    n = run.changeSeq = (run.changeSeq ?? meta.at(-1)?.n ?? 0) + 1;
  }
  (run.changes ??= []).push(change);
  if (trimmed) (run.changeLabels ??= []).push(trimmed);
  meta.push({ change, n, labelled: !!trimmed, ...(commit ? {} : { pending: true as const }), ...(keep ? { keep: true as const } : {}) });
  run.changeMeta = meta;
  return n;
}

/**
 * Takes back a change recordRunChange accepted, when the write it stands for did not commit after all (the store
 * transaction threw, or a canvas write was refused for certain). `change` is the same object that was recorded; the
 * latest record of it is taken back. True when it is off the live run, as cancelRunChange. False when the run has
 * ended (the change stays in its receipt), holds no such change, or the take-back reached nothing while recovery would
 * still count the change ("kept" in CancelOutcome): it then stays here too, so the live receipt and a recovered one agree.
 */
export function retractRunChange(runId: string | null | undefined, change: Record<string, unknown>): boolean {
  const run = liveRun(runId ?? undefined), meta = run?.changeMeta;
  if (!run || !meta || !run.changes) return false;
  const m = meta.findLastIndex((e) => e.change === change);
  if (m < 0 || run.changes[m] !== change) return false;
  return takeBack(run, m) !== "kept";
}

/**
 * Takes change n's commit mark off the run's store, for a change whose write did not happen. True when the store
 * certainly holds no mark for it now (there was none, or it was taken off, outside any transaction); false when the
 * store cannot say or could not take it off, so recovery may still count it by its mark. Reads first, so a change with
 * no mark (the usual case) writes nothing. Inside a transaction (the caller's, whoever opened it) the removal is part
 * of it and the transaction may still roll back, bringing a mark back: then it is false too, so the take-back goes
 * through the journal (a retract line, or the file set aside), never by the mark alone, and the live and recovered
 * receipts agree whichever way the transaction ends. `fresh`: change n was numbered in the caller's open transaction,
 * so any mark for it was written in that transaction too, and no rollback can bring one back.
 */
function unmarked(run: LiveRun, n: number, fresh = false): boolean {
  return unmark(run, n, fresh) === "off";
}
/** Whether the run's store has a transaction open; null when the store cannot say. */
function inTransaction(run: LiveRun): boolean | null {
  try { return getStore(run.storeScope).inTransaction; } catch { return null; }
}
/**
 * unmarked, saying which way it is not: "off" (unmarked is true), "open" (taken off inside a transaction that may
 * still roll back), or "failed" (the store could not be read or changed: the mark may still be there).
 */
function unmark(run: LiveRun, n: number, fresh = false): "off" | "open" | "failed" {
  try {
    const store = getStore(run.storeScope);
    if (agentChangeMarks(store, run.runId).has(n)) unmarkAgentChange(store, run.runId, n);
    return fresh || !store.inTransaction ? "off" : "open";
  } catch { return "failed"; }
}

function isJson(v: unknown): boolean {
  try { return typeof JSON.stringify(v) === "string"; } catch { return false; }
}

/**
 * Drains the run's held changes and labels. With `committed`, only changes whose journal line number it accepts (their
 * commit mark is on the store) are returned, with their labels; the rest stood for writes that rolled back.
 */
export function takeRunChanges(run: LiveRun, committed?: (n: number) => boolean): { changes: Array<Record<string, unknown>>; labels: string[] } {
  const changes = run.changes ? run.changes.splice(0) : [];
  const labels = run.changeLabels ? run.changeLabels.splice(0) : [];
  const meta = run.changeMeta ?? [];
  delete run.changeMeta;
  // With a journal the commit marks decide, kept changes included (they are marked when prepared, and a cancel takes
  // the mark off), as recovery does. Without one, a prepared change that was not confirmed is left out, unless it was
  // prepared with keepUnconfirmed (prepareRunChange).
  const pending = new Set(meta.filter((m) => m.pending).map((m) => m.n)), kept = new Set(meta.filter((m) => m.keep).map((m) => m.n));
  if (!committed && !pending.size) return { changes, labels };
  if (!committed) committed = (n) => kept.has(n) || !pending.has(n);
  // meta, changes and labels are kept in step by recordRunChange and retractRunChange.
  const out = { changes: [] as Array<Record<string, unknown>>, labels: [] as string[] };
  let label = 0;
  meta.forEach((m) => {
    const text = m.labelled ? labels[label++] : undefined;
    if (!committed(m.n)) return;
    out.changes.push(m.change);
    if (text !== undefined) out.labels.push(text);
  });
  return out;
}

export const holdRunActivity = (runId: string | null): (() => void) => (runId ? liveRun(runId) : undefined)?.request?.() ?? (() => undefined);
export const closeRun = (run: LiveRun) => { run.closed = true; run.ended?.abort(); };
export const liveRun = (runId: string | undefined): LiveRun | undefined => { const run = runId ? agentGlobals().runs.get(runId) : undefined; return run && !run.closed ? run : undefined; };
export const agentStore = (storeScope: StoreScope): AgentStore => new AgentStore(getStore(storeScope));
export async function settleJobs(): Promise<void> { const g = agentGlobals(); while (g.jobs.size) await Promise.allSettled([...g.jobs.values()]); }
export function liveRunForContext(actor: RunContext): LiveRun | undefined {
  const run = liveRun(actor.runId);
  return run && run.storeScope.userId === actor.userId && run.storeScope.workspaceId === actor.workspaceId &&
    run.scope === (actor.canvasId === null ? "library" : `canvas:${actor.canvasId}`) &&
    run.tools && run.tools.size === actor.tools.length && actor.tools.every((t) => run.tools!.has(t)) ? run : undefined;
}
export function stopAgentRunsForExit(): void {
  const g = agentGlobals(); g.shuttingDown = true;
  for (const run of [...g.runs.values()]) { try { run.shutdown?.(); } catch {} }
  for (const stop of g.onExit ?? []) { try { stop(); } catch {} }
}
