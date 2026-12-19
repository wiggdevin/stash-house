/** Rendered frame motion: contact sheet + timeline steps/poses for a selected motion frame. */
import { frameCount } from "@stash/maker/motion";
import { ANIM_PROPS, MOTION_DEFAULTS, MotionDurationSchema, MotionFpsSchema, NodeAnimSchema, poseAt, type NodeAnim } from "@stash/schema";
import type { MotionViewArgs, PixelOutcome } from "@stash/agent/remote";
import { FRAME_MOTION_LIMITS, FRAME_MOTION_REFUSALS, FRAME_MOTION_VIDEO_NOTE, type FrameMotionRefusal } from "@/contracts/live-canvas";
import { sheetLayout, type SheetLayout } from "@/library/server/export/frame-motion-html";
import type { FrameSnapshot } from "@/library/server/export/frame-source";
import { IMAGE_MIN_SIDE } from "../providers/types";
import * as review from "./review-frame";
import { frameRefusalOf, readFrameSnap, selectFrameTarget, serveView, type PixelContext } from "./observer-pixels";
import { personalScope } from "./setup-plan";

type Window = { startMs: number; endMs: number };
type Animated = { id: string; type: string; anim: NodeAnim };
type Timing = { durationS: number; fps: number };
type Target = Timing & { canvasId: string; frameId: string; window: Window | null; timesMs: number[]; layout: SheetLayout; animated: Animated[]; videoLayers: number };
type Sheet = { frameRevision: string; image: { width: number; height: number; data: string } };

function timingOf({ durationS, fps }: FrameSnapshot["frame"]): Timing | null {
  const d = MotionDurationSchema.safeParse(durationS === undefined ? MOTION_DEFAULTS.durationS : durationS);
  const f = MotionFpsSchema.safeParse(fps === undefined ? MOTION_DEFAULTS.fps : fps);
  return d.success && f.success ? { durationS: d.data, fps: f.data } : null;
}

function animatedOf({ children }: FrameSnapshot): Animated[] | null {
  const out: Animated[] = [];
  for (const n of children) {
    if (n.anim === undefined) continue;
    const anim = NodeAnimSchema.safeParse(n.anim);
    if (!anim.success) return null;
    if (anim.data.length) out.push({ id: n.id, type: n.type, anim: anim.data });
  }
  return out;
}

const durationMsOf = ({ durationS }: Timing) => Math.round(durationS * 1000);
const r3 = (n: number) => Math.round(n * 1000) / 1000;

function tileTimes(timing: Timing, window: Window | null): number[] {
  const { startMs, endMs } = window ?? { startMs: 0, endMs: durationMsOf(timing) };
  const at = (i: number) => (i * 1000) / timing.fps;
  const grid = Array.from({ length: frameCount(timing.durationS, timing.fps) }, (_, i) => i).filter((i) => startMs <= at(i) && at(i) < endMs);
  const tiles = Math.min(FRAME_MOTION_LIMITS.tiles, grid.length);
  return Array.from({ length: tiles }, (_, j) => grid[tiles === 1 ? 0 : Math.round((j * (grid.length - 1)) / (tiles - 1))]!)
    .map((i) => Math.min(Math.floor(at(i) + 1e-6), endMs - 1));
}

function reportedPose({ id, anim }: Animated, tMs: number) {
  const p = poseAt(anim, tMs / 1000);
  return { id, x: r3(p.x), y: r3(p.y), scale: r3(p.scale), rotate: r3(p.rotate), opacity: r3(Math.min(1, Math.max(0, p.opacity))) };
}

export function viewLiveFrameMotion(ctx: PixelContext, args: MotionViewArgs): Promise<PixelOutcome> {
  return serveView<MotionViewArgs, Target, Sheet, FrameMotionRefusal>(ctx, args, {
    refusals: FRAME_MOTION_REFUSALS,
    target(doc, tab, a, { canvasId }) {
      const snap = selectFrameTarget(doc, tab, review.intervalSnapshot);
      if ("refusal" in snap) return snap;
      if (snap.frame.makeType !== "motion") return { refusal: "not_animated" };
      const timing = timingOf(snap.frame), animated = animatedOf(snap);
      if (!timing || !animated) return { refusal: "render_failed" };
      if (!animated.length) return { refusal: "not_animated" };
      const window = a.window ? { startMs: a.window.startMs, endMs: a.window.endMs } : null;
      const timesMs = tileTimes(timing, window);
      if (!timesMs.length) return { refusal: "window_empty" };
      const layout = sheetLayout(snap.frame, timesMs.length);
      if (Math.min(layout.tile.width, layout.tile.height) < IMAGE_MIN_SIDE) return { refusal: "too_large" };
      const frameId = snap.frame.id, videoLayers = snap.children.filter((n) => n.type === "layer" && n.mediaKind === "video").length;
      return {
        key: `frame-motion\u0000${canvasId}\u0000${frameId}\u0000${tab.revision}\u0000${window ? `${window.startMs}-${window.endMs}` : "-"}`,
        target: { ...timing, canvasId, frameId, window, timesMs, layout, animated, videoLayers },
      };
    },
    async work({ canvasId, frameId, timesMs, layout }, read, signal) {
      const out = await review.renderFrameMotion({ canvasId, frameId, scope: personalScope(), origin: ctx.origin, signal }, readFrameSnap(read, frameId), timesMs, { width: layout.width, height: layout.height });
      return { frameRevision: out.revision, image: out.image };
    },
    failure: frameRefusalOf,
    success(a, tab, t, { frameRevision, image }) {
      const listed = t.animated.slice(0, FRAME_MOTION_LIMITS.nodes);
      return {
        meta: {
          tabId: a.tabId, frameId: t.frameId, selectedIds: [...tab.selectedIds], revision: a.revision, frameRevision, cursor: a.cursor,
          evidenceOf: "rendered_frame", durationMs: durationMsOf(t), fps: t.fps, window: t.window, coverage: t.window ? "window" : "timeline",
          frameTimesMs: t.timesMs, grid: { cols: t.layout.cols, rows: t.layout.rows }, tile: t.layout.tile, width: image.width, height: image.height,
          animated: listed.map(({ id, type, anim }) => ({
            id, type, props: ANIM_PROPS.filter((p) => anim.some((s) => s.prop === p)),
            steps: anim.map((s) => ({ prop: s.prop, tMs: Math.round(s.t * 1000), durMs: Math.round(s.dur * 1000), from: s.from, to: s.to, ease: s.ease })),
          })),
          animatedOverflow: t.animated.length - listed.length,
          poses: t.timesMs.map((tMs) => ({ tMs, nodes: listed.map((n) => reportedPose(n, tMs)) })),
          videoLayers: t.videoLayers, ...(t.videoLayers ? { videoNote: FRAME_MOTION_VIDEO_NOTE } : {}),
        },
        image: { mimeType: "image/jpeg", data: image.data },
      };
    },
  });
}
