/**
 * Maker agent handlers, area "motion" (owner: M1; `render_motion` posts to M2's route). Inputs arrive parsed with the
 * @stash/schema maker schemas. Rules: CONTRACT "Maker layer: agent tools": canvas scope only; the agent animates only
 * nodes it made or the user selected (a selected or own motion frame counts for all its unlocked nodes); every node is
 * checked before the first write; renders count against MAKER_RUN_CAPS.renders before the first await; results are
 * wrapped as untrusted data.
 */
import { agentEditRefusal, frameChildIds, getFrame, setAnim, setFrameMake, type OpOrigin } from "@stash/doc";
import { isRenderActive, MOTION_DEFAULTS, planPreset, type AnimStep, type FrameNode, type Make, type RenderStateResponse } from "@stash/schema";
import type { Doc } from "yjs";
import { ToolError } from "../errors";
import { ensureMake } from "./library";
import { takeMakerBudget, untrusted, type ToolContext, type ToolHandlers } from "../tools";

type Names = "animate_nodes" | "render_motion";
type RenderState = RenderStateResponse & { fingerprint?: string | null };

const origin = (ctx: ToolContext): OpOrigin => `agent:${ctx.config.agentName}`;

async function call<T>(ctx: ToolContext, path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await ctx.api(path, init);
  } catch {
    throw new ToolError("the Stash House web API is not reachable");
  }
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* handled below */
  }
  if (!res.ok) {
    const msg = typeof body?.error === "string" ? body.error.slice(0, 300) : `HTTP ${res.status}`;
    throw new ToolError(res.status === 501 ? `${msg} (rendering motion is not available in this build yet)` : msg);
  }
  return body as T;
}
const send = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function needCanvas(ctx: ToolContext): { doc: Doc; canvasId: string } {
  if (ctx.config.scope.type !== "canvas" || !ctx.canvas) throw new ToolError("this tool works only in a canvas conversation");
  return { doc: ctx.canvas, canvasId: ctx.config.scope.canvasId };
}

function motionFrame(doc: Doc, frameId: string): FrameNode {
  const f = getFrame(doc, frameId);
  if (!f) throw new ToolError(`frame ${frameId} not found`);
  if (f.makeType !== "motion") throw new ToolError(`frame ${frameId} is a ${f.makeType} frame, not a motion frame (create one with create_frame and a motion-* preset)`);
  return f;
}

/** Null when the agent may change this frame's motion (its own frame or a selected one), else why not. */
function frameRefusal(ctx: ToolContext, doc: Doc, frameId: string): string | null {
  return agentEditRefusal(doc, frameId, origin(ctx), ctx.config.context.selectedNodeIds);
}

/** How render_motion polls and how long it waits before it answers with the running job (tests shorten it). */
export const motionRenderWait = { pollMs: 1_000, maxMs: 120_000 };

