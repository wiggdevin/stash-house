/**
 * Page captures (extension.md slice 6): the visible area, the full page and a region, as PNG saves. This file is the
 * pure part: where to scroll, how frames stitch, how big a canvas may be, how a region crops, and how the result is
 * encoded under the upload cap. The worker (sw.ts) drives chrome.tabs.captureVisibleTab; page-side helpers are in
 * capture-page.ts. No chrome.* or DOM here (node --test).
 *
 * Units: page sizes are CSS pixels; `scale` is captured device pixels per CSS pixel (bitmap height ÷ innerHeight).
 */

/** Chrome allows two captureVisibleTab calls a second; wait a little longer than half a second between frames. */
export const CAPTURE_GAP_MS = 550;
/** Chrome's canvas limits: 32,767 px on a side and 268,435,456 px in area. */
export const CANVAS_MAX_SIDE = 32_767;
export const CANVAS_MAX_AREA = 268_435_456;
/** The server's image cap (apps/web ext-server EXT_LIMITS.imageMax). */
export const CAPTURE_MAX_BYTES = 25 * 1024 * 1024;

/** The tallest page height (CSS px) a stitched canvas of `widthPx` device pixels can hold at `scale`. */
export function maxDocHeight(widthPx: number, scale: number): number {
  const rows = Math.min(CANVAS_MAX_SIDE, Math.floor(CANVAS_MAX_AREA / Math.max(1, widthPx)));
  return Math.floor(rows / scale);
}

/**
 * Scroll positions for a full-page capture: one per viewport, the last one aligned to the page bottom (so it overlaps
 * the frame before it instead of running past the end). `docH` is first cut to `maxH`.
 */
export function planFrames(docH: number, viewH: number, maxH = Infinity): number[] {
  const h = Math.min(docH, maxH);
  if (!(viewH > 0) || !(h > 0)) return [];
  const ys: number[] = [];
  for (let y = 0; y + viewH < h; y += viewH) ys.push(y);
  ys.push(Math.max(0, h - viewH));
  return ys;
}

export interface Slice {
  /** Rows of the frame to copy, from `srcY`, `h` rows, into the canvas at `dstY` (device px). */
  srcY: number;
  dstY: number;
  h: number;
}
/**
 * How each frame lands in the stitched image, from the scroll positions the page really reached (`ys`, CSS px): each
 * frame adds only the rows below what earlier frames covered, so an overlapping last frame is not doubled.
 * The canvas height is round(docH × scale).
 */
export function stitchPlan(ys: readonly number[], viewH: number, docH: number, scale: number): { height: number; slices: Slice[] } {
  const height = Math.round(docH * scale);
  const slices: Slice[] = [];
  let covered = 0; // device rows already drawn
  for (const y of ys) {
    const top = Math.round(y * scale);
    const end = Math.min(height, Math.round(Math.min(y + viewH, docH) * scale));
    if (end <= covered) continue;
    const from = Math.max(covered, top);
    slices.push({ srcY: from - top, dstY: from, h: end - from });
    covered = end;
  }
  return { height, slices };
}

/** A dragged region (CSS px, viewport coordinates) as a device-pixel crop inside a `bw` × `bh` capture. */
export function cropRect(r: { x: number; y: number; w: number; h: number }, scale: number, bw: number, bh: number): { x: number; y: number; w: number; h: number } | null {
  // Both edges are clamped: a drag past the top or left edge selects only the part on screen.
  const x = Math.max(0, Math.round(r.x * scale));
  const y = Math.max(0, Math.round(r.y * scale));
  const w = Math.min(bw, Math.round((r.x + r.w) * scale)) - x;
  const h = Math.min(bh, Math.round((r.y + r.h) * scale)) - y;
  return w >= 2 && h >= 2 ? { x, y, w, h } : null;
}

/** Encodings tried in order until one fits the cap: PNG, then JPEG, then JPEG at a smaller size. */
export const ENCODE_STEPS = [
  { type: "image/png", quality: 1, scale: 1 },
  { type: "image/jpeg", quality: 0.9, scale: 1 },
  { type: "image/jpeg", quality: 0.85, scale: 0.75 },
  { type: "image/jpeg", quality: 0.8, scale: 0.5 },
] as const;
/**
 * The first encoding under `max` bytes. `encode(step)` renders at `step.scale` (1 = the stitched size).
 * Throws when even the smallest step is too large.
 */
export async function encodeUnder(encode: (s: (typeof ENCODE_STEPS)[number]) => Promise<Blob>, max = CAPTURE_MAX_BYTES): Promise<{ blob: Blob; step: (typeof ENCODE_STEPS)[number] }> {
  for (const step of ENCODE_STEPS) {
    const blob = await encode(step);
    if (blob.size <= max) return { blob, step };
  }
  throw new Error("The capture is too large to stash");
}

/** Milliseconds to wait before the next captureVisibleTab call. */
export const waitBeforeCapture = (lastAt: number, now: number) => Math.max(0, lastAt + CAPTURE_GAP_MS - now);
