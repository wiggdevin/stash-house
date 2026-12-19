import type * as Y from "yjs";
import { deletedGroup, get, layerBindingProblem } from "@stash/doc";
import { resolveFfmpeg } from "@stash/maker/clip";
import { frameCount } from "@stash/maker/motion";
import { ANIM_PROPS, MOTION_DEFAULTS, MotionDurationSchema, MotionFpsSchema, NodeAnimSchema, poseAt, type LayerNode, type MediaRef, type NativeNode, type NodeAnim, type StashItem } from "@stash/schema";
import type { MotionViewArgs, PixelOutcome } from "@stash/agent/remote";
import { FRAME_MOTION_LIMITS, FRAME_MOTION_REFUSALS, FRAME_MOTION_VIDEO_NOTE, MOTION_LIMITS, MOTION_REFUSALS, type FrameMotionRefusal, type MotionRefusal } from "@/contracts/live-canvas";
import { findItem } from "@/library/server/catalog";
import { sheetLayout, type SheetLayout } from "@/library/server/export/frame-motion-html";
import { snapshotFromDoc } from "@/library/server/export/frame-source";
import { IMAGE_MIN_SIDE, inspectImage } from "../providers/types";
import { sampleMotionResult, type MotionSample } from "../motion-samples";
import { resolveVideoMedia, VIDEO_MIMES } from "../sources";
import { VIEW_MAX_BYTES, VIEW_MAX_SIDE } from "../view";
import * as review from "./review-frame";
import { frameRefusalOf, readFrameSnap, selectFrameTarget, serveView, type PixelContext } from "./observer-pixels";
import { personalScope } from "./setup-plan";
import { ConnectError, sha256 } from "./shared";

type Window = { startMs: number; endMs: number };
type ClipTarget = { canvasId: string; nodeId: string; nodeType: "layer" | "item"; window: Window | null };
type ClipSheet = { sample: MotionSample; width: number; height: number; sourceRevision: string };
type Json = Record<string, unknown> & { id: string; type?: string; parentId?: string | null; visible?: boolean; opacity?: number; itemId?: string; part?: string | null };

class Refused extends Error { constructor(readonly code: MotionRefusal) { super(code); } }
const refused = (code: MotionRefusal): never => { throw new Refused(code); };
const shown = (n: Json) => n.visible !== false && (n.opacity ?? 1) > 0;
const isClip = (mime: string) => VIDEO_MIMES.has(mime);
const windowOf = (a: MotionViewArgs): Window | null => (a.window ? { startMs: a.window.startMs, endMs: a.window.endMs } : null);
const windowKey = (w: Window | null) => (w ? `${w.startMs}-${w.endMs}` : "-");

function inVisibleGroup(doc: Y.Doc, parentId: string | null | undefined): boolean {
  if (!parentId || deletedGroup(doc, parentId)) return true;
  const s = get<Json>(doc, "sections", parentId);
  return !!s && s.visible !== false;
}

function selectedNode(doc: Y.Doc, ids: readonly string[], overflow: number): { node: Json; nodeType: "layer" | "item" } | { refusal: MotionRefusal } {
  if (overflow > 0) return { refusal: "not_one_clip" };
  if (!ids.length) return { refusal: "no_selection" };
  if (ids.length !== 1) return { refusal: "not_one_clip" };
  const node = get<Json>(doc, "artboards", ids[0]!);
  if (node?.type === "layer") {
    const raw = node.parentId ? snapshotFromDoc(doc, node.parentId) : null;
    if (!raw) return { refusal: "not_one_clip" };
    const snap = review.visibleSnapshot(raw);
    try { review.assertDrawable(snap); } catch { return { refusal: "not_one_clip" }; }
    return snap.children.some((n: NativeNode) => n.id === node.id) ? { node, nodeType: "layer" } : { refusal: "not_one_clip" };
  }
  if (node?.type === "item") {
    const src = node.parentId ? get<Json>(doc, "artboards", node.parentId) : undefined;
    return shown(node) && (inVisibleGroup(doc, node.parentId) || (src?.type === "item" && shown(src) && inVisibleGroup(doc, src.parentId))) ? { node, nodeType: "item" } : { refusal: "not_one_clip" };
  }
  return { refusal: "not_one_clip" };
}

function cardRef(item: StashItem, part: string | null): MediaRef | null {
  if (!part) return (item.payload as { media?: MediaRef | null }).media ?? null;
  const m = /^assets\[(\d+)\]$/.exec(part), asset = m ? item.assets[Number(m[1])] : undefined;
  return asset && ["video", "gif", "image"].includes(asset.kind) ? asset.media : null;
}

const mediaOf = (ref: MediaRef, store: ReturnType<typeof review.assertOwnerCanvas>) => {
  try { return review.resolveLocalMedia(ref, store, "The clip"); }
  catch (e) { if (e instanceof review.MediaUnavailableError) return refused("no_local_source"); throw e; }
};

