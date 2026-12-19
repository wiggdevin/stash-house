/** Observer motion: timed contact sheet of the source clip behind a selected video/GIF layer or card. */
import type * as Y from "yjs";
import { deletedGroup, get, layerBindingProblem } from "@stash/doc";
import { resolveFfmpeg } from "@stash/maker/clip";
import type { LayerNode, MediaRef, NativeNode, StashItem } from "@stash/schema";
import type { MotionViewArgs, PixelOutcome } from "@stash/agent/remote";
import { MOTION_LIMITS, MOTION_REFUSALS, type MotionRefusal } from "@/contracts/live-canvas";
import { findItem } from "@/library/server/catalog";
import { snapshotFromDoc } from "@/library/server/export/frame-source";
import { inspectImage } from "../providers/types";
import { sampleMotionResult, type MotionSample } from "../motion-samples";
import { resolveVideoMedia, VIDEO_MIMES } from "../sources";
import { VIEW_MAX_BYTES, VIEW_MAX_SIDE } from "../view";
import * as review from "./review-frame";
import { serveView, type PixelContext } from "./observer-pixels";
import { personalScope } from "./setup-plan";
import { ConnectError, sha256 } from "./shared";

type Target = { canvasId: string; nodeId: string; nodeType: "layer" | "item"; window: MotionViewArgs["window"] | null };
type Sheet = { sample: MotionSample; width: number; height: number; sourceRevision: string };
type Json = Record<string, unknown> & { id: string; type?: string; parentId?: string | null; visible?: boolean; opacity?: number; itemId?: string; part?: string | null };

class Refused extends Error { constructor(readonly code: MotionRefusal) { super(code); } }
const refused = (code: MotionRefusal): never => { throw new Refused(code); };
const shown = (n: Json) => n.visible !== false && (n.opacity ?? 1) > 0;
const isClip = (mime: string) => VIDEO_MIMES.has(mime);
const CLIP_ASSET_KINDS: readonly string[] = ["video", "gif", "image"];

function inVisibleGroup(doc: Y.Doc, parentId: string | null | undefined): boolean {
  if (!parentId || deletedGroup(doc, parentId)) return true;
  const section = get<Json>(doc, "sections", parentId);
  return !!section && section.visible !== false;
}
function cardPlaceVisible(doc: Y.Doc, parentId: string | null | undefined): boolean {
  if (inVisibleGroup(doc, parentId)) return true;
  const source = get<Json>(doc, "artboards", parentId!);
  return source?.type === "item" && shown(source) && inVisibleGroup(doc, source.parentId);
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
  if (node?.type === "item") return shown(node) && cardPlaceVisible(doc, node.parentId) ? { node, nodeType: "item" } : { refusal: "not_one_clip" };
  return { refusal: "not_one_clip" };
}

function cardRef(item: StashItem, part: string | null): MediaRef | null {
  if (!part) return (item.payload as { media?: MediaRef | null }).media ?? null;
  const m = /^assets\[(\d+)\]$/.exec(part), asset = m ? item.assets[Number(m[1])] : undefined;
  return asset && CLIP_ASSET_KINDS.includes(asset.kind) ? asset.media : null;
}

function mediaOf(ref: MediaRef, store: ReturnType<typeof review.assertOwnerCanvas>) {
  try { return review.resolveLocalMedia(ref, store, "The clip"); }
  catch (e) { if (e instanceof review.MediaUnavailableError) return refused("no_local_source"); throw e; }
}
function finish(item: StashItem, resolved: { file: review.FileEvidence; mime: string }, source: Record<string, unknown>) {
  if (resolved.file.size > MOTION_LIMITS.inputMaxBytes) return refused("too_large");
  return { file: resolved.file, mime: resolved.mime, source: { ...source, rights: item.rights } };
}

