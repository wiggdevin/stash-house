/**
 * Fenced runs (M17, owner: Agent-A). A request with `parallel: true` whose selection is exactly one ad or motion frame
 * gets a fenced run: it reserves that frame, may run beside one other fenced run on another frame of the same canvas,
 * and writes only set_text and set_style on that frame's unlocked direct layers (checked in the MCP server at the
 * write). Every other run is broad and has its scope to itself, as before.
 *
 * The reservation is `fenceFrameId` on the run in agentGlobals().runs while the run is live. Cleanup moves it to
 * agentGlobals().settling until the run's whole process group is gone (holdFrameUntilGroupGone): the reply, done and
 * the conversation keep their timing, but no new fenced run gets the frame while a process of the old one can still
 * write to it. Process-local: one web process; a browser peer can still edit a reserved frame.
 */
import { FRAME_SETTLING_MESSAGE } from "../frame-settling";
import { getFrame } from "@stash/doc";
import { FENCED_RUN_TOOLS, LOOP_BUSY_MESSAGE, scopeKey, type AgentToolName, type ChatRequest } from "@stash/schema";
import { asksForArrivalTray } from "@/genui/lib/tray/source";
import { openCanvasPeerGrant, withCanvasPeer } from "./canvas-peer";
import { agentServerConfig } from "./config";
import { panelKind } from "./genui";
import { agentGlobals } from "./state";

export { FRAME_SETTLING_MESSAGE };

/** Live runs per canvas, at most, when every one is fenced. */
export const FENCED_RUNS_MAX = 2;
const FENCED_MAKE_TYPES: ReadonlySet<string> = new Set(["ad", "motion"]);

export class FenceRefused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Why a request with the flag cannot be fenced, judged from the request alone; null when the frame is still to check. */
export function fenceRequestProblem(req: ChatRequest): string | null {
  if (process.env.STASH_AUTH_MODE === "google") return "parallel runs are not available in this mode";
  if (req.scope.type !== "canvas") return "parallel runs work only on a canvas, not in the library";
  const c = req.context;
  if (c.surface !== "canvas") return "a parallel run must be sent from the canvas";
  // The selection resolver counts context.itemIds as selected too: a fenced run selects its frame and nothing else.
  if (c.itemIds.length) return "a parallel run takes no selected library items, only its one frame";
  if (c.selectedNodeIds.length !== 1) return "a parallel run needs exactly one selected ad or motion frame and nothing else";
  if (c.siteSelection || c.siteStart || c.picks?.length || req.pickedRefs?.length) return "a parallel run takes no site selection, picks or picked references";
  if (panelKind(req) || asksForArrivalTray(req.message)) return "this request opens a panel, which needs the whole canvas";
  return null;
}

/**
 * The frame a flagged request reserves: its one selected node, when the canvas says it is an unlocked ad or motion
 * frame. Read before the run is admitted (admission itself stays synchronous in runChat). Throws FenceRefused.
 */
export async function resolveFence(req: ChatRequest): Promise<string> {
  const problem = fenceRequestProblem(req);
  if (problem) throw new FenceRefused(400, problem);
  const canvasId = (req.scope as { canvasId: string }).canvasId;
  const frameId = req.context.selectedNodeIds[0]!;
  let frame: ReturnType<typeof getFrame>;
  try {
    const grant = openCanvasPeerGrant(canvasId);
    frame = await withCanvasPeer(grant.documentName, (doc) => getFrame(doc, frameId), { timeoutMs: agentServerConfig().canvasReadMs, token: grant.token });
  } catch {
    throw new FenceRefused(503, "could not read the canvas to check the selected frame");
  }
  if (!frame) throw new FenceRefused(400, "a parallel run needs the selection to be an ad or motion frame");
  if (!FENCED_MAKE_TYPES.has(frame.makeType) || frame.sitePage !== undefined) throw new FenceRefused(400, `a parallel run works only on an ad or motion frame, not a ${frame.makeType} frame`);
  if (frame.locked) throw new FenceRefused(400, "the selected frame is locked");
  return frameId;
}

/** Frame id -> run id for one scope, read from the live runs (closed runs still cleaning up hold theirs). */
export function canvasReservations(scope: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of agentGlobals().runs.values()) if (r.scope === scope && r.fenceFrameId) out.set(r.fenceFrameId, r.runId);
  return out;
}

/** Frame id -> run id for one scope: frames whose run has ended but whose process group is not gone yet. */
export function settlingFrames(scope: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [runId, s] of agentGlobals().settling) if (s.scope === scope) out.set(s.frameId, runId);
  return out;
}

const SETTLE_POLL_MS = 25;
/** killGroup sends SIGKILL 2 s after SIGTERM; a group still there well after that gets it again here. */
const SETTLE_KILL_AFTER_MS = 3000;

