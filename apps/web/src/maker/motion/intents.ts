import { frameChildIds, frameChildren, getFrame, LOCAL, setAnim, setTiming } from "@stash/doc";
import { MOTION_LIMITS, MOTION_PRESET_LABEL, MotionPresetSchema, NodeAnimSchema, planPreset, type FrameNode, type NativeNode } from "@stash/schema";
import type * as Y from "yjs";
import { z } from "zod";
import type { MakerActResult } from "../types";
import type { MotionPlayer } from "./player";

export interface MotionIntentCtx { doc: Y.Doc; frameId: string; player?: MotionPlayer; render?: () => Promise<string>; poster?: (t: number) => Promise<string> }

const nodeId = z.string().min(1).max(100);
const ApplyPreset = z.strictObject({ preset: MotionPresetSchema, nodeIds: z.array(nodeId).min(1).max(48), stagger: z.number().min(0).max(2).optional() });
const SetTiming = z.strictObject({ durationS: z.number().min(MOTION_LIMITS.minDurationS).max(MOTION_LIMITS.maxDurationS).optional(), fps: z.union([z.literal(24), z.literal(30)]).optional() });
const SetSteps = z.strictObject({ nodeId, steps: NodeAnimSchema });
const ClearNode = z.strictObject({ nodeId });
const Loop = z.strictObject({ on: z.boolean() });
const Poster = z.strictObject({ t: z.number().min(0).max(MOTION_LIMITS.maxDurationS).optional() });
const fail = (reason: string): MakerActResult => ({ ok: false, reason });
const isMotionFrame = (ctx: MotionIntentCtx) => getFrame(ctx.doc, ctx.frameId)?.makeType === "motion";

function checkNodes(ctx: MotionIntentCtx, ids: readonly string[]): string | null {
  if (getFrame(ctx.doc, ctx.frameId)?.locked) return "This motion frame is locked. Unlock it to animate it.";
  const mine = new Set(frameChildIds(ctx.doc, ctx.frameId));
  const kids = new Map(frameChildren(ctx.doc, ctx.frameId).map((n) => [n.id, n]));
  for (const id of ids) {
    if (!mine.has(id)) return "One of those layers is not in this motion frame any more.";
    if (kids.get(id)?.locked) return `${kids.get(id)?.name || "A layer"} is locked. Unlock it to animate it.`;
  }
  return null;
}

function run(ctx: MotionIntentCtx, ids: readonly string[] | null, fn: () => string): MakerActResult {
  if (!isMotionFrame(ctx)) return fail("Select a motion frame first.");
  const bad = ids ? checkNodes(ctx, ids) : null;
  if (bad) return fail(bad);
  try { return { ok: true, status: fn() }; } catch (e) { return fail(e instanceof Error ? e.message : "That did not work."); }
}

async function runAsync(ctx: MotionIntentCtx, fn: (() => Promise<string>) | undefined, unavailable: string, fallback: string): Promise<MakerActResult> {
  if (!isMotionFrame(ctx)) return fail("Select a motion frame first.");
  if (!fn) return fail(unavailable);
  try { return { ok: true, status: await fn() }; } catch (e) { return fail(e instanceof Error ? e.message : fallback); }
}

export function presetTargets(frame: Pick<FrameNode, "left" | "top" | "width" | "height">, kids: readonly NativeNode[], selected: readonly string[]): NativeNode[] {
  const sel = kids.filter((n) => selected.includes(n.id) && !n.locked);
  return sel.length ? sel : kids.filter((n) => !n.locked && !(n.width >= frame.width * 0.98 && n.height >= frame.height * 0.98)).sort((a, b) => a.top - a.height / 2 - (b.top - b.height / 2) || a.left - b.left);
}

export const motionIntents = {
  "motion.applyPreset"(raw: unknown, ctx: MotionIntentCtx): MakerActResult {
    const p = ApplyPreset.safeParse(raw);
    if (!p.success) return fail("That preset is not one of the motion presets.");
    return run(ctx, p.data.nodeIds, () => {
      const planned = planPreset(p.data.preset, p.data.nodeIds, p.data.stagger);
      if (!planned.ok) throw new Error(planned.error[0]!.toUpperCase() + planned.error.slice(1) + ".");
      ctx.doc.transact(() => planned.plan.forEach(({ nodeId, steps }) => setAnim(ctx.doc, nodeId, steps, LOCAL)), LOCAL);
      const n = p.data.nodeIds.length;
      return `${MOTION_PRESET_LABEL[p.data.preset]} on ${n} layer${n === 1 ? "" : "s"}`;
    });
  },
  "motion.setTiming"(raw: unknown, ctx: MotionIntentCtx): MakerActResult {
    const p = SetTiming.safeParse(raw);
    return p.success ? run(ctx, null, () => { setTiming(ctx.doc, ctx.frameId, p.data, LOCAL); return "Timing changed"; }) : fail(`A motion frame runs ${MOTION_LIMITS.minDurationS} to ${MOTION_LIMITS.maxDurationS} seconds at 24 or 30 fps.`);
  },
  "motion.setSteps"(raw: unknown, ctx: MotionIntentCtx): MakerActResult {
    const p = SetSteps.safeParse(raw);
    return p.success ? run(ctx, [p.data.nodeId], () => { setAnim(ctx.doc, p.data.nodeId, p.data.steps, LOCAL); return "Steps changed"; }) : fail(p.error.issues[0]?.message ?? "Those steps are not valid.");
  },
  "motion.clearNode"(raw: unknown, ctx: MotionIntentCtx): MakerActResult {
    const p = ClearNode.safeParse(raw);
    return p.success ? run(ctx, [p.data.nodeId], () => { setAnim(ctx.doc, p.data.nodeId, null, LOCAL); return "Animation cleared"; }) : fail("Pick a layer to clear.");
  },
  "motion.loop"(raw: unknown, ctx: MotionIntentCtx): MakerActResult {
    const p = Loop.safeParse(raw);
    if (!p.success || !ctx.player) return fail("The player is not open.");
    ctx.player.setLoop(p.data.on);
    return { ok: true, status: p.data.on ? "Loop on" : "Loop off" };
  },
  "motion.render": (_raw: unknown, ctx: MotionIntentCtx) => runAsync(ctx, ctx.render, "Rendering is not available here.", "The render did not start."),
  "motion.poster"(raw: unknown, ctx: MotionIntentCtx): Promise<MakerActResult> {
    const p = Poster.safeParse(raw ?? {});
    return p.success ? runAsync(ctx, ctx.poster ? () => ctx.poster!(p.data.t ?? ctx.player?.time ?? 0) : undefined, "Posters are not available here.", "The poster did not export.") : Promise.resolve(fail("Pick a time inside the frame."));
  },
} as const;
export type MotionIntentName = keyof typeof motionIntents;
