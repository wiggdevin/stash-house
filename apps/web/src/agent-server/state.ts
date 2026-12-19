import { AgentStore, getStore } from "@stash/data";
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
  /** On-disk progress of this run (./recovery), so its receipt and reply survive a server crash. */
  journal?: RunJournal;
  push(event: ChatEvent): void; request?(): () => void;
}
export interface LoopReservation {
  loopId: string; storeScope: StoreScope; stop(): void;
  lock: { acquire(holder: string): Promise<string | null>; release(holder: string, lease: string): boolean };
}
interface AgentGlobals {
  runs: Map<string, LiveRun>; loops: Map<string, LoopReservation>; settling: Map<string, { scope: string; frameId: string }>;
  busy: Set<string>; jobs: Map<string, Promise<void>>; starting: number; recovered: boolean; shuttingDown?: boolean;
  /** Interrupted runs of earlier server processes were recovered (./recovery). */
  runsRecovered?: boolean;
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
/**
 * Adds a change to the live run's receipt. False when it was not added: no such live run, the run is closed, or it
 * already holds MAX_RUN_CHANGES. An added change is also written to the run's journal at once, so a server crash
 * before the run ends cannot lose it.
 */
export function recordRunChange(runId: string | null | undefined, change: Record<string, unknown>, label?: string): boolean {
  const run = liveRun(runId ?? undefined);
  if (!run) return false;
  const changes = (run.changes ??= []);
  if (changes.length >= MAX_RUN_CHANGES) return false;
  changes.push(change);
  const trimmed = label?.trim();
  if (trimmed) (run.changeLabels ??= []).push(trimmed);
  run.journal?.change(change, trimmed || undefined);
  return true;
}
export function takeRunChanges(run: LiveRun): { changes: Array<Record<string, unknown>>; labels: string[] } {
  const changes = run.changes ? run.changes.splice(0) : [];
  const labels = run.changeLabels ? run.changeLabels.splice(0) : [];
  return { changes, labels };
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
