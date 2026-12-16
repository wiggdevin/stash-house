/**
 * Rendered frame motion (2026-12-13): view_live_frame_motion for an observer pairing created with `pixels: true,
 * motion: true`. One contact sheet of the one motion frame the owner selected in the active tab (or whose layers are
 * selected), drawn at up to FRAME_MOTION_LIMITS.tiles times of its own timeline, with each animated layer's steps and
 * its pose at every tile time.
 *
 * It runs through the pixels caller lifecycle and flights (`serveView`). The target (timing, tile times, layout, steps)
 * is computed once from the peer doc at the callers' revision; the flight proves the sources, captures one page and
 * proves them again (`renderFrameMotion`). What is proved and drawn is every child that can be seen at some time, so a
 * layer that rests outside the frame and moves in counts from the start.
 *
 * Document values that reach the response are parsed first: ids, enum names and numbers only, never a name or text.
 */
import { get } from "@stash/doc";
import { frameCount } from "@stash/maker/motion";
import { ANIM_PROPS, MOTION_DEFAULTS, MotionDurationSchema, MotionFpsSchema, NodeAnimSchema, poseAt, type NodeAnim } from "@stash/schema";
import type { MotionViewArgs, PixelOutcome } from "@stash/agent/remote";
import type * as Y from "yjs";
import { FRAME_MOTION_LIMITS, FRAME_MOTION_REFUSALS, FRAME_MOTION_VIDEO_NOTE, type FrameMotionRefusal } from "@/contracts/live-canvas";
import { sheetLayout, type SheetLayout } from "@/library/server/export/frame-motion-html";
import { snapshotFromDoc, type FrameSnapshot } from "@/library/server/export/frame-source";
import { IMAGE_MIN_SIDE } from "../providers/types";
// Read at call time only: some tests mock this module with just the owner-review exports.
import * as review from "./review-frame";
import { ConnectError } from "./broker";
import type { LiveTabView } from "./live-state";
import { serveView, type PixelContext } from "./observer-pixels";
import { personalScope } from "./setup-plan";

type Window = { startMs: number; endMs: number };
type Animated = { id: string; type: string; anim: NodeAnim };
type Timing = { durationS: number; fps: number };
type Target = Timing & { canvasId: string; frameId: string; window: Window | null; timesMs: number[]; layout: SheetLayout; animated: Animated[]; videoLayers: number };
type Sheet = { frameRevision: string; image: { width: number; height: number; data: string } };

/** The frame and its seen-at-some-time children when the selection is that frame, or layers of it and nothing else. */
function selectedFrame(doc: Y.Doc, { selectedIds: ids, overflow }: LiveTabView): FrameSnapshot | { refusal: FrameMotionRefusal } {
  if (overflow > 0) return { refusal: "not_one_frame" };
  if (!ids.length) return { refusal: "no_selection" };
  const first = get<{ id: string; type?: string; parentId?: string }>(doc, "artboards", ids[0]!);
  const frameId = first?.type === "frame" ? first.id : first?.parentId;
  const raw = frameId ? snapshotFromDoc(doc, frameId) : null;
  if (!raw) return { refusal: "not_one_frame" };
  const snap = review.intervalSnapshot(raw);
  try { review.assertDrawable(snap); } catch { return { refusal: "not_one_frame" }; }
  const drawn = new Set(snap.children.map((n) => n.id));
  return (ids.length === 1 && ids[0] === frameId) || ids.every((id) => drawn.has(id)) ? snap : { refusal: "not_one_frame" };
}

/** The frame's length and rate; defaults only for a key that is not set. Null when the document holds a bad value. */
function timingOf({ durationS, fps }: FrameSnapshot["frame"]): Timing | null {
  const d = MotionDurationSchema.safeParse(durationS === undefined ? MOTION_DEFAULTS.durationS : durationS);
  const f = MotionFpsSchema.safeParse(fps === undefined ? MOTION_DEFAULTS.fps : fps);
  return d.success && f.success ? { durationS: d.data, fps: f.data } : null;
}

/** The drawn layers with steps, back to front. Null when the document holds steps the schema refuses. */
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

/**
 * At most FRAME_MOTION_LIMITS.tiles times on the frame grid with startMs <= time < endMs, evenly spread, the first and
 * last included. Whole milliseconds, rounded down but kept in the window; the page and the poses use these values.
 */
function tileTimes(timing: Timing, window: Window | null): number[] {
  const { startMs, endMs } = window ?? { startMs: 0, endMs: durationMsOf(timing) };
  const at = (i: number) => (i * 1000) / timing.fps;
  const grid = Array.from({ length: frameCount(timing.durationS, timing.fps) }, (_, i) => i).filter((i) => startMs <= at(i) && at(i) < endMs);
  const tiles = Math.min(FRAME_MOTION_LIMITS.tiles, grid.length);
  return Array.from({ length: tiles }, (_, j) => grid[tiles === 1 ? 0 : Math.round((j * (grid.length - 1)) / (tiles - 1))]!)
    .map((i) => Math.min(Math.floor(at(i) + 1e-6), endMs - 1));
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
/** The pose as the page draws it (poseCss): 3 decimals, opacity inside 0..1. */
function reportedPose({ id, anim }: Animated, tMs: number) {
  const p = poseAt(anim, tMs / 1000);
  return { id, x: r3(p.x), y: r3(p.y), scale: r3(p.scale), rotate: r3(p.rotate), opacity: r3(Math.min(1, Math.max(0, p.opacity))) };
}

function failure(e: unknown): FrameMotionRefusal {
  if (e instanceof review.NotClearedError) return "not_cleared";
  if (e instanceof ConnectError) {
    if (e.status === 413) return "too_large";
    if (e.status === 409) return "stale_revision";
    if (e.status === 429) return "busy";
    if (e.status === 404) return "not_one_frame";
  }
  return "render_failed";
}

/** Serves one view_live_frame_motion call. Throws (no code) when the caller is not authorized at any boundary. */
export function viewLiveFrameMotion(ctx: PixelContext, args: MotionViewArgs): Promise<PixelOutcome> {
  return serveView<MotionViewArgs, Target, Sheet, FrameMotionRefusal>(ctx, args, {
    refusals: FRAME_MOTION_REFUSALS,
    target(doc, tab, a, { canvasId }) {
      const snap = selectedFrame(doc, tab);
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
      const frameId = snap.frame.id;
      const videoLayers = snap.children.filter((n) => n.type === "layer" && n.mediaKind === "video").length;
      return {
        key: `frame-motion\u0000${canvasId}\u0000${frameId}\u0000${tab.revision}\u0000${window ? `${window.startMs}-${window.endMs}` : "-"}`,
        target: { ...timing, canvasId, frameId, window, timesMs, layout, animated, videoLayers },
      };
    },
    async work({ canvasId, frameId, timesMs, layout }, read, signal) {
      const snap = async () => {
        const now = snapshotFromDoc(read(), frameId);
        if (!now) throw new ConnectError(404, "That frame is not on the canvas any more.");
        return now;
      };
      const out = await review.renderFrameMotion({ canvasId, frameId, scope: personalScope(), origin: ctx.origin, signal }, snap, timesMs, { width: layout.width, height: layout.height });
      return { frameRevision: out.revision, image: out.image };
    },
    failure,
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
