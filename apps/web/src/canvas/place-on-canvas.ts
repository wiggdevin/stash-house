"use client";
import { appPath } from "@stash/schema";
import { LOCAL, listItemNodes, placeItemFree } from "@stash/doc";
import { openCanvasRoom, startCanvasCall, waitForAck, withTimeout } from "./canvas-room";
import { fetchItem } from "./CanvasNode";
import { contentRect } from "./cull";
import { CANVAS_ID_RE, canvasPath, resolveRecentCanvas } from "./recent";
import { cacheFromSummary, summaryFromItem } from "./summary";
import { syncUrl } from "./useCanvasDoc";

export interface PlaceOnCanvasOptions { timeoutMs?: number; syncUrl?: string }

const unconfirmed = new Map<string, { id: string; at: number }>();
const RETRY_MS = 60_000;

export async function placeOnCanvas(itemId: string, canvasId?: string, opts: PlaceOnCanvasOptions = {}): Promise<string> {
  const url = syncUrl(opts.syncUrl);
  if (!url) throw new Error("Canvas sync is not available on this page origin");
  const guard = startCanvasCall(opts.timeoutMs ?? 10_000);
  const { workspaceId, mode, abort, left, current } = guard;
  try {
    const id = canvasId ?? await withTimeout(resolveRecentCanvas(workspaceId, mode, abort.signal), left(), "Could not list canvases", abort);
    current();
    if (!id) {
      if (typeof window !== "undefined") window.location.assign(appPath("/canvas"));
      throw new Error("Choose a canvas first");
    }
    if (!CANVAS_ID_RE.test(id)) throw new Error("bad canvas id");
    const item = await withTimeout(fetchItem(itemId, abort.signal), left(), "placeOnCanvas: the item did not load in time", abort);
    if (!item) throw new Error(`placeOnCanvas: item ${itemId} not found`);
    const summary = summaryFromItem(item);
    current();
    const room = await openCanvasRoom(url, id, guard, "placeOnCanvas");
    try {
      const doc = room.doc;
      current();
      const key = `${workspaceId}:${id}:${summary.id}`;
      const earlier = unconfirmed.get(key);
      unconfirmed.delete(key);
      if (earlier && Date.now() - earlier.at < RETRY_MS && listItemNodes(doc).some((n) => n.id === earlier.id)) return canvasPath(id);
      const r = contentRect(listItemNodes(doc)), near = r ? { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 } : { x: 0, y: 0 };
      const placed = placeItemFree(doc, { itemId: summary.id, itemKind: summary.kind, x: near.x, y: near.y, cache: cacheFromSummary(summary) }, LOCAL);
      try {
        await waitForAck(room, guard, "placeOnCanvas");
      } catch (e) {
        unconfirmed.set(key, { id: placed, at: Date.now() });
        throw e;
      }
      current();
      return canvasPath(id);
    } finally {
      room.close();
    }
  } finally {
    guard.dispose();
  }
}
