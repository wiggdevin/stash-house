import { canvasObstacles, FRAME_LABEL_CLEARANCE, findFreeCentre, listFrames, PLACEMENT_GAP } from "@stash/doc";
import { SHOT_CAPTION_BAND } from "@stash/schema";
import type * as Y from "yjs";

export interface Band { x: number; y: number; width: number; height: number }
const GRID = 12;

export function bandOf(value: unknown): Band | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const n = (k: string) => (typeof v[k] === "number" && Number.isFinite(v[k]) ? (v[k] as number) : null);
  const x = n("x"), y = n("y"), width = n("width"), height = n("height");
  return x === null || y === null || width === null || height === null || width <= 0 || height <= 0 ? null : { x, y, width, height };
}

// a storyboard shot has its caption drawn under it
const captionBand = (f: { makeType?: unknown }) => (f.makeType === "storyboard" ? SHOT_CAPTION_BAND : 0);

/**
 * An x and y the agent asked for, kept unless a box there would cover a frame or its title; then the nearest free spot.
 * Cards may still overlap other cards and groups, which an agent can mean to do.
 */
export function clearOfFrames(doc: Y.Doc, at: { x: number; y: number }, size: { width: number; height: number }): { x: number; y: number; note?: string } {
  const covers = listFrames(doc).some((f) =>
    Math.abs(at.x - f.left) < (size.width + f.width) / 2 && at.y + size.height / 2 > f.top - f.height / 2 - FRAME_LABEL_CLEARANCE && at.y - size.height / 2 < f.top + f.height / 2 + captionBand(f));
  if (!covers) return at;
  const free = findFreeCentre(doc, { near: at, ...size, gap: PLACEMENT_GAP, labels: "card" });
  return { ...free, note: `Moved from the x/y asked for (${at.x}, ${at.y}): it would have covered a frame or its title.` };
}

export function placeInBand(doc: Y.Doc, band: Band, size: { width: number; height: number }, gap = PLACEMENT_GAP): { x: number; y: number } {
  const { width: w, height: h } = size;
  const lo = { x: band.x + w / 2, y: band.y + h / 2 }, hi = { x: band.x + band.width - w / 2, y: band.y + band.height - h / 2 };
  const mid = { x: band.x + band.width / 2, y: band.y + band.height / 2 };
  const clampX = (v: number) => (lo.x > hi.x ? mid.x : Math.min(hi.x, Math.max(lo.x, v)));
  const clampY = (v: number) => (lo.y > hi.y ? mid.y : Math.min(hi.y, Math.max(lo.y, v)));
  const free = findFreeCentre(doc, { near: mid, width: w, height: h, gap, labels: "card" });
  if (free.x === clampX(free.x) && free.y === clampY(free.y)) return free;
  // a frame's box takes in the strips its title and caption are drawn in, so the fallback counts covering them as overlap
  const framed = new Map(listFrames(doc).map((f) => [f.id, captionBand(f)])), title = Math.max(0, FRAME_LABEL_CLEARANCE - gap);
  const obs = canvasObstacles(doc).map((b) => (framed.has(b.id) ? { ...b, top: b.top - title, height: b.height + title + framed.get(b.id)! } : b));
  const overlap = (cx: number, cy: number) => {
    let area = 0;
    for (const b of obs) {
      const ox = Math.min(cx + w / 2 + gap, b.left + b.width) - Math.max(cx - w / 2 - gap, b.left);
      const oy = Math.min(cy + h / 2 + gap, b.top + b.height) - Math.max(cy - h / 2 - gap, b.top);
      if (ox > 0 && oy > 0) area += ox * oy;
    }
    return area;
  };
  let best = { x: clampX(mid.x), y: clampY(mid.y), area: Infinity, d: Infinity };
  const xs = Array.from({ length: GRID + 1 }, (_, i) => clampX(lo.x + ((hi.x - lo.x) * i) / GRID));
  const ys = Array.from({ length: GRID + 1 }, (_, i) => clampY(lo.y + ((hi.y - lo.y) * i) / GRID));
  // The grid can step over a narrow gap, so the spots flush against what is in view are tried too (when that is few).
  const near = obs.filter((b) => b.left < band.x + band.width && b.left + b.width > band.x && b.top < band.y + band.height && b.top + b.height > band.y);
  if (near.length <= 40) {
    for (const b of near) {
      xs.push(clampX(b.left - gap - w / 2), clampX(b.left + b.width + gap + w / 2));
      ys.push(clampY(b.top - gap - h / 2), clampY(b.top + b.height + gap + h / 2));
    }
  }
  for (const cx of xs) {
    for (const cy of ys) {
      const area = overlap(cx, cy), d = (cx - mid.x) ** 2 + (cy - mid.y) ** 2;
      if (area < best.area || (area === best.area && d < best.d)) best = { x: cx, y: cy, area, d };
    }
  }
  return { x: best.x, y: best.y };
}
