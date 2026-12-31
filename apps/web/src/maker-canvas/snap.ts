import { resizeBox, type Handle } from "@/canvas/resize";

export interface SnapBox { left: number; top: number; width: number; height: number }
export interface Guide { axis: "x" | "y"; at: number; from?: number; to?: number }

export const SNAP_PX = 6;
const TOUCH = 0.01;
export const snapThreshold = (zoom: number) => SNAP_PX / Math.max(zoom, 0.01);
export const snapActive = (toggleOn: boolean, altKey: boolean) => toggleOn !== altKey;
const linesOf = (b: SnapBox, a: "x" | "y") => (a === "x" ? [b.left, b.left + b.width / 2, b.left + b.width] : [b.top, b.top + b.height / 2, b.top + b.height]);

function nearest(mine: number[], targets: readonly SnapBox[], axis: "x" | "y", threshold: number): number | null {
  let best: number | null = null;
  for (const t of targets) for (const line of linesOf(t, axis)) for (const m of mine) {
    const d = line - m;
    if (Math.abs(d) <= threshold && (best === null || Math.abs(d) < Math.abs(best))) best = d;
  }
  return best;
}

function touching(box: SnapBox, mine: number[], targets: readonly SnapBox[], axis: "x" | "y"): Guide[] {
  const out = new Map<number, Guide>(), span = (b: SnapBox): [number, number] => (axis === "x" ? [b.top, b.top + b.height] : [b.left, b.left + b.width]), [b0, b1] = span(box);
  for (const t of targets) for (const line of linesOf(t, axis)) {
    if (!mine.some((m) => Math.abs(m - line) <= TOUCH)) continue;
    const [t0, t1] = span(t), key = Math.round(line * 100) / 100, g = out.get(key);
    if (g) { g.from = Math.min(g.from!, t0); g.to = Math.max(g.to!, t1); }
    else out.set(key, { axis, at: line, from: Math.min(b0, t0), to: Math.max(b1, t1) });
  }
  return [...out.values()];
}

export function snapMove(box: SnapBox, targets: readonly SnapBox[], zoom: number): { box: SnapBox; guides: Guide[] } {
  const threshold = snapThreshold(zoom), dx = nearest(linesOf(box, "x"), targets, "x", threshold), dy = nearest(linesOf(box, "y"), targets, "y", threshold);
  const out = { ...box, left: box.left + (dx ?? 0), top: box.top + (dy ?? 0) };
  return { box: out, guides: [...(dx === null ? [] : touching(out, linesOf(out, "x"), targets, "x")), ...(dy === null ? [] : touching(out, linesOf(out, "y"), targets, "y"))] };
}

export function snapBox(box: SnapBox, frame: SnapBox, others: SnapBox[], zoom: number): { box: SnapBox; guides: Guide[] } {
  const r = snapMove(box, [frame, ...others], zoom);
  return { box: r.box, guides: r.guides.map(({ axis, at }) => ({ axis, at })) };
}

const movingEdges = (b: SnapBox, h: Handle) => ({ x: h.includes("e") ? b.left + b.width : h.includes("w") ? b.left : null, y: h.includes("s") ? b.top + b.height : h.includes("n") ? b.top : null });

export function snapResize(start: SnapBox, handle: Handle, dx: number, dy: number, targets: readonly SnapBox[], zoom: number, lock = false, max = Infinity): { box: SnapBox; guides: Guide[] } {
  const size = (ddx: number, ddy: number): SnapBox => { const r = resizeBox({ x: start.left, y: start.top, w: start.width, h: start.height }, handle, ddx, ddy, { lock }); return { left: r.x, top: r.y, width: r.w, height: r.h }; };
  const raw = size(dx, dy), threshold = snapThreshold(zoom), e = movingEdges(raw, handle);
  const cx = e.x === null ? null : nearest([e.x], targets, "x", threshold), cy = e.y === null ? null : nearest([e.y], targets, "y", threshold);
  const fits = (b: SnapBox) => b.width <= max + TOUCH && b.height <= max + TOUCH;
  const lands = (b: SnapBox, axis: "x" | "y", c: number) => { const m = movingEdges(b, handle)[axis]; return m !== null && Math.abs(m - (e[axis]! + c)) <= TOUCH && fits(b); };
  let box = raw;
  if (!lock) {
    // an axis the pointer has not moved on is not pulled to a guide
    const okX = cx !== null && dx !== 0 && lands(size(dx + cx, dy), "x", cx), okY = cy !== null && dy !== 0 && lands(size(dx, dy + cy), "y", cy);
    if (okX || okY) box = size(dx + (okX ? cx! : 0), dy + (okY ? cy! : 0));
  } else if (start.width > 0 && start.height > 0) {
    const ratio = start.width / start.height, tries: { axis: "x" | "y"; c: number; W: number; H: number }[] = [];
    if (cx !== null) { const W = handle.includes("e") ? e.x! + cx - start.left : start.left + start.width - (e.x! + cx); tries.push({ axis: "x", c: cx, W, H: W / ratio }); }
    if (cy !== null) { const H = handle.includes("s") ? e.y! + cy - start.top : start.top + start.height - (e.y! + cy); tries.push({ axis: "y", c: cy, W: H * ratio, H }); }
    for (const t of tries.sort((a, b) => Math.abs(a.c) - Math.abs(b.c))) {
      const b = size(handle.includes("e") ? t.W - start.width : handle.includes("w") ? start.width - t.W : dx, handle.includes("s") ? t.H - start.height : handle.includes("n") ? start.height - t.H : dy);
      // holding the proportions carries a small pull on the short edge to the long one: a snap may nudge, not fling
      const nudge = Math.max(Math.abs(b.width - raw.width), Math.abs(b.height - raw.height)) <= 2 * threshold;
      if (nudge && lands(b, t.axis, t.c)) { box = b; break; }
    }
  }
  if (!fits(box)) return { box, guides: [] };
  const m = movingEdges(box, handle);
  return { box, guides: [...(m.x === null ? [] : touching(box, [m.x], targets, "x")), ...(m.y === null ? [] : touching(box, [m.y], targets, "y"))] };
}

export const sameGuides = (a: readonly Guide[], b: readonly Guide[]) => a.length === b.length && a.every((g, i) => g.axis === b[i]!.axis && g.at === b[i]!.at && g.from === b[i]!.from && g.to === b[i]!.to);
export const nearTargets = (boxes: readonly SnapBox[], view: { left: number; top: number; right: number; bottom: number }, margin: number): SnapBox[] =>
  boxes.filter((b) => b.left <= view.right + margin && b.left + b.width >= view.left - margin && b.top <= view.bottom + margin && b.top + b.height >= view.top - margin);
export const worldBox = (n: { left: number; top: number; width: number; height: number; scaleX?: number; scaleY?: number }): SnapBox => {
  const w = n.width * Math.abs(n.scaleX || 1), h = n.height * Math.abs(n.scaleY || 1);
  return { left: n.left - w / 2, top: n.top - h / 2, width: w, height: h };
};
export const unionBox = (boxes: readonly SnapBox[]): SnapBox | null => {
  if (!boxes.length) return null;
  const l = Math.min(...boxes.map((b) => b.left)), t = Math.min(...boxes.map((b) => b.top));
  return { left: l, top: t, width: Math.max(...boxes.map((b) => b.left + b.width)) - l, height: Math.max(...boxes.map((b) => b.top + b.height)) - t };
};
