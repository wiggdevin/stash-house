import { getStore as scopedStore } from "@stash/data";
import { frameChildren, getFrame, makeFrames, setFrameMake } from "@stash/doc";
import { CANVAS_ID_PATTERN, type FontFamilyItem, type FrameNode, type LayerNode, type MediaRef, type NativeNode, type StoreScope } from "@stash/schema";
import type * as Y from "yjs";
import { openCanvasPeerGrant, withCanvasPeer } from "@/agent-server/canvas-peer";
import { stableHash } from "@/maker/motion/fingerprint";
import { findItem } from "../catalog";

export type FrameSnapshot = { frame: FrameNode; children: NativeNode[] };
export const isCanvasId = (id: string) => CANVAS_ID_PATTERN.test(id);
export const framesFingerprint = (snaps: readonly FrameSnapshot[]): string =>
  stableHash([...snaps].sort((a, b) => (a.frame.id < b.frame.id ? -1 : a.frame.id > b.frame.id ? 1 : 0)).map((s) => ({ frame: s.frame, children: s.children })));

export function snapshotFromDoc(doc: Y.Doc, frameId: string): FrameSnapshot | null {
  const frame = getFrame(doc, frameId);
  return frame ? { frame: structuredClone(frame), children: structuredClone(frameChildren(doc, frameId)) } : null;
}

const withCanvas = <T>(canvasId: string, fn: (doc: Y.Doc) => T) => {
  const grant = openCanvasPeerGrant(canvasId);
  return withCanvasPeer(grant.documentName, fn, { token: grant.token });
};

export const readFrame = (canvasId: string, frameId: string) => withCanvas(canvasId, (doc) => snapshotFromDoc(doc, frameId));
export const readMakeFrames = (canvasId: string, makeId: string) =>
  withCanvas(canvasId, (doc) => makeFrames(doc, makeId).map((frame) => ({ frame: structuredClone(frame), children: structuredClone(frameChildren(doc, frame.id)) })));

export async function linkFrameToMake(canvasId: string, frameId: string, makeId: string): Promise<void> {
  await withCanvas(canvasId, (doc) => { const f = getFrame(doc, frameId); if (f && f.makeId !== makeId) setFrameMake(doc, frameId, makeId, "server"); });
}

export function frameFonts(storeScope: StoreScope, children: readonly NativeNode[], lookup = findItem): Map<string, FontFamilyItem> {
  const fonts = new Map<string, FontFamilyItem>();
  for (const n of children) {
    if (n.type !== "text" || !n.fontItemId || fonts.has(n.fontItemId)) continue;
    const item = lookup(n.fontItemId, scopedStore(storeScope));
    if (item?.kind === "font-family") fonts.set(n.fontItemId, item as FontFamilyItem);
  }
  return fonts;
}

export function posterLookup(storeScope: StoreScope, lookup = findItem): (layer: LayerNode) => MediaRef | null {
  return (layer) => {
    const item = lookup(layer.itemId, scopedStore(storeScope));
    const poster = item && !layer.part ? (item.payload as { poster?: MediaRef | null }).poster : null;
    return poster && poster.root !== "remote" ? poster : null;
  };
}