export const handlers: Pick<ToolHandlers, Names> = {
  async animate_nodes(ctx, input) {
    const { doc } = needCanvas(ctx);
    const frame = motionFrame(doc, input.frameId);
    const o = origin(ctx);
    const selected = ctx.config.context.selectedNodeIds;
    let plan: { nodeId: string; steps: AnimStep[] }[];
    if (input.set) plan = input.set.map((s) => ({ nodeId: s.nodeId, steps: s.steps }));
    else {
      // Every computed list is checked before the transaction: a late stagger must not leave earlier layers animated.
      const p = planPreset(input.preset!, input.nodeIds!, input.stagger);
      if (!p.ok) throw new ToolError(p.error);
      plan = p.plan;
    }
    // Check every node before the first write: a Yjs transaction does not roll back on a throw.
    const frameOk = frameRefusal(ctx, doc, frame.id) === null;
    const kids = new Set(frameChildIds(doc, frame.id));
    const seen = new Set<string>();
    for (const { nodeId } of plan) {
      if (seen.has(nodeId)) throw new ToolError(`node ${nodeId} is listed twice`);
      seen.add(nodeId);
      if (!kids.has(nodeId)) throw new ToolError(`node ${nodeId} is not a layer of motion frame ${frame.id}`);
      const why = agentEditRefusal(doc, nodeId, o, selected);
      // A locked node is refused even on an own or selected frame.
      if (why && (!frameOk || why.endsWith("is locked"))) throw new ToolError(`${why}. Animate only layers you made or the user selected (or layers of such a frame).`);
    }
    doc.transact(() => {
      for (const { nodeId, steps } of plan) setAnim(doc, nodeId, steps, o);
    }, o);
    await ctx.flush?.();
    const durationS = frame.durationS ?? MOTION_DEFAULTS.durationS;
    const nodes = plan.map(({ nodeId, steps }) => ({ nodeId, steps: steps.length, endsAtS: Math.round(Math.max(...steps.map((s) => s.t + s.dur)) * 1000) / 1000 }));
    const late = nodes.filter((n) => n.endsAtS > durationS);
    return untrusted({
      frameId: frame.id,
      durationS,
      nodes,
      ...(late.length ? { warning: `${late.length} node(s) keep moving after the frame ends at ${durationS} s; the video cuts them off.` } : {}),
      next: "The person can preview it in the motion panel. Call render_motion with this frameId to make the MP4.",
    });
  },

  async render_motion(ctx, input) {
    const { doc, canvasId } = needCanvas(ctx);
    const frame = motionFrame(doc, input.frameId);
    const why = frameRefusal(ctx, doc, frame.id);
    if (why) throw new ToolError(`${why}. Render only motion frames you made or the user selected.`);
    // Count the render before the first await: two parallel calls must not both pass the cap.
    takeMakerBudget(ctx, "renders");
    const refund = () => (ctx.budget.maker!.renders = Math.max(0, (ctx.budget.maker!.renders ?? 1) - 1));
    let makeId: string;
    let started: RenderState;
    try {
      // A deleted or foreign make link is replaced, not trusted (3z W7).
      const make = await ensureMake(ctx, canvasId, { id: frame.id, name: frame.name || "Motion", makeType: "motion", makeId: frame.makeId ?? null });
      if (make.id !== frame.makeId) setFrameMake(doc, frame.id, make.id, origin(ctx));
      makeId = make.id;
      // The render reads the canvas from the sync server: every step written in this run must be there first.
      await ctx.flush?.();
      const current = await call<RenderState>(ctx, `/makes/${encodeURIComponent(makeId)}/motion/render`);
      if (isRenderActive(current.job)) {
        refund();
        started = current;
      } else {
        started = await call<RenderState>(ctx, `/makes/${encodeURIComponent(makeId)}/motion/render`, send("POST", {}));
      }
    } catch (e) {
      // Nothing rendered (refused, busy, not built or no ffmpeg): give the slot back.
      refund();
      throw e;
    }
    const jobId = started.job?.id;
    let state = started;
    const deadline = Date.now() + motionRenderWait.maxMs;
    while (isRenderActive(state.job) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, motionRenderWait.pollMs));
      state = await call<RenderState>(ctx, `/makes/${encodeURIComponent(makeId)}/motion/render`);
      if (state.job?.id !== jobId) break;
    }
    const job = state.job && { id: state.job.id, status: state.job.status, progress: Math.round(state.job.progress * 100) / 100, error: state.job.error };
    if (job?.status === "failed") throw new ToolError(`the render failed: ${job.error ?? "unknown error"}`);
    const output = job?.status === "done" && state.output ? { url: state.output.url, width: state.output.width, height: state.output.height, bytes: state.output.bytes } : null;
    return untrusted({
      makeId,
      frameId: frame.id,
      job,
      output,
      ...(isRenderActive(job) ? { next: "Still rendering. Call render_motion again with this frameId to keep waiting; it does not start a second render." } : {}),
    });
  },
};

export const descriptions: Record<Names, string> = {
  animate_nodes:
    "Animate nodes of a motion frame: explicit steps per node (x, y, scale, rotate, opacity with start t, dur and ease, seconds), or a preset (fade-up, slide-in-left, scale-pop, stagger-fade, hold-then-cut) over nodeIds with an optional stagger in seconds. Replaces each node's steps. Own or selected nodes, or nodes of an own or selected motion frame.",
  render_motion: "Render a motion frame to MP4 on this machine (every frame of its length at its fps). Uses the renders cap; waits up to 2 minutes and answers with the job and the MP4.",
};
