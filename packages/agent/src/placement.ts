import { FRAME_LABEL_CLEARANCE, findFreeCentre, listFrames, obstacles, PLACEMENT_GAP } from "@stash/doc";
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

export function placeInBand(doc: Y.Doc, band: Band, size: { width: number; height: number }, gap = PLACEMENT_GAP): { x: number; y: number } {
  const { width: w, height: h } = size;
  const lo = { x: band.x + w / 2, y: band.y + h / 2 }, hi = { x: band.x + band.width - w / 2, y: band.y + band.height - h / 2 };
  const mid = { x: band.x + band.width / 2, y: band.y + band.height / 2 };
  const clampX = (v: number) => (lo.x > hi.x ? mid.x : Math.min(hi.x, Math.max(lo.x, v)));
  const clampY = (v: number) => (lo.y > hi.y ? mid.y : Math.min(hi.y, Math.max(lo.y, v)));
  const free = findFreeCentre(doc, { near: mid, width: w, height: h, gap, labels: "card" });
  if (free.x === clampX(free.x) && free.y === clampY(free.y)) return free;
  // a frame's box takes in the strip its title is drawn in, so the fallback counts covering a title as overlap
  const framed = new Set(listFrames(doc).map((f) => f.id));
  const obs = obstacles(doc).map((b) => (framed.has(b.id) ? { ...b, top: b.top - FRAME_LABEL_CLEARANCE, height: b.height + FRAME_LABEL_CLEARANCE } : b));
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
      const cx = clampX(lo.x + ((hi.x - lo.x) * i) / GRID), cy = clampY(lo.y + ((hi.y - lo.y) * j) / GRID);
      const area = overlap(cx, cy), d = (cx - mid.x) ** 2 + (cy - mid.y) ** 2;
      if (area < best.area || (area === best.area && d < best.d)) best = { x: cx, y: cy, area, d };
    }
  }
  return { x: best.x, y: best.y };
}
