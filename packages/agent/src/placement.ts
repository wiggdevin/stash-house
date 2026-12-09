/**
 * Where `place_item` puts a node when the agent gives no position (slice 2G). The browser sends the world rectangle
 * the person can see clear of the open dock and the pinned column (`context.visible`); the node goes to the free spot
 * nearest that band's centre, kept inside the band. With no free spot inside it, the spot inside the band that overlaps
 * existing nodes least wins. With no band (an older client, the library), the caller keeps the old behaviour.
 */
import { findFreeCentre, obstacles, PLACEMENT_GAP } from "@stash/doc";
import type * as Y from "yjs";

/** A world rectangle: top-left x/y plus size. */
export interface Band {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Steps per axis for the least-overlap search inside the band. */
const GRID = 12;

/** The band from an untyped context value, or null when it is missing or not a finite, positive rectangle. */
export function bandOf(value: unknown): Band | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const n = (k: string) => (typeof v[k] === "number" && Number.isFinite(v[k]) ? (v[k] as number) : null);
  const x = n("x"),
    y = n("y"),
    width = n("width"),
    height = n("height");
  if (x === null || y === null || width === null || height === null || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

/** The centre for a width × height node inside `band`, clear of every node and section when there is room. */
export function placeInBand(doc: Y.Doc, band: Band, size: { width: number; height: number }, gap = PLACEMENT_GAP): { x: number; y: number } {
  const { width: w, height: h } = size;
  // The range of centres that keep the whole node inside the band (the band's centre when the node is larger).
  const lo = { x: band.x + w / 2, y: band.y + h / 2 };
  const hi = { x: band.x + band.width - w / 2, y: band.y + band.height - h / 2 };
  const mid = { x: band.x + band.width / 2, y: band.y + band.height / 2 };
  const clampX = (v: number) => (lo.x > hi.x ? mid.x : Math.min(hi.x, Math.max(lo.x, v)));
  const clampY = (v: number) => (lo.y > hi.y ? mid.y : Math.min(hi.y, Math.max(lo.y, v)));

  const free = findFreeCentre(doc, { near: mid, width: w, height: h, gap });
  if (free.x === clampX(free.x) && free.y === clampY(free.y)) return free;

  // No free spot inside the band: the grid spot with the least overlap, nearest the centre on a tie.
  const obs = obstacles(doc);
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
  for (let i = 0; i <= GRID; i++) {
    for (let j = 0; j <= GRID; j++) {
      const cx = clampX(lo.x + ((hi.x - lo.x) * i) / GRID);
      const cy = clampY(lo.y + ((hi.y - lo.y) * j) / GRID);
      const area = overlap(cx, cy);
      const d = (cx - mid.x) ** 2 + (cy - mid.y) ** 2;
      if (area < best.area || (area === best.area && d < best.d)) best = { x: cx, y: cy, area, d };
    }
  }
  return { x: best.x, y: best.y };
}
