import { agentChangeMarks, AgentStore, getStore, markAgentChange } from "@stash/data";
import type { ChatEvent, RunContext, StoreScope } from "@stash/schema";
import type { RunJournal } from "./recovery/journal";

export interface LiveRun {
  runId: string; scope: string; agentName: string; conversationId: string; readonly replyId?: string; storeScope: StoreScope;
  allowGeneration: boolean; maxGenerations: number; generations: number; sourceItemIds: Set<string>;
  fenceFrameId?: string; resumeSession?: string; selectedNodeIds?: readonly string[]; siteSourceItemIds?: Set<string>;
  refreshSources?: () => Promise<void>; siteReads?: Map<string, { makeId: string; rev: number }>; canvasSiteReads?: boolean;
  seat?: { loopId: string; seat: number; round: number }; canvasSnap?: import("./awareness").CanvasSnap | null;
  views?: number; tools?: ReadonlySet<string>; closed?: boolean; ended?: AbortController; shutdown?: () => void;
  changes?: Array<Record<string, unknown>>; changeLabels?: string[];
  /**
   * Each held change's journal line number and whether it added a label, in step with `changes`. Kept on the run (which
   * lives on globalThis), not in module state, so a second copy of this module sees it too.
   */
  changeMeta?: Array<{ change: Record<string, unknown>; n: number; labelled: boolean }>;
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
  if (runChangeRefusal(runId) !== null) return false;
  const run = liveRun(runId ?? undefined)!;
  const trimmed = label?.trim() || undefined;
  const meta = run.changeMeta ?? [];
  let n: number;
  if (run.journal) {
    const wrote = run.journal.change(change, trimmed);
    if (typeof wrote !== "number") return false;
    n = wrote;
    try { markAgentChange(getStore(run.storeScope), run.runId, n); }
    catch { run.journal.retract(n, markedNow(run, n)); return false; }
  } else {
    if (!isJson(change)) return false;
    n = (meta.at(-1)?.n ?? 0) + 1;
  }
  (run.changes ??= []).push(change);
  if (trimmed) (run.changeLabels ??= []).push(trimmed);
  meta.push({ change, n, labelled: !!trimmed });
  run.changeMeta = meta;
  return true;
}

/**
 * Takes back a change recordRunChange accepted, when the write it stands for did not commit after all (the store
 * transaction threw, or a canvas write was refused for certain). `change` is the same object that was recorded; the
 * latest record of it is taken back. False when the run has ended (the change stays in its receipt) or holds no
 * such change.
 */
export function retractRunChange(runId: string | null | undefined, change: Record<string, unknown>): boolean {
  const run = liveRun(runId ?? undefined), meta = run?.changeMeta;
  if (!run || !meta || !run.changes) return false;
  const m = meta.findLastIndex((e) => e.change === change), i = run.changes.lastIndexOf(change);
  if (m < 0 || i < 0) return false;
  const [entry] = meta.splice(m, 1);
  run.changes.splice(i, 1);
  if (entry!.labelled && run.changeLabels) run.changeLabels.splice(meta.slice(0, m).filter((e) => e.labelled).length, 1);
  if (run.journal) run.journal.retract(entry!.n, markedNow(run, entry!.n));
  return true;
}

/** Whether change n of the run holds a commit mark now. Unknown (the store cannot say) counts as marked. */
function markedNow(run: LiveRun, n: number): boolean {
  try { return agentChangeMarks(getStore(run.storeScope), run.runId).has(n); } catch { return true; }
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
  if (!committed) return { changes, labels };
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
}