function proveSource(doc: Y.Doc, canvasId: string, nodeId: string, nodeType: "layer" | "item") {
  const store = review.assertOwnerCanvas({ canvasId, scope: personalScope() });
  const node = get<Json>(doc, "artboards", nodeId);
  if (!node || node.type !== nodeType || !node.itemId) return refused("not_one_clip");
  const part = (node.part ?? null) as string | null;
  if (nodeType === "layer") {
    const layer = node as unknown as LayerNode;
    if ((layer.media as MediaRef).root === "remote") return refused("no_local_source");
    const item = findItem(layer.itemId, store) ?? refused("not_one_clip");
    if (layerBindingProblem(layer, item as never)) return refused("not_one_clip");
    review.assertCleared(item);
    const resolved = mediaOf(layer.media, store);
    if (!isClip(resolved.mime)) return refused("not_one_clip");
    return finish(item, resolved, { nodeType, itemId: item.id, part, mediaKind: layer.mediaKind, ref: layer.media });
  }
  const item = findItem(node.itemId, store) ?? refused("not_one_clip");
  review.assertCleared(item);
  const video = resolveVideoMedia(item, part, store);
  if (video?.kind === "remote") return refused("no_local_source");
  if (!video) {
    const media = cardRef(item, part);
    if (!media) return refused("not_one_clip");
    return refused(isClip(mediaOf(media, store).mime) ? "no_local_source" : "not_one_clip");
  }
  const ref = cardRef(item, part)!, resolved = mediaOf(ref, store);
  if (resolved.file.absolutePath !== video.file || !isClip(resolved.mime)) return refused("not_one_clip");
  return finish(item, resolved, { nodeType, itemId: item.id, part, ref });
}

async function prove(read: () => Y.Doc, target: Target, signal: AbortSignal) {
  const p = proveSource(read(), target.canvasId, target.nodeId, target.nodeType);
  let digest: string;
  try { digest = await review.digestBounded(p.file.absolutePath, p.file.size, signal); }
  catch (e) {
    if (signal.aborted || !(e instanceof ConnectError)) throw e;
    return refused(e.status === 409 ? "stale_revision" : "no_local_source");
  }
  if (review.canonical(proveSource(read(), target.canvasId, target.nodeId, target.nodeType)) !== review.canonical(p)) return refused("stale_revision");
  return { identity: sha256(review.canonical({ source: p.source, mime: p.mime, file: p.file, digest })), file: p.file };
}

function failure(e: unknown): MotionRefusal {
  if (e instanceof Refused) return e.code;
  if (e instanceof review.NotClearedError) return "not_cleared";
  if (e instanceof ConnectError) {
    if (e.status === 413) return "too_large";
    if (e.status === 409) return "stale_revision";
    if (e.status === 429) return "busy";
  }
  return "render_failed";
}

export function viewLiveMotion(ctx: PixelContext, args: MotionViewArgs): Promise<PixelOutcome> {
  return serveView<MotionViewArgs, Target, Sheet, MotionRefusal>(ctx, args, {
    refusals: MOTION_REFUSALS,
    target(doc, tab, a, key) {
      const found = selectedNode(doc, tab.selectedIds, tab.overflow);
      if ("refusal" in found) return found;
      try { proveSource(doc, key.canvasId, found.node.id, found.nodeType); } catch (e) { return { refusal: failure(e) }; }
      if (!resolveFfmpeg()) return { refusal: "sampler_unavailable" };
      const window = a.window ? { startMs: a.window.startMs, endMs: a.window.endMs } : null;
      return {
        key: `motion\u0000${key.canvasId}\u0000${found.node.id}\u0000${tab.revision}\u0000${window ? `${window.startMs}-${window.endMs}` : "-"}`,
        target: { canvasId: key.canvasId, nodeId: found.node.id, nodeType: found.nodeType, window },
      };
    },
    async work(target, read, signal) {
      const before = await prove(read, target, signal);
      const out = await sampleMotionResult(before.file.absolutePath, target.window ?? undefined, signal, MOTION_LIMITS.inputMaxBytes);
      if (!out.ok) {
        return refused(out.reason === "unavailable" ? "sampler_unavailable" : out.reason === "too_large" ? "too_large" : out.reason === "window_empty" ? "window_empty" : "render_failed");
      }
      if ((await prove(read, target, signal)).identity !== before.identity) return refused("stale_revision");
      if (out.jpeg.byteLength > VIEW_MAX_BYTES) return refused("too_large");
      const info = inspectImage(out.jpeg);
      if (!info || info.mime !== "image/jpeg" || Math.max(info.width, info.height) > VIEW_MAX_SIDE) return refused("render_failed");
      return { sample: { jpeg: out.jpeg, motion: out.motion }, width: info.width, height: info.height, sourceRevision: sha256(`motion-source\u0000${before.identity}`) };
    },
    failure,
    success(a, _tab, target, sheet) {
      const { kind: _kind, ...motion } = sheet.sample.motion;
      return {
        meta: {
          tabId: a.tabId, nodeId: target.nodeId, nodeType: target.nodeType, revision: a.revision, cursor: a.cursor,
          evidenceOf: "source_clip", window: target.window, width: sheet.width, height: sheet.height, sourceRevision: sheet.sourceRevision, ...motion,
        },
        image: { mimeType: "image/jpeg", data: sheet.sample.jpeg.toString("base64") },
      };
    },
  });
}
