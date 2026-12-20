import { frameChildIds, getFrame, setAnim, setFrameMake, setTiming } from "@stash/doc";
import { MOTION_DEFAULTS, planPreset, type AnimStep, type FrameNode, type RenderStateResponse } from "@stash/schema";
import type { Doc } from "yjs";
import { ToolError } from "../errors";
import { untrusted } from "../untrusted";
import type { ToolContext, ToolHandlers } from "../tools";
import { call, editRefusal, needCanvas, origin, pollRender, retake } from "./http";
import { ensureMake } from "./library";

type Names = "animate_nodes" | "render_motion";
type RenderState = RenderStateResponse & { outputJobId: string | null };
const on501 = (msg: string) => `${msg} (rendering motion is not available in this build yet)`;
function motionFrame(doc: Doc, frameId: string): FrameNode {
  const f = getFrame(doc, frameId);
  if (!f) throw new ToolError(`frame ${frameId} not found`);
  if (f.makeType !== "motion") throw new ToolError(`frame ${frameId} is a ${f.makeType} frame, not a motion frame (create one with create_frame and a motion-* preset)`);
  return f;
}
const frameRefusal = (ctx: ToolContext, doc: Doc, frameId: string) => editRefusal(ctx, doc, frameId);
export const motionRenderWait = { pollMs: 1_000, maxMs: 120_000 };
const leftRunning = new WeakMap<object, Map<string, string>>();

export const handlers: Pick<ToolHandlers, Names> = {
  async animate_nodes(ctx, input) {
    const { doc } = needCanvas(ctx), frame = motionFrame(doc, input.frameId), o = origin(ctx);
    let plan: { nodeId: string; steps: AnimStep[] }[] = [];
    if (input.set) plan = input.set.map((s) => ({ nodeId: s.nodeId, steps: s.steps }));
    else if (input.preset) { const p = planPreset(input.preset, input.nodeIds!, input.stagger); if (!p.ok) throw new ToolError(p.error); plan = p.plan; }
    const refusal = frameRefusal(ctx, doc, frame.id);
    if (input.durationS !== undefined && refusal) throw new ToolError(`${refusal}. Change the length only on a frame you made or the user selected.`);
    const kids = new Set(frameChildIds(doc, frame.id)), seen = new Set<string>();
    for (const { nodeId } of plan) {
      if (seen.has(nodeId)) throw new ToolError(`node ${nodeId} is listed twice`);
      seen.add(nodeId);
      if (!kids.has(nodeId)) throw new ToolError(`node ${nodeId} is not a layer of motion frame ${frame.id}`);
      const why = editRefusal(ctx, doc, nodeId);
      if (why && (refusal || why.endsWith("is locked"))) throw new ToolError(`${why}. Animate only layers you made or the user selected (or layers of such a frame).`);
    }
    doc.transact(() => { if (input.durationS !== undefined) setTiming(doc, frame.id, { durationS: input.durationS }, o); for (const { nodeId, steps } of plan) setAnim(doc, nodeId, steps, o); }, o);
    await ctx.flush?.(doc);
    const durationS = input.durationS ?? frame.durationS ?? MOTION_DEFAULTS.durationS;
    const nodes = plan.map(({ nodeId, steps }) => ({ nodeId, steps: steps.length, endsAtS: Math.round(Math.max(0, ...steps.map((s) => s.t + s.dur)) * 1000) / 1000 }));
    const late = nodes.filter((n) => n.endsAtS > durationS);
    return untrusted({ frameId: frame.id, durationS, nodes, ...(late.length ? { warning: `${late.length} node(s) keep moving after the frame ends at ${durationS} s; the video cuts them off.` } : {}), next: "The person can preview it in the motion panel. Call render_motion with this frameId to make the MP4." });
  },
  async render_motion(ctx, input) {
    const { doc, canvasId } = needCanvas(ctx), frame = motionFrame(doc, input.frameId), why = frameRefusal(ctx, doc, frame.id);
    if (why) throw new ToolError(`${why}. Render only motion frames you made or the user selected.`);
    const { makeId, job, output, next } = await pollRender<RenderState>(ctx, leftRunning, motionRenderWait, {
      preCap: (capped) => { if (!frame.makeId) throw capped; },
      resolve: async (capped) => {
        const make = capped ? { id: frame.makeId! } : await ensureMake(ctx, canvasId, { id: frame.id, name: frame.name || "Motion", makeType: "motion", makeId: frame.makeId ?? null });
        // written to the copy current now: a refused write elsewhere can reload it while this waits. The frame must still
        // link what it linked when this call began, or this make: another link is someone else's change, never overwritten
        const now = await retake(ctx, doc, [frame.id], { [frame.id]: [frame.makeId ?? null, make.id] });
        if (make.id !== getFrame(now, frame.id)?.makeId) setFrameMake(now, frame.id, make.id, origin(ctx));
        await ctx.flush?.(now);
        const path = `/makes/${encodeURIComponent(make.id)}/motion/render`, current = await call<RenderState>(ctx, path, undefined, on501);
        // a render starts only for a frame that still links this make once its render state is read
        await retake(ctx, now, [frame.id], { [frame.id]: make.id });
        return { makeId: make.id, path, current };
      },
      on501, requireJobId: true, throwOnSuperseded: true,
      checkOutput: (state, jobId) => { if (state.outputJobId !== jobId || !state.output) throw new ToolError("the rendered MP4 is unavailable"); },
      nextHint: "Still rendering. Call render_motion again with this frameId to keep waiting; it does not start a second render.",
    });
    return untrusted({ makeId, frameId: frame.id, job, output, ...(next ? { next } : {}) });
  },
};
export const descriptions: Record<Names, string> = {
  animate_nodes: "Set durationS (0.5 to 15 seconds) on a motion frame you made or the user selected, alone or with animation. Animate using explicit steps per node (x, y, scale, rotate, opacity with start t, dur and ease, seconds), or a preset (fade-up, slide-in-left, scale-pop, stagger-fade, hold-then-cut) over nodeIds with an optional stagger in seconds. Replaces each node's steps. Own or selected nodes, or nodes of an own or selected motion frame.",
  render_motion: "Render a motion frame to MP4 on this machine (every frame of its length at its fps). Uses the renders cap; waits up to 2 minutes and answers with the job and the MP4.",
};