/** True while any process of the group can still run (a member that exists but cannot be signalled counts). */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Called by the runner's cleanup for a fenced run, after its group got SIGTERM or SIGKILL: the frame stays reserved
 * (settling) until no process of the group is left. There is no timed release; a group still up past the SIGKILL
 * grace gets SIGKILL again. A process that left the group (its own setsid) is not tracked.
 */
export function holdFrameUntilGroupGone(run: { runId: string; scope: string; frameId: string }, pgid: number | undefined): void {
  if (!pgid || !groupAlive(pgid)) return;
  const { settling } = agentGlobals();
  settling.set(run.runId, { scope: run.scope, frameId: run.frameId });
  const since = Date.now();
  let killedAt = 0;
  const poll = setInterval(() => {
    if (!groupAlive(pgid)) {
      clearInterval(poll);
      settling.delete(run.runId);
      return;
    }
    const now = Date.now();
    if (now - since >= SETTLE_KILL_AFTER_MS && now - killedAt >= 1000) {
      killedAt = now;
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        /* gone meanwhile */
      }
    }
  }, SETTLE_POLL_MS);
  poll.unref();
}

export const BUSY_MESSAGE = "the agent is already working in this scope";

/**
 * Admission, synchronous (no await between this check and the run entering agentGlobals().runs). Null: admitted.
 * Otherwise the reason, for the existing busy refusal. A broad run (no fence) is refused beside any run, as before.
 */
export function admissionRefusal(req: ChatRequest, fenceFrameId: string | undefined, seatLoopId?: string): string | null {
  const g = agentGlobals();
  const scope = scopeKey(req.scope);
  // Spec 2B: a design loop holds the scope; only its own seat runs start beside it, and a seat needs its loop.
  const loop = g.loops.get(scope);
  if (loop) return seatLoopId === loop.loopId ? null : LOOP_BUSY_MESSAGE;
  if (seatLoopId) return "the design loop of this seat has ended";
  if (g.busy.has(scope)) return fenceFrameId ? "a run that may change the whole canvas is working: a parallel run waits for it" : BUSY_MESSAGE;
  const fenced = [...g.runs.values()].filter((r) => r.scope === scope && r.fenceFrameId);
  if (!fenceFrameId) return fenced.length ? `${BUSY_MESSAGE}: ${fenced.length === 1 ? "a parallel run is" : "parallel runs are"} working on a frame of this canvas` : null;
  if (req.conversationId && [...g.runs.values()].some((r) => r.conversationId === req.conversationId))
    return "this conversation already has a live run: one run per conversation";
  if (fenced.some((r) => r.fenceFrameId === fenceFrameId)) return "another run is already working on this frame";
  if (settlingFrames(scope).has(fenceFrameId)) return FRAME_SETTLING_MESSAGE;
  if (fenced.length >= FENCED_RUNS_MAX) return `${FENCED_RUNS_MAX} runs are already working on this canvas`;
  return null;
}

/**
 * A design loop's own admission (Spec 2B), synchronous: the scope must have no loop, no run of any kind and no frame
 * still settling. Null: admitted (the caller sets the reservation in the same synchronous stretch).
 */
export function loopAdmissionRefusal(scope: string): string | null {
  const g = agentGlobals();
  if (g.loops.has(scope)) return LOOP_BUSY_MESSAGE;
  if (g.busy.has(scope) || [...g.runs.values()].some((r) => r.scope === scope)) return `${BUSY_MESSAGE}: a design loop waits for it`;
  if (settlingFrames(scope).size) return FRAME_SETTLING_MESSAGE;
  return null;
}

/** Wait until no process of the group is left; SIGKILL it again past the kill grace. Resolves at once without a pid. */
export function groupGone(pgid: number | undefined): Promise<void> {
  if (!pgid || !groupAlive(pgid)) return Promise.resolve();
  const since = Date.now();
  let killedAt = 0;
  return new Promise((resolve) => {
    const poll = setInterval(() => {
      if (!groupAlive(pgid)) {
        clearInterval(poll);
        return resolve();
      }
      const now = Date.now();
      if (now - since >= SETTLE_KILL_AFTER_MS && now - killedAt >= 1000) {
        killedAt = now;
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {
          /* gone meanwhile */
        }
      }
    }, SETTLE_POLL_MS);
    poll.unref();
  });
}

/**
 * Two runs that resume one CLI session would be two writers of it (the store allows one session id on two
 * conversations). Null when no live run of this scope resumes `session` (`<provider>|<session id>`).
 */
export function resumeRefusal(scope: string, session: string | null): string | null {
  if (!session) return null;
  for (const r of agentGlobals().runs.values()) if (r.scope === scope && r.resumeSession === session) return "another run would resume the same CLI session: one writer per session";
  return null;
}

/** A fenced run's tools: the broad list narrowed to reads plus set_text and set_style. */
export function fencedTools(allowed: ReadonlySet<AgentToolName>): Set<AgentToolName> {
  return new Set([...allowed].filter((n) => FENCED_RUN_TOOLS.includes(n)));
}
