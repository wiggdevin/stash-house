import { getFrame } from "@stash/doc";
import { FENCED_RUN_TOOLS, LOOP_BUSY_MESSAGE, scopeKey, type AgentToolName, type ChatRequest } from "@stash/schema";
import { asksForArrivalTray } from "@/genui/lib/tray/source";
import { FRAME_SETTLING_MESSAGE } from "../frame-settling";
import { openCanvasPeerGrant, withCanvasPeer } from "./canvas-peer";
import { agentServerConfig } from "./config";
import { panelKind } from "./genui";
import { agentGlobals } from "./state";

export { FRAME_SETTLING_MESSAGE };

export const FENCED_RUNS_MAX = 2;
export const BUSY_MESSAGE = "the agent is already working in this scope";
const FENCED_MAKE_TYPES: ReadonlySet<string> = new Set(["ad", "motion"]);
const SETTLE_POLL_MS = 25;
const SETTLE_KILL_AFTER_MS = 3000;

export class FenceRefused extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function fenceRequestProblem(req: ChatRequest): string | null {
  if (process.env.STASH_AUTH_MODE === "google") return "parallel runs are not available in this mode";
  if (req.scope.type !== "canvas") return "parallel runs work only on a canvas, not in the library";
  const c = req.context;
  if (c.surface !== "canvas") return "a parallel run must be sent from the canvas";
  if (c.itemIds.length) return "a parallel run takes no selected library items, only its one frame";
  if (c.selectedNodeIds.length !== 1) return "a parallel run needs exactly one selected ad or motion frame and nothing else";
  if (c.siteSelection || c.siteStart || c.picks?.length || req.pickedRefs?.length) return "a parallel run takes no site selection, picks or picked references";
  if (panelKind(req) || asksForArrivalTray(req.message)) return "this request opens a panel, which needs the whole canvas";
  return null;
}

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

export function canvasReservations(scope: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of agentGlobals().runs.values()) if (r.scope === scope && r.fenceFrameId) out.set(r.fenceFrameId, r.runId);
  return out;
}

export function settlingFrames(scope: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [runId, s] of agentGlobals().settling) if (s.scope === scope) out.set(s.frameId, runId);
  return out;
}

function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Poll until a process group exits; re-SIGKILL periodically past SETTLE_KILL_AFTER_MS. */
function watchGroupGone(pgid: number, onGone: () => void): void {
  const since = Date.now();
  let killedAt = 0;
  const poll = setInterval(() => {
    if (!groupAlive(pgid)) { clearInterval(poll); onGone(); return; }
    const now = Date.now();
    if (now - since >= SETTLE_KILL_AFTER_MS && now - killedAt >= 1000) {
      killedAt = now;
      try { process.kill(-pgid, "SIGKILL"); } catch { /* gone meanwhile */ }
    }
  }, SETTLE_POLL_MS);
  poll.unref();
}

export function holdFrameUntilGroupGone(run: { runId: string; scope: string; frameId: string }, pgid: number | undefined): void {
  if (!pgid || !groupAlive(pgid)) return;
  const { settling } = agentGlobals();
  settling.set(run.runId, { scope: run.scope, frameId: run.frameId });
  watchGroupGone(pgid, () => settling.delete(run.runId));
}

export function groupGone(pgid: number | undefined): Promise<void> {
  if (!pgid || !groupAlive(pgid)) return Promise.resolve();
  return new Promise((resolve) => watchGroupGone(pgid, resolve));
}

export function admissionRefusal(req: ChatRequest, fenceFrameId: string | undefined, seatLoopId?: string): string | null {
  const g = agentGlobals();
  const scope = scopeKey(req.scope);
  const loop = g.loops.get(scope);
  if (loop) return seatLoopId === loop.loopId ? null : LOOP_BUSY_MESSAGE;
  if (seatLoopId) return "the design loop of this seat has ended";
  if (g.busy.has(scope)) return fenceFrameId ? "a run that may change the whole canvas is working: a parallel run waits for it" : BUSY_MESSAGE;
  const fenced = [...g.runs.values()].filter((r) => r.scope === scope && r.fenceFrameId);
  if (!fenceFrameId) return fenced.length ? `${BUSY_MESSAGE}: ${fenced.length === 1 ? "a parallel run is" : "parallel runs are"} working on a frame of this canvas` : null;
  if (req.conversationId && [...g.runs.values()].some((r) => r.conversationId === req.conversationId)) return "this conversation already has a live run: one run per conversation";
  if (fenced.some((r) => r.fenceFrameId === fenceFrameId)) return "another run is already working on this frame";
  if (settlingFrames(scope).has(fenceFrameId)) return FRAME_SETTLING_MESSAGE;
  if (fenced.length >= FENCED_RUNS_MAX) return `${FENCED_RUNS_MAX} runs are already working on this canvas`;
  return null;
}

export function loopAdmissionRefusal(scope: string): string | null {
  const g = agentGlobals();
  if (g.loops.has(scope)) return LOOP_BUSY_MESSAGE;
  if (g.busy.has(scope) || [...g.runs.values()].some((r) => r.scope === scope)) return `${BUSY_MESSAGE}: a design loop waits for it`;
  if (settlingFrames(scope).size) return FRAME_SETTLING_MESSAGE;
  return null;
}

export function resumeRefusal(scope: string, session: string | null): string | null {
  if (!session) return null;
  for (const r of agentGlobals().runs.values()) if (r.scope === scope && r.resumeSession === session) return "another run would resume the same CLI session: one writer per session";
  return null;
}

export const fencedTools = (allowed: ReadonlySet<AgentToolName>): Set<AgentToolName> =>
  new Set([...allowed].filter((n) => FENCED_RUN_TOOLS.includes(n)));