function proveSource(doc: Y.Doc, canvasId: string, nodeId: string, nodeType: "layer" | "item") {
  const store = review.assertOwnerCanvas({ canvasId, scope: personalScope() }), node = get<Json>(doc, "artboards", nodeId);
  if (!node || node.type !== nodeType || !node.itemId) return refused("not_one_clip");
  const part = (node.part ?? null) as string | null;
  if (nodeType === "layer" && ((node as unknown as LayerNode).media as MediaRef).root === "remote") return refused("no_local_source");
  const item = findItem(node.itemId, store) ?? refused("not_one_clip");
  if (nodeType === "layer" && layerBindingProblem(node as unknown as LayerNode, item as never)) return refused("not_one_clip");
  review.assertCleared(item);
  let resolved: { file: review.FileEvidence; mime: string }, source: Record<string, unknown>;
  if (nodeType === "layer") {
    const layer = node as unknown as LayerNode;
    resolved = mediaOf(layer.media, store);
    if (!isClip(resolved.mime)) return refused("not_one_clip");
    source = { nodeType, itemId: item.id, part, mediaKind: layer.mediaKind, ref: layer.media };
  } else {
    const video = resolveVideoMedia(item, part, store);
    if (video?.kind === "remote") return refused("no_local_source");
    if (!video) { const media = cardRef(item, part); return refused(media && isClip(mediaOf(media, store).mime) ? "no_local_source" : "not_one_clip"); }
    const ref = cardRef(item, part)!; resolved = mediaOf(ref, store);
    if (resolved.file.absolutePath !== video.file || !isClip(resolved.mime)) return refused("not_one_clip");
    source = { nodeType, itemId: item.id, part, ref };
  }
  if (resolved.file.size > MOTION_LIMITS.inputMaxBytes) return refused("too_large");
  return { file: resolved.file, mime: resolved.mime, source: { ...source, rights: item.rights } };
}

async function prove(read: () => Y.Doc, target: ClipTarget, signal: AbortSignal) {
  const p = proveSource(read(), target.canvasId, target.nodeId, target.nodeType);
  let digest: string;
  try { digest = await review.digestBounded(p.file.absolutePath, p.file.size, signal); }
  catch (e) { if (signal.aborted || !(e instanceof ConnectError)) throw e; return refused(e.status === 409 ? "stale_revision" : "no_local_source"); }
  if (review.canonical(proveSource(read(), target.canvasId, target.nodeId, target.nodeType)) !== review.canonical(p)) return refused("stale_revision");
  return { identity: sha256(review.canonical({ source: p.source, mime: p.mime, file: p.file, digest })), file: p.file };
}

const SAMPLE_REASON = { unavailable: "sampler_unavailable", too_large: "too_large", window_empty: "window_empty", failed: "render_failed" } as const;
const clipFailure = (e: unknown): MotionRefusal => { if (e instanceof Refused) return e.code; const r = frameRefusalOf(e); return r === "not_one_frame" ? "render_failed" : r; };

export function viewLiveMotion(ctx: PixelContext, args: MotionViewArgs): Promise<PixelOutcome> {
  return serveView<MotionViewArgs, ClipTarget, ClipSheet, MotionRefusal>(ctx, args, {
    refusals: MOTION_REFUSALS,
    target(doc, tab, a, key) {
      const found = selectedNode(doc, tab.selectedIds, tab.overflow);
      if ("refusal" in found) return found;
      try { proveSource(doc, key.canvasId, found.node.id, found.nodeType); } catch (e) { return { refusal: clipFailure(e) }; }
      if (!resolveFfmpeg()) return { refusal: "sampler_unavailable" };
      const window = windowOf(a);
      return { key: `motion\u0000${key.canvasId}\u0000${found.node.id}\u0000${tab.revision}\u0000${windowKey(window)}`, target: { canvasId: key.canvasId, nodeId: found.node.id, nodeType: found.nodeType, window } };
    },
    async work(target, read, signal) {
      const before = await prove(read, target, signal), out = await sampleMotionResult(before.file.absolutePath, target.window ?? undefined, signal, MOTION_LIMITS.inputMaxBytes);
      if (!out.ok) return refused(SAMPLE_REASON[out.reason]);
      if ((await prove(read, target, signal)).identity !== before.identity) return refused("stale_revision");
      if (out.jpeg.byteLength > VIEW_MAX_BYTES) return refused("too_large");
      const info = inspectImage(out.jpeg);
      if (!info || info.mime !== "image/jpeg" || Math.max(info.width, info.height) > VIEW_MAX_SIDE) return refused("render_failed");
      return { sample: { jpeg: out.jpeg, motion: out.motion }, width: info.width, height: info.height, sourceRevision: sha256(`motion-source\u0000${before.identity}`) };
    },
    failure: clipFailure,
    success(a, _tab, target, sheet) {
      const { kind: _kind, ...motion } = sheet.sample.motion;
      return { meta: { tabId: a.tabId, nodeId: target.nodeId, nodeType: target.nodeType, revision: a.revision, cursor: a.cursor, evidenceOf: "source_clip", window: target.window, width: sheet.width, height: sheet.height, sourceRevision: sheet.sourceRevision, ...motion }, image: { mimeType: "image/jpeg", data: sheet.sample.jpeg.toString("base64") } };
    },
  });
}

