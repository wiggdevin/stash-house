/**
 * Gesture helpers for the canvas host (pure, except `beginGesture`, which tunes the undo manager): one undo step per
 * gesture and marquee hit testing. Canvas audit 2026-12-07, frictions 2 and 10.
 */
import type * as Y from "yjs";
import { clampZoom, type Rect, type Viewport } from "./viewport";

/**
 * Makes everything until the returned `end()` one undo step. A drag writes on every pointer move; Y.UndoManager merges
 * writes less than `captureTimeout` (500ms) apart, so a slow drag with a pause split into several steps (audit #10).
 * The gesture starts a fresh step, merges every write in it, and the next edit starts a new step again.
 */
export function beginGesture(um: Y.UndoManager | null | undefined): () => void {
  if (!um) return () => {};
  um.stopCapturing();
  const timeout = um.captureTimeout;
  um.captureTimeout = Number.POSITIVE_INFINITY;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    um.captureTimeout = timeout;
    um.stopCapturing();
  };
}

/** A node's box for hit testing: centre (left, top) and size, as on canvas nodes and frames. */
export interface HitBox {
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
  scaleX?: number;
  scaleY?: number;
  visible?: boolean;
  locked?: boolean;
}

/** The normalised rectangle between two points. */
export function rectFrom(a: { x: number; y: number }, b: { x: number; y: number }): Rect {
  return { left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
}

/** Ids of the boxes a marquee (world rect) touches, in input order. Hidden and locked boxes are never picked. */
export function marqueeHits(r: Rect, boxes: readonly HitBox[]): string[] {
  const out: string[] = [];
  for (const b of boxes) {
    if (b.visible === false || b.locked) continue;
    const w = b.width * (b.scaleX || 1);
    const h = b.height * (b.scaleY || 1);
    const l = b.left - w / 2;
    const t = b.top - h / 2;
    if (l < r.right && l + w > r.left && t < r.bottom && t + h > r.top) out.push(b.id);
  }
  return out;
}

/** Union of two id lists, first list first, no repeats. */
export const unionIds = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];

type Pt = { x: number; y: number };
const mid = (a: Pt, b: Pt) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Two-finger pinch (canvas audit #5): the viewport for fingers that started at `a0`, `b0` (with viewport `start`) and are
 * now at `a1`, `b1`, all in host coordinates. Zoom follows the finger spread; the world point that was under the start
 * midpoint stays under the current midpoint, so the same gesture also pans.
 */
export function pinchViewport(start: Viewport, a0: Pt, b0: Pt, a1: Pt, b1: Pt): Viewport {
  const d0 = dist(a0, b0);
  const zoom = clampZoom(d0 > 0 ? (start.zoom * dist(a1, b1)) / d0 : start.zoom);
  const m0 = mid(a0, b0);
  const m1 = mid(a1, b1);
  const w = { x: (m0.x - start.x) / start.zoom, y: (m0.y - start.y) / start.zoom };
  return { zoom, x: m1.x - w.x * zoom, y: m1.y - w.y * zoom };
}
