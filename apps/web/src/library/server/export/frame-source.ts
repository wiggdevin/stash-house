import type { StoreScope } from "@stash/schema";
import { getStore as scopedStore } from "@stash/data";
/**
 * Read one frame and its children from the canvas (sync server, as a short-lived peer) and resolve what the export
 * page needs from the library: font files for text nodes and posters for video layers. Server only.
 */
import { CANVAS_ID_PATTERN, type FontFamilyItem, type FrameNode, type LayerNode, type MediaRef, type NativeNode } from "@stash/schema";
import { frameChildren, getFrame, makeFrames, setFrameMake } from "@stash/doc";
import type * as Y from "yjs";
import { withCanvasPeer, openCanvasPeerGrant } from "@/agent-server/canvas-peer";
import { findItem } from "../catalog";
import { stableHash } from "@/maker/motion/fingerprint";

export type FrameSnapshot = { frame: FrameNode; children: NativeNode[] };

/** One hash of a set of frames and their layers, by frame id (a sheet's provenance, 3z B1). Any change to any frame changes it. */
export function framesFingerprint(snaps: readonly FrameSnapshot[]): string {
  return stableHash([...snaps].sort((a, b) => (a.frame.id < b.frame.id ? -1 : a.frame.id > b.frame.id ? 1 : 0)).map((s) => ({ frame: s.frame, children: s.children })));
}

export const isCanvasId = (id: string) => CANVAS_ID_PATTERN.test(id);

/** A detached copy of the frame and its children (back to front) from a canvas doc, or null when there is no such frame. */
export function snapshotFromDoc(doc: Y.Doc, frameId: string): FrameSnapshot | null {
  const frame = getFrame(doc, frameId);
  return frame ? { frame: structuredClone(frame), children: structuredClone(frameChildren(doc, frameId)) } : null;
}

/** The frame and its children (back to front), or null when the canvas has no frame with that id. */
export async function readFrame(canvasId: string, frameId: string): Promise<FrameSnapshot | null> {
  const grant=openCanvasPeerGrant(canvasId);
  return withCanvasPeer(grant.documentName, (doc) => snapshotFromDoc(doc, frameId),{token:grant.token});
}

/**
 * Every frame whose node `makeId` is this make (brand-kit pages, storyboard shots, app screens), in `page` order, each
 * with its children. A make's own `frameId` is missing here until the first export or save links it, so callers that
 * need it too add `readFrame(make.frameId)`.
 */
export async function readMakeFrames(canvasId: string, makeId: string): Promise<FrameSnapshot[]> {
  const grant=openCanvasPeerGrant(canvasId);
  return withCanvasPeer(grant.documentName, (doc) =>
    makeFrames(doc, makeId).map((frame) => ({ frame: structuredClone(frame), children: structuredClone(frameChildren(doc, frame.id)) })),
    {token:grant.token});
}

/** Link the frame to its make record (first export or save). A frame that is gone is left alone. */
export async function linkFrameToMake(canvasId: string, frameId: string, makeId: string): Promise<void> {
  const grant=openCanvasPeerGrant(canvasId);
  await withCanvasPeer(grant.documentName, (doc) => {
    const frame = getFrame(doc, frameId);
    if (frame && frame.makeId !== makeId) setFrameMake(doc, frameId, makeId, "server");
  },{token:grant.token});
}

/** Library font-family items the frame's text nodes name, by item id. */
export function frameFonts(storeScope: StoreScope, children: readonly NativeNode[], lookup = findItem): Map<string, FontFamilyItem> {
  const fonts = new Map<string, FontFamilyItem>();
  for (const n of children) {
    if (n.type !== "text" || !n.fontItemId || fonts.has(n.fontItemId)) continue;
    const item = lookup(n.fontItemId, scopedStore(storeScope));
    if (item?.kind === "font-family") fonts.set(n.fontItemId, item as FontFamilyItem);
  }
  return fonts;
}

/** The still a video layer exports as: the video item's poster, else null (the page then shows the first frame). */
export function posterLookup(storeScope: StoreScope, lookup = findItem): (layer: LayerNode) => MediaRef | null {
  return (layer) => {
    const item = lookup(layer.itemId, scopedStore(storeScope));
    if (!item || layer.part) return null;
    const payload = item.payload as { poster?: MediaRef | null };
    return payload.poster && payload.poster.root !== "remote" ? payload.poster : null;
  };
}