type Animated = { id: string; type: string; anim: NodeAnim };
type Timing = { durationS: number; fps: number };
type FrameTarget = Timing & { canvasId: string; frameId: string; window: Window | null; timesMs: number[]; layout: SheetLayout; animated: Animated[]; videoLayers: number };
type FrameSheet = { frameRevision: string; image: { width: number; height: number; data: string } };
const r3 = (n: number) => Math.round(n * 1000) / 1000;

function tileTimes(t: Timing, window: Window | null): number[] {
  const { startMs, endMs } = window ?? { startMs: 0, endMs: Math.round(t.durationS * 1000) }, at = (i: number) => (i * 1000) / t.fps;
  const grid = Array.from({ length: frameCount(t.durationS, t.fps) }, (_, i) => i).filter((i) => startMs <= at(i) && at(i) < endMs);
  const tiles = Math.min(FRAME_MOTION_LIMITS.tiles, grid.length);
  return Array.from({ length: tiles }, (_, j) => grid[tiles === 1 ? 0 : Math.round((j * (grid.length - 1)) / (tiles - 1))]!).map((i) => Math.min(Math.floor(at(i) + 1e-6), endMs - 1));
}

export function viewLiveFrameMotion(ctx: PixelContext, args: MotionViewArgs): Promise<PixelOutcome> {
  return serveView<MotionViewArgs, FrameTarget, FrameSheet, FrameMotionRefusal>(ctx, args, {
    refusals: FRAME_MOTION_REFUSALS,
    target(doc, tab, a, { canvasId }) {
      const snap = selectFrameTarget(doc, tab, review.intervalSnapshot);
      if ("refusal" in snap) return snap;
      if (snap.frame.makeType !== "motion") return { refusal: "not_animated" };
      const d = MotionDurationSchema.safeParse(snap.frame.durationS === undefined ? MOTION_DEFAULTS.durationS : snap.frame.durationS);
      const f = MotionFpsSchema.safeParse(snap.frame.fps === undefined ? MOTION_DEFAULTS.fps : snap.frame.fps);
      if (!d.success || !f.success) return { refusal: "render_failed" };
      const animated: Animated[] = [];
      for (const n of snap.children) {
        if (n.anim === undefined) continue;
        const anim = NodeAnimSchema.safeParse(n.anim);
        if (!anim.success) return { refusal: "render_failed" };
        if (anim.data.length) animated.push({ id: n.id, type: n.type, anim: anim.data });
      }
      if (!animated.length) return { refusal: "not_animated" };
      const timing = { durationS: d.data, fps: f.data }, window = windowOf(a), timesMs = tileTimes(timing, window);
      if (!timesMs.length) return { refusal: "window_empty" };
      const layout = sheetLayout(snap.frame, timesMs.length);
      if (Math.min(layout.tile.width, layout.tile.height) < IMAGE_MIN_SIDE) return { refusal: "too_large" };
      const frameId = snap.frame.id, videoLayers = snap.children.filter((n) => n.type === "layer" && n.mediaKind === "video").length;
      return { key: `frame-motion\u0000${canvasId}\u0000${frameId}\u0000${tab.revision}\u0000${windowKey(window)}`, target: { ...timing, canvasId, frameId, window, timesMs, layout, animated, videoLayers } };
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
          evidenceOf: "rendered_frame", durationMs: Math.round(t.durationS * 1000), fps: t.fps, window: t.window, coverage: t.window ? "window" : "timeline",
          frameTimesMs: t.timesMs, grid: { cols: t.layout.cols, rows: t.layout.rows }, tile: t.layout.tile, width: image.width, height: image.height,
          animated: listed.map(({ id, type, anim }) => ({ id, type, props: ANIM_PROPS.filter((p) => anim.some((s) => s.prop === p)), steps: anim.map((s) => ({ prop: s.prop, tMs: Math.round(s.t * 1000), durMs: Math.round(s.dur * 1000), from: s.from, to: s.to, ease: s.ease })) })),
          animatedOverflow: t.animated.length - listed.length,
          poses: t.timesMs.map((tMs) => ({ tMs, nodes: listed.map(({ id, anim }) => { const p = poseAt(anim, tMs / 1000); return { id, x: r3(p.x), y: r3(p.y), scale: r3(p.scale), rotate: r3(p.rotate), opacity: r3(Math.min(1, Math.max(0, p.opacity))) }; }) })),
          videoLayers: t.videoLayers, ...(t.videoLayers ? { videoNote: FRAME_MOTION_VIDEO_NOTE } : {}),
        },
        image: { mimeType: "image/jpeg", data: image.data },
      };
    },
  });
}
