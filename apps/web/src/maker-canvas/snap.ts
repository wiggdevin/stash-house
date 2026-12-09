/**
 * Snapping for frame layers: a moving box snaps its left, centre or right edge (and top, middle, bottom) to the
 * frame's edges and centre lines and to its sibling layers' edges and centres, within a screen-constant threshold.
 * Pure; the host draws the returned guides. Idea from Figma and the Morphic clone's smart guides; no code copied.
 */
export interface SnapBox {
  left: number;
  top: number;
  width: number;
  height: number;
}
export interface Guide {
  axis: "x" | "y";
  /** World position of the line. */
  at: number;
}

export const SNAP_PX = 6;

function axisSnap(start: number, size: number, targets: number[], threshold: number): { delta: number; at: number } | null {
  const mine = [start, start + size / 2, start + size];
  let best: { delta: number; at: number } | null = null;
  for (const t of targets)
    for (const m of mine) {
      const d = t - m;
      if (Math.abs(d) <= threshold && (!best || Math.abs(d) < Math.abs(best.delta))) best = { delta: d, at: t };
    }
  return best;
}

/** The snapped box and the guides it touches. `others` are sibling boxes; the frame is a box in the same space. */
export function snapBox(box: SnapBox, frame: SnapBox, others: SnapBox[], zoom: number): { box: SnapBox; guides: Guide[] } {
  const threshold = SNAP_PX / Math.max(zoom, 0.01);
  const lines = (b: SnapBox, a: "x" | "y") => (a === "x" ? [b.left, b.left + b.width / 2, b.left + b.width] : [b.top, b.top + b.height / 2, b.top + b.height]);
  const xs = [frame, ...others].flatMap((b) => lines(b, "x"));
  const ys = [frame, ...others].flatMap((b) => lines(b, "y"));
  const sx = axisSnap(box.left, box.width, xs, threshold);
  const sy = axisSnap(box.top, box.height, ys, threshold);
  const guides: Guide[] = [];
  if (sx) guides.push({ axis: "x", at: sx.at });
  if (sy) guides.push({ axis: "y", at: sy.at });
  return { box: { ...box, left: box.left + (sx?.delta ?? 0), top: box.top + (sy?.delta ?? 0) }, guides };
}
