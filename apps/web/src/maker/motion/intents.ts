/**
 * Intent handlers of the motion panel (make-types spec, the motion intent table). Owner: M1. The rows that name them live
 * in `genui/intents.ts`. Each handler parses its payload, checks every node before the first write (a Yjs transaction
 * does not roll back on a throw), and writes with origin local-user, so one intent is one undo step.
 */
import { frameChildIds, frameChildren, getFrame, LOCAL, setAnim, setTiming } from "@stash/doc";
import { MOTION_LIMITS, MotionPresetSchema, MOTION_PRESET_LABEL, NodeAnimSchema, planPreset, type FrameNode, type NativeNode } from "@stash/schema";
import type * as Y from "yjs";
import { z } from "zod";
import type { MakerActResult } from "../types";
import type { MotionPlayer } from "./player";

export interface MotionIntentCtx {
  doc: Y.Doc;
  frameId: string;
  player?: MotionPlayer;
  /** Starts the MP4 render (the panel's render controller); resolves to the status line. */
  render?: () => Promise<string>;
  /** Exports a PNG at `t`; resolves to the status line. */
  poster?: (t: number) => Promise<string>;
}

const nodeId = z.string().min(1).max(100);
const ApplyPreset = z.strictObject({ preset: MotionPresetSchema, nodeIds: z.array(nodeId).min(1).max(48), stagger: z.number().min(0).max(2).optional() });
const SetTiming = z.strictObject({ durationS: z.number().min(MOTION_LIMITS.minDurationS).max(MOTION_LIMITS.maxDurationS).optional(), fps: z.union([z.literal(24), z.literal(30)]).optional() });
const SetSteps = z.strictObject({ nodeId, steps: NodeAnimSchema });
const ClearNode = z.strictObject({ nodeId });
const Loop = z.strictObject({ on: z.boolean() });
const Poster = z.strictObject({ t: z.number().min(0).max(MOTION_LIMITS.maxDurationS).optional() });

const fail = (reason: string): MakerActResult => ({ ok: false, reason });
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

function motionFrame(ctx: MotionIntentCtx): FrameNode | null {
  const f = getFrame(ctx.doc, ctx.frameId);
  return f && f.makeType === "motion" ? f : null;
}

/**
 * Every id is an unlocked node of an unlocked frame, or the reason it is not (in words, no ids). Locking a frame does not
 * lock its layers, so the frame is checked here as setTiming checks it (audit wave 3).
 */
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

/** Run `fn`, turning a thrown error into a failed result with its message. */
function attempt(fn: () => string): MakerActResult {
  try {
    return { ok: true, status: fn() };
  } catch (e) {
    return fail(e instanceof Error ? e.message : "That did not work.");
  }
}

/**
 * The nodes a preset goes on when the person picked none: the selected nodes of this frame, else every unlocked node
 * that is not a full-frame background, top to bottom (so a stagger reads down the frame).
 */
export function presetTargets(frame: Pick<FrameNode, "left" | "top" | "width" | "height">, kids: readonly NativeNode[], selected: readonly string[]): NativeNode[] {
  const sel = kids.filter((n) => selected.includes(n.id) && !n.locked);
  if (sel.length) return sel;
  const covers = (n: NativeNode) => n.width >= frame.width * 0.98 && n.height >= frame.height * 0.98;
  return kids.filter((n) => !n.locked && !covers(n)).sort((a, b) => a.top - a.height / 2 - (b.top - b.height / 2) || a.left - b.left);
}

export const motionIntents = {
  "motion.applyPreset"(raw: unknown, ctx: MotionIntentCtx): MakerActResult {
    const p = ApplyPreset.safeParse(raw);
    if (!p.success) return fail("That preset is not one of the motion presets.");
    if (!motionFrame(ctx)) return fail("Select a motion frame first.");
    const bad = checkNodes(ctx, p.data.nodeIds);
    if (bad) return fail(bad);
    const planned = planPreset(p.data.preset, p.data.nodeIds, p.data.stagger);
    if (!planned.ok) return fail(planned.error[0]!.toUpperCase() + planned.error.slice(1) + ".");
    return attempt(() => {
      ctx.doc.transact(() => {
        for (const { nodeId, steps } of planned.plan) setAnim(ctx.doc, nodeId, steps, LOCAL);
      }, LOCAL);
      return `${MOTION_PRESET_LABEL[p.data.preset]} on ${plural(p.data.nodeIds.length, "layer")}`;
    });
  },
  "motion.setTiming"(raw: unknown, ctx: MotionIntentCtx): MakerActResult {
    const p = SetTiming.safeParse(raw);
    if (!p.success) return fail(`A motion frame runs ${MOTION_LIMITS.minDurationS} to ${MOTION_LIMITS.maxDurationS} seconds at 24 or 30 fps.`);
    if (!motionFrame(ctx)) return fail("Select a motion frame first.");
    return attempt(() => {
      setTiming(ctx.doc, ctx.frameId, p.data, LOCAL);
      return "Timing changed";
    });
  },
  "motion.setSteps"(raw: unknown, ctx: MotionIntentCtx): MakerActResult {
    const p = SetSteps.safeParse(raw);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Those steps are not valid.");
    if (!motionFrame(ctx)) return fail("Select a motion frame first.");
    const bad = checkNodes(ctx, [p.data.nodeId]);
    if (bad) return fail(bad);
    return attempt(() => {
      setAnim(ctx.doc, p.data.nodeId, p.data.steps, LOCAL);
      return "Steps changed";
    });
  },
  "motion.clearNode"(raw: unknown, ctx: MotionIntentCtx): MakerActResult {
    const p = ClearNode.safeParse(raw);
    if (!p.success) return fail("Pick a layer to clear.");
    if (!motionFrame(ctx)) return fail("Select a motion frame first.");
    const bad = checkNodes(ctx, [p.data.nodeId]);
    if (bad) return fail(bad);
    return attempt(() => {
      setAnim(ctx.doc, p.data.nodeId, null, LOCAL);
      return "Animation cleared";
    });
  },
  "motion.loop"(raw: unknown, ctx: MotionIntentCtx): MakerActResult {
    const p = Loop.safeParse(raw);
    if (!p.success || !ctx.player) return fail("The player is not open.");
    ctx.player.setLoop(p.data.on);
    return { ok: true, status: p.data.on ? "Loop on" : "Loop off" };
  },
  async "motion.render"(_raw: unknown, ctx: MotionIntentCtx): Promise<MakerActResult> {
    if (!motionFrame(ctx)) return fail("Select a motion frame first.");
    if (!ctx.render) return fail("Rendering is not available here.");
    try {
      return { ok: true, status: await ctx.render() };
    } catch (e) {
      return fail(e instanceof Error ? e.message : "The render did not start.");
    }
  },
  async "motion.poster"(raw: unknown, ctx: MotionIntentCtx): Promise<MakerActResult> {
    const p = Poster.safeParse(raw ?? {});
    if (!p.success) return fail("Pick a time inside the frame.");
    if (!motionFrame(ctx)) return fail("Select a motion frame first.");
    if (!ctx.poster) return fail("Posters are not available here.");
    try {
      return { ok: true, status: await ctx.poster(p.data.t ?? ctx.player?.time ?? 0) };
    } catch (e) {
      return fail(e instanceof Error ? e.message : "The poster did not export.");
    }
  },
} as const;
export type MotionIntentName = keyof typeof motionIntents;
