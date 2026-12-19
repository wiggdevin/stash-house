import type { RunContext,StoreScope } from "@stash/schema";
/**
 * Process-wide agent-layer state (owner: Agent-A). Next can load a route module more than once (one instance per
 * route bundle), so everything that must be shared lives on globalThis: live chat runs, busy scopes, running jobs and
 * the once-per-process job recovery flag.
 */
import { AgentStore, getStore } from "@stash/data";
import type { ChatEvent } from "@stash/schema";

export interface LiveRun {
  runId: string;
  scope: string;
  agentName: string;
  conversationId: string;
  /** The assistant checkpoint is private to the stream until the run ends. */
  readonly replyId?: string;
  /** The store this run reads; checks refuse a mock placeholder by it at use time (Neon review BLOCK 1). */
  storeScope: StoreScope;
  allowGeneration: boolean;
  maxGenerations: number;
  /** Generations this run started or is starting (raised before the first await; the MCP server keeps its own too). */
  generations: number;
  /**
   * Items this run may send to a provider: the selection, every item on the canvas, every item on the context board
   * (inspiration.ts), plus results this run generated.
   */
  sourceItemIds: Set<string>;
  /**
   * A fenced run's reserved frame (fence.ts): held while the run is in `runs`; cleanup hands it to `settling` until
   * the run's process group is gone.
   */
  fenceFrameId?: string;
  /** The CLI session this run resumes, as `<provider>|<session id>` (fence.ts resumeRefusal); absent on a fresh one. */
  resumeSession?: string;
  /** Nodes the user selected for this turn: with the agent's own nodes, the only frames its estimates may target (B-02). */
  selectedNodeIds?: readonly string[];
  /**
   * Library items this conversation found with search_library, in this run or an earlier turn (placeholders skipped). Allowed in a site only (dock intent
   * decision 6): a site shows the stored image as it is and sends nothing to a provider.
   */
  siteSourceItemIds?: Set<string>;
  /** Re-read the canvas once when a source is outside sourceItemIds (canvas scope only). */
  refreshSources?: () => Promise<void>;
  /**
   * Built sites view_frame may render (awareness.ts siteReadGrants): selected, or built by this chat in an earlier
   * turn, bound to the make and rev at run start. Read only.
   */
  siteReads?: Map<string, { makeId: string; rev: number }>;
  /**
   * Spec 2A/2B: view_frame may also render any built site of this canvas at its current rev (view.ts canvasSiteRead):
   * a design loop seat, or a Connect pairing with Images on. Read only.
   */
  canvasSiteReads?: boolean;
  /** A design loop seat run (loop.ts): its loop, seat and round. */
  seat?: { loopId: string; seat: number; round: number };
  /** The canvas facts read at run start (awareness.ts), for get_canvas_history. */
  canvasSnap?: import("./awareness").CanvasSnap | null;
  /** view_items calls so far (view.ts caps them). */
  views?: number;
  /** The stash tools of this run (view_items is absent for a model without vision). */
  tools?: ReadonlySet<string>;
  /** Set when the runner has accepted the end of the run: the bearer stops working before process cleanup. */
  closed?: boolean;
  /** Aborted when the run closes: work a tool started for this run (a frame render) stops with it. */
  ended?: AbortController;
  /** Terminate every process group belonging to this run during web shutdown. */
  shutdown?: () => void;
  /** Push an event into the run's stream (estimate / generation from the generate routes). */
  push(event: ChatEvent): void;
  /**
   * A web request of this run arrived (scopedRoute): counts as activity and holds the idle limit until the returned
   * release is called, when its handler returns (fixback D item 8). The ceiling still applies.
   */
  request?(): () => void;
}

/** Mark a request carrying this run id as in flight for a live run; a request of a run that is not live changes nothing. */
export function holdRunActivity(runId: string | null): () => void {
  const run = runId ? liveRun(runId) : undefined;
  return run?.request?.() ?? (() => undefined);
}

/**
 * A design loop's reservation of its canvas scope (loop.ts, Spec 2B). Held from admission until every seat child has
 * exited, then deleted in one place. While it is held no broad or fenced run starts on the scope.
 */
export interface LoopReservation {
  loopId: string;
  storeScope: StoreScope;
  /** Stop the loop: every seat run is stopped, the reservation still waits for their processes. */
  stop(): void;
  /** The per-canvas document write turn of the seats (loop/lock route). */
  lock: { acquire(holder: string): Promise<string | null>; release(holder: string, lease: string): boolean };
}

interface AgentGlobals {
  runs: Map<string, LiveRun>;
  /** Scope key -> the design loop holding it (Spec 2B). */
  loops: Map<string, LoopReservation>;
  /** Run id -> the frame a fenced run reserved, from its cleanup until its process group is gone (fence.ts). */
  settling: Map<string, { scope: string; frameId: string }>;
  busy: Set<string>;
  jobs: Map<string, Promise<void>>;
  /** Generations past the cap check but not yet in `jobs` (they await the estimate first). */
  starting: number;
  recovered: boolean;
  shuttingDown?: boolean;
}

const KEY = Symbol.for("stash.agent-layer");
type G = typeof globalThis & { [KEY]?: AgentGlobals };

export function agentGlobals(): AgentGlobals {
  const g = globalThis as G;
  const globals = (g[KEY] ??= { runs: new Map(), settling: new Map(), loops: new Map(), busy: new Set(), jobs: new Map(), starting: 0, recovered: false });
  // A process that loaded an older copy of this module made the globals without `settling`.
  globals.settling ??= new Map();
  globals.loops ??= new Map();
  return globals;
}

/** Close a run: its bearer stops working and work it started (a frame render) is aborted. */
export function closeRun(run: LiveRun): void {
  run.closed = true;
  run.ended?.abort();
}

/** A live run for a bearer (x-stash-agent-run): undefined once the runner has finished it, even while it cleans up. */
export function liveRun(runId: string | undefined): LiveRun | undefined {
  const run = runId ? agentGlobals().runs.get(runId) : undefined;
  return run && !run.closed ? run : undefined;
}

/** The AgentStore over the shared store.db (re-made when getStore() returns a new Store, as tests do). */
export function agentStore(storeScope: StoreScope): AgentStore {
  return new AgentStore(getStore(storeScope));
}

/** Wait for every background job of this process (tests, shutdown). */
export async function settleJobs(): Promise<void> {
  const g = agentGlobals();
  while (g.jobs.size) await Promise.allSettled([...g.jobs.values()]);
}

export function liveRunForContext(actor:RunContext):LiveRun|undefined {
  const run=liveRun(actor.runId);
  return run&&run.storeScope.userId===actor.userId&&run.storeScope.workspaceId===actor.workspaceId&&
    run.scope===(actor.canvasId===null?"library":"canvas:"+actor.canvasId)&&
    run.tools&&run.tools.size===actor.tools.length&&actor.tools.every(t=>run.tools!.has(t))?run:undefined;
}

/** Called synchronously before the web server drains connections and again on process exit. */
export function stopAgentRunsForExit():void {
  const g=agentGlobals();
  g.shuttingDown=true;
  for(const run of [...g.runs.values()]){
    try{run.shutdown?.();}catch{/* Continue stopping the other runs. Startup revocation handles a failed DB write. */}
  }
}
