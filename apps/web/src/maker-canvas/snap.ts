/**
 * Snapping (pure; the host draws the returned guides). A moving box snaps its left, centre or right edge (and top,
 * middle, bottom) to the edges and centre lines of target boxes within a screen-constant threshold: inside a frame the
 * targets are the frame and its layers, on the open canvas the top-level cards, frames and pinned panels near the view
 * (N5). A resize snaps only the edges its handle moves. Idea from Figma and the Morphic clone's smart guides; no code
 * copied.
 */
import { resizeBox, type Handle } from "@/canvas/resize";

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
  /**
   * Extent of the line on the other axis (world), from the moving box to the farthest box it lines up with. Set on
   * guides the host draws over the canvas; a guide without it spans its frame (FrameLayer draws it).
   */
  from?: number;
  to?: number;
}

export const SNAP_PX = 6;
/** A line counts as touched when the box sits this close to it (world px): float noise only. */
const TOUCH = 0.01;

/** The snap distance in world px: SNAP_PX screen px at any zoom. */
export const snapThreshold = (zoom: number) => SNAP_PX / Math.max(zoom, 0.01);

/** Whether a drag snaps: the stored toggle, inverted while Alt is held. Off means no snap and no guides. */
export const snapActive = (toggleOn: boolean, altKey: boolean) => toggleOn !== altKey;

const linesOf = (b: SnapBox, a: "x" | "y") => (a === "x" ? [b.left, b.left + b.width / 2, b.left + b.width] : [b.top, b.top + b.height / 2, b.top + b.height]);

/** The smallest move (within `threshold`) that puts one of `mine` on one of the targets' lines; null when none is near. */
function nearest(mine: number[], targets: readonly SnapBox[], axis: "x" | "y", threshold: number): number | null {
  let best: number | null = null;
  for (const t of targets)
    for (const line of linesOf(t, axis))
      for (const m of mine) {
        const d = line - m;
        if (Math.abs(d) <= threshold && (best === null || Math.abs(d) < Math.abs(best))) best = d;
      }
  return best;
}

/**
 * Every target line one of `mine` (lines of `box` on `axis`) sits on, merged by position. Its extent runs over the
 * moving box and every box that has the line, so two cards lined up through a third show one long line.
 */
function touching(box: SnapBox, mine: number[], targets: readonly SnapBox[], axis: "x" | "y"): Guide[] {
  const out = new Map<number, Guide>();
  const span = (b: SnapBox) => (axis === "x" ? [b.top, b.top + b.height] : [b.left, b.left + b.width]) as [number, number];
  const [b0, b1] = span(box);
  for (const t of targets)
    for (const line of linesOf(t, axis)) {
      if (!mine.some((m) => Math.abs(m - line) <= TOUCH)) continue;
      const [t0, t1] = span(t);
      const key = Math.round(line * 100) / 100;
      const g = out.get(key);
      if (g) {
        g.from = Math.min(g.from!, t0);
        g.to = Math.max(g.to!, t1);
      } else out.set(key, { axis, at: line, from: Math.min(b0, t0), to: Math.max(b1, t1) });
    }
  return [...out.values()];
}

/** A moving box snapped to the targets' edges and centres, and the guides of every line it then sits on. */
export function snapMove(box: SnapBox, targets: readonly SnapBox[], zoom: number): { box: SnapBox; guides: Guide[] } {
  const threshold = snapThreshold(zoom);
  const dx = nearest(linesOf(box, "x"), targets, "x", threshold);
  const dy = nearest(linesOf(box, "y"), targets, "y", threshold);
  const out = { ...box, left: box.left + (dx ?? 0), top: box.top + (dy ?? 0) };
  const guides = [...(dx === null ? [] : touching(out, linesOf(out, "x"), targets, "x")), ...(dy === null ? [] : touching(out, linesOf(out, "y"), targets, "y"))];
  return { box: out, guides };
}

/**
 * The in-frame snap (one layer moving inside its frame, frame-local space): `snapMove` against the frame and its
 * siblings. Its guides carry no extent: FrameLayer draws them across the frame.
 */
export function snapBox(box: SnapBox, frame: SnapBox, others: SnapBox[], zoom: number): { box: SnapBox; guides: Guide[] } {
  const r = snapMove(box, [frame, ...others], zoom);
  return { box: r.box, guides: r.guides.map((g) => ({ axis: g.axis, at: g.at })) };
}

const toBox = (b: SnapBox) => ({ x: b.left, y: b.top, w: b.width, h: b.height });
const fromBox = (b: { x: number; y: number; w: number; h: number }): SnapBox => ({ left: b.x, top: b.y, width: b.w, height: b.h });
/** The edge a handle moves on each axis (world position), or null when it moves none there. */
function movingEdges(b: SnapBox, handle: Handle) {
  return {
    x: handle.includes("e") ? b.left + b.width : handle.includes("w") ? b.left : null,
    y: handle.includes("s") ? b.top + b.height : handle.includes("n") ? b.top : null,
  };
}

