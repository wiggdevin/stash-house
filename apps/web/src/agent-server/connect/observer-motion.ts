/**
 * Observer motion (2026-12-12): view_live_motion for an observer pairing created with `pixels: true, motion: true`. A
 * timed contact sheet of the source clip behind the one video or GIF the owner selected in the active tab: a visible
 * layer in a drawable frame (its bound media), or a visible card (its item's current media, never the layer fields a
 * converted card keeps). Clip or still is decided by the file's sniffed type; a poster is never upgraded to its video.
 *
 * It runs through the pixels caller lifecycle and flights (`serveView`): same authorization boundaries, tab checks,
 * watcher, deadline, capture slot and image count. The flight proves the source (item, binding, rights, local file,
 * size cap, bounded digest), samples it, then proves it again from the same guarded peer doc; any difference is a
 * refusal with no image. The flight's last check (peer live, same revision) runs after the final digest.
 *
 * The sheet is evidence of the source clip, not of the layer as placed, cropped or animated.
 */
import { createHash } from "node:crypto";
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
// Read at call time only: some tests mock this module with just the owner-review exports.
import * as review from "./review-frame";
import { ConnectError } from "./broker";
import { serveView, type PixelContext } from "./observer-pixels";
import { personalScope } from "./setup-plan";

type Target = { canvasId: string; nodeId: string; nodeType: "layer" | "item"; window: MotionViewArgs["window"] | null };
type Proof = { identity: string; file: review.FileEvidence };
type Sheet = { sample: MotionSample; width: number; height: number; sourceRevision: string };

/** A refusal decided while proving the source. */
class Refused extends Error {
  constructor(readonly code: MotionRefusal) { super(code); }
}
const refused = (code: MotionRefusal): never => { throw new Refused(code); };

type Json = Record<string, unknown> & { id: string; type?: string; parentId?: string | null; visible?: boolean; opacity?: number; itemId?: string; part?: string | null };

const shown = (n: Json) => n.visible !== false && (n.opacity ?? 1) > 0;

/** True at the root, in a visible section, or in a group a concurrent peer deleted (the doc model reads it as the root). */
function inVisibleGroup(doc: Y.Doc, parentId: string | null | undefined): boolean {
  if (!parentId || deletedGroup(doc, parentId)) return true;
  const section = get<Json>(doc, "sections", parentId);
  return !!section && section.visible !== false;
}

/** A card's place is visible: its group, or for an exploded part the visible source card it hangs from and that card's group. */
function cardPlaceVisible(doc: Y.Doc, parentId: string | null | undefined): boolean {
  if (inVisibleGroup(doc, parentId)) return true;
  const source = get<Json>(doc, "artboards", parentId!);
  return source?.type === "item" && shown(source) && inVisibleGroup(doc, source.parentId);
}

/** Exactly one selected node that can hold a clip and is visible where it sits, else the refusal. */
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
    return shown(node) && cardPlaceVisible(doc, node.parentId) ? { node, nodeType: "item" } : { refusal: "not_one_clip" };
  }
  return { refusal: "not_one_clip" };
}

const isClip = (mime: string) => VIDEO_MIMES.has(mime);

/** Asset kinds that can hold a clip: the ones `resolveVideoMedia` takes. */
const CLIP_ASSET_KINDS: readonly string[] = ["video", "gif", "image"];

/**
 * The media a card's item offers at `part`, for telling a missing file from a still when the clip lookup finds none.
 * Null for an asset that is not media at all (svg, file, font, pdf).
 */
function cardRef(item: StashItem, part: string | null): MediaRef | null {
  if (part) {
    const m = /^assets\[(\d+)\]$/.exec(part);
    const asset = m ? item.assets[Number(m[1])] : undefined;
    return asset && CLIP_ASSET_KINDS.includes(asset.kind) ? asset.media : null;
  }
  return (item.payload as { media?: MediaRef | null }).media ?? null;
}

/**
 * Item, binding, rights and local file of the node's source, from `doc`. Refuses not_one_clip (gone, unbound, a still),
 * not_cleared, no_local_source (remote, missing) or too_large (over the input cap). No file is read here.
 */
function proveSource(doc: Y.Doc, canvasId: string, nodeId: string, nodeType: "layer" | "item"): { file: review.FileEvidence; mime: string; source: unknown } {
  const store = review.assertOwnerCanvas({ canvasId, scope: personalScope() });
  const node = get<Json>(doc, "artboards", nodeId);
  if (!node || node.type !== nodeType || !node.itemId) return refused("not_one_clip");
  let ref: MediaRef;
  let resolved: { file: review.FileEvidence; mime: string };
  const part = (node.part ?? null) as string | null;
  if (nodeType === "layer") {
    const layer = node as unknown as LayerNode;
    // The schema types layer media as local, but the canvas document is not re-validated on read.
    if ((layer.media as MediaRef).root === "remote") return refused("no_local_source");
    const item = findItem(layer.itemId, store) ?? refused("not_one_clip");
    if (layerBindingProblem(layer, item as never)) return refused("not_one_clip");
    review.assertCleared(item);
    ref = layer.media;
    resolved = mediaOf(ref, store);
    if (!isClip(resolved.mime)) return refused("not_one_clip");
    return finish(item, resolved, { nodeType, itemId: item.id, part, mediaKind: layer.mediaKind, ref });
  }
  const item = findItem(node.itemId, store) ?? refused("not_one_clip");
  review.assertCleared(item);
  const video = resolveVideoMedia(item, part, store);
  if (video?.kind === "remote") return refused("no_local_source");
  if (!video) {
    // No clip: a still, or a clip whose file is missing. Only the file's type can tell, so resolve the ref itself.
    const media = cardRef(item, part);
    if (!media) return refused("not_one_clip");
    resolved = mediaOf(media, store);
    return refused(isClip(resolved.mime) ? "no_local_source" : "not_one_clip");
  }
  ref = cardRef(item, part)!;
  resolved = mediaOf(ref, store);
  if (resolved.file.absolutePath !== video.file || !isClip(resolved.mime)) return refused("not_one_clip");
  return finish(item, resolved, { nodeType, itemId: item.id, part, ref });
}