/**
 * A resize from `start` by the pointer delta (`dx`, `dy`, world px) with the moving edge(s) snapped to the targets'
 * edges and centres. The size maths is `resizeBox`'s own, so the smallest edge and the aspect-ratio lock hold as
 * without snapping. A snap counts only where its edge really lands on the line within the size limits (`max`: the
 * largest edge the node may have); one the limits cannot reach is dropped and the raw resize stays, with no guide.
 * With the lock on, each near line gives the size that puts its edge on it, the other side following the ratio; the
 * smaller correction wins, so a corner also snaps on the edge it does not drive.
 */
export function snapResize(start: SnapBox, handle: Handle, dx: number, dy: number, targets: readonly SnapBox[], zoom: number, lock = false, max = Infinity): { box: SnapBox; guides: Guide[] } {
  const size = (ddx: number, ddy: number) => fromBox(resizeBox(toBox(start), handle, ddx, ddy, { lock }));
  const raw = size(dx, dy);
  const threshold = snapThreshold(zoom);
  const e = movingEdges(raw, handle);
  const cx = e.x === null ? null : nearest([e.x], targets, "x", threshold);
  const cy = e.y === null ? null : nearest([e.y], targets, "y", threshold);
  const fits = (b: SnapBox) => b.width <= max + TOUCH && b.height <= max + TOUCH;
  const lands = (b: SnapBox, axis: "x" | "y", c: number) => {
    const m = movingEdges(b, handle)[axis];
    return m !== null && Math.abs(m - (e[axis]! + c)) <= TOUCH && fits(b);
  };
  let box = raw;
  if (!lock) {
    const okX = cx !== null && lands(size(dx + cx, dy), "x", cx);
    const okY = cy !== null && lands(size(dx, dy + cy), "y", cy);
    if (okX || okY) box = size(dx + (okX ? cx! : 0), dy + (okY ? cy! : 0));
  } else if (start.width > 0 && start.height > 0) {
    const ratio = start.width / start.height;
    // The pointer delta that gives a W x H box (both sides agree, so either can drive the lock).
    const delta = (W: number, H: number) => ({
      x: handle.includes("e") ? W - start.width : handle.includes("w") ? start.width - W : dx,
      y: handle.includes("s") ? H - start.height : handle.includes("n") ? start.height - H : dy,
    });
    const tries: { axis: "x" | "y"; c: number; W: number; H: number }[] = [];
    if (cx !== null) {
      const W = handle.includes("e") ? e.x! + cx - start.left : start.left + start.width - (e.x! + cx);
      tries.push({ axis: "x", c: cx, W, H: W / ratio });
    }
    if (cy !== null) {
      const H = handle.includes("s") ? e.y! + cy - start.top : start.top + start.height - (e.y! + cy);
      tries.push({ axis: "y", c: cy, W: H * ratio, H });
    }
    for (const t of tries.sort((a, b) => Math.abs(a.c) - Math.abs(b.c))) {
      const d = delta(t.W, t.H);
      const b = size(d.x, d.y);
      if (lands(b, t.axis, t.c)) {
        box = b;
        break;
      }
    }
  }
  if (!fits(box)) return { box, guides: [] };
  const m = movingEdges(box, handle);
  const guides = [...(m.x === null ? [] : touching(box, [m.x], targets, "x")), ...(m.y === null ? [] : touching(box, [m.y], targets, "y"))];
  return { box, guides };
}

/** Whether two guide lists draw the same lines (the host keeps its state when they do; review WARN 1). */
export const sameGuides = (a: readonly Guide[], b: readonly Guide[]) =>
  a.length === b.length && a.every((g, i) => g.axis === b[i]!.axis && g.at === b[i]!.at && g.from === b[i]!.from && g.to === b[i]!.to);

/**
 * The candidate boxes worth testing: those that reach into `view` (the visible world rect) grown by `margin`. This
 * bounds a drag's work to what is on screen (a few hundred boxes at most; each pointer move tests 3 lines per box per
 * axis against 3 of the moving box), and nothing off screen pulls a box toward a line the user cannot see.
 */
export function nearTargets(boxes: readonly SnapBox[], view: { left: number; top: number; right: number; bottom: number }, margin: number): SnapBox[] {
  return boxes.filter((b) => b.left <= view.right + margin && b.left + b.width >= view.left - margin && b.top <= view.bottom + margin && b.top + b.height >= view.top - margin);
}

/** The edge-based world box of a centre-based node, with its scale (as drawn). */
export function worldBox(n: { left: number; top: number; width: number; height: number; scaleX?: number; scaleY?: number }): SnapBox {
  const w = n.width * Math.abs(n.scaleX || 1);
  const h = n.height * Math.abs(n.scaleY || 1);
  return { left: n.left - w / 2, top: n.top - h / 2, width: w, height: h };
}

/** The bounds of several boxes (a multi-selection snaps as one box); null for none. */
export function unionBox(boxes: readonly SnapBox[]): SnapBox | null {
  if (!boxes.length) return null;
  const l = Math.min(...boxes.map((b) => b.left));
  const t = Math.min(...boxes.map((b) => b.top));
  const r = Math.max(...boxes.map((b) => b.left + b.width));
  const btm = Math.max(...boxes.map((b) => b.top + b.height));
  return { left: l, top: t, width: r - l, height: btm - t };
}