function mediaOf(ref: MediaRef, store: ReturnType<typeof review.assertOwnerCanvas>): { file: review.FileEvidence; mime: string } {
  try { return review.resolveLocalMedia(ref, store, "The clip"); }
  catch (e) { if (e instanceof review.MediaUnavailableError) return refused("no_local_source"); throw e; }
}

function finish(item: StashItem, resolved: { file: review.FileEvidence; mime: string }, source: Record<string, unknown>) {
  if (resolved.file.size > MOTION_LIMITS.inputMaxBytes) return refused("too_large");
  return { file: resolved.file, mime: resolved.mime, source: { ...source, rights: item.rights } };
}

/**
 * The proof plus the file's bytes: an opaque identity of the source as sampled. The store can change while the digest
 * reads (rights, binding) with no canvas edit, so the synchronous evidence is read again after the digest and must
 * match; a refusal from that second read keeps its own code.
 */
async function prove(read: () => Y.Doc, target: Target, signal: AbortSignal): Promise<Proof> {
  const p = proveSource(read(), target.canvasId, target.nodeId, target.nodeType);
  let digest: string;
  try { digest = await review.digestBounded(p.file.absolutePath, p.file.size, signal); }
  catch (e) {
    if (signal.aborted || !(e instanceof ConnectError)) throw e;
    return refused(e.status === 409 ? "stale_revision" : "no_local_source");
  }
  const again = proveSource(read(), target.canvasId, target.nodeId, target.nodeType);
  if (review.canonical(again) !== review.canonical(p)) return refused("stale_revision");
  const identity = createHash("sha256").update(review.canonical({ source: p.source, mime: p.mime, file: p.file, digest })).digest("hex");
  return { identity, file: p.file };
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

/** Serves one view_live_motion call. Throws (no code) when the caller is not authorized at any boundary. */
export function viewLiveMotion(ctx: PixelContext, args: MotionViewArgs): Promise<PixelOutcome> {
  return serveView<MotionViewArgs, Target, Sheet, MotionRefusal>(ctx, args, {
    refusals: MOTION_REFUSALS,
    target(doc, tab, a, key) {
      const found = selectedNode(doc, tab.selectedIds, tab.overflow);
      if ("refusal" in found) return found;
      // Refuse early what the flight would refuse, before the capture slot is taken.
      try { proveSource(doc, key.canvasId, found.node.id, found.nodeType); }
      catch (e) { return { refusal: failure(e) }; }
      if (!resolveFfmpeg()) return { refusal: "sampler_unavailable" };
      const window = a.window ? { startMs: a.window.startMs, endMs: a.window.endMs } : null;
      const span = window ? `${window.startMs}-${window.endMs}` : "-";
      return {
        key: `motion\u0000${key.canvasId}\u0000${found.node.id}\u0000${tab.revision}\u0000${span}`,
        target: { canvasId: key.canvasId, nodeId: found.node.id, nodeType: found.nodeType, window },
      };
    },
    async work(target, read, signal) {
      const before = await prove(read, target, signal);
      const out = await sampleMotionResult(before.file.absolutePath, target.window ?? undefined, signal, MOTION_LIMITS.inputMaxBytes);
      if (!out.ok) {
        return refused(out.reason === "unavailable" ? "sampler_unavailable" : out.reason === "too_large" ? "too_large"
          : out.reason === "window_empty" ? "window_empty" : "render_failed");
      }
      // The same proof from the same guarded doc, after sampling: rights, binding, file and bytes unchanged.
      const after = await prove(read, target, signal);
      if (after.identity !== before.identity) return refused("stale_revision");
      if (out.jpeg.byteLength > VIEW_MAX_BYTES) return refused("too_large");
      const info = inspectImage(out.jpeg);
      if (!info || info.mime !== "image/jpeg" || Math.max(info.width, info.height) > VIEW_MAX_SIDE) return refused("render_failed");
      const sourceRevision = createHash("sha256").update(`motion-source\u0000${before.identity}`).digest("hex");
      return { sample: { jpeg: out.jpeg, motion: out.motion }, width: info.width, height: info.height, sourceRevision };
    },
    failure,
    success(a, _tab, target, sheet) {
      const { kind: _kind, ...motion } = sheet.sample.motion;
      return {
        meta: {
          tabId: a.tabId, nodeId: target.nodeId, nodeType: target.nodeType, revision: a.revision, cursor: a.cursor,
          evidenceOf: "source_clip", window: target.window, width: sheet.width, height: sheet.height, sourceRevision: sheet.sourceRevision,
          ...motion,
        },
        image: { mimeType: "image/jpeg", data: sheet.sample.jpeg.toString("base64") },
      };
    },
  });
}
