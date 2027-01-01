export type Handle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
export const HANDLES: readonly Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
export interface Box { x: number; y: number; w: number; h: number }
export const MIN_EDGE = 16;

export function resizeBox(b: Box, handle: Handle, dx: number, dy: number, opts: { lock?: boolean; min?: number; minW?: number; minH?: number } = {}): Box {
  // what is already smaller than the minimum stays its size: pulling a thin line wider must not thicken it
  const minW = opts.minW ?? Math.min(opts.min ?? MIN_EDGE, b.w), minH = opts.minH ?? Math.min(opts.min ?? MIN_EDGE, b.h);
  const east = handle.includes("e"), west = handle.includes("w"), north = handle.includes("n"), south = handle.includes("s");
  let w = Math.max(minW, b.w + (east ? dx : west ? -dx : 0));
  let h = Math.max(minH, b.h + (south ? dy : north ? -dy : 0));
  if (opts.lock && b.w > 0 && b.h > 0) {
    const ratio = b.w / b.h;
    if ((east || west) && (!(north || south) || Math.abs(w / b.w - 1) >= Math.abs(h / b.h - 1))) h = w / ratio;
    else w = h * ratio;
    if (w < minW) [w, h] = [minW, minW / ratio];
    if (h < minH) [w, h] = [minH * ratio, minH];
  }
  return {
    x: west ? b.x + b.w - w : east ? b.x : b.x + (b.w - w) / 2,
    y: north ? b.y + b.h - h : south ? b.y : b.y + (b.h - h) / 2,
    w, h,
  };
}

export function scaleInto(from: Box, to: Box, box: Box): Box {
  const sx = from.w ? to.w / from.w : 1, sy = from.h ? to.h / from.h : 1;
  return { x: to.x + (box.x - from.x) * sx, y: to.y + (box.y - from.y) * sy, w: box.w * sx, h: box.h * sy };
}

export function resizeGroup(boxes: readonly Box[], handle: Handle, dx: number, dy: number, opts: { lock?: boolean; min?: number } = {}): Box[] {
  const from = boundsOf(boxes);
  if (!from) return [];
  const min = opts.min ?? MIN_EDGE;
  let fx = 0, fy = 0;
  for (const b of boxes) {
    if (b.w > 0) fx = Math.max(fx, Math.min(1, min / b.w));
    if (b.h > 0) fy = Math.max(fy, Math.min(1, min / b.h));
  }
  const to = resizeBox(from, handle, dx, dy, { lock: opts.lock, minW: Math.min(from.w, Math.max(min, from.w * fx)), minH: Math.min(from.h, Math.max(min, from.h * fy)) });
  return boxes.map((b) => scaleInto(from, to, b));
}

export const groupLocksRatio = (handle: Handle, allMedia: boolean, shift: boolean) => (allMedia && handle.length === 2 ? !shift : shift);
export const isMediaNode = (n: { type?: string; itemKind?: string; part?: string | null }) =>
  n.type === "item" && (n.itemKind === "image" || n.itemKind === "video" || /^assets\[\d+\]$/.test(n.part ?? ""));

export function boundsOf(boxes: readonly Box[]): Box | null {
  if (!boxes.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of boxes) { x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export const boxOf = (n: { left: number; top: number; width: number; height: number }): Box => ({ x: n.left - n.width / 2, y: n.top - n.height / 2, w: n.width, h: n.height });
export const boundsFromBox = (b: Box) => ({ left: b.x + b.w / 2, top: b.y + b.h / 2, width: b.w, height: b.h });
export const HANDLE_CURSOR: Record<Handle, string> = { n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize", ne: "nesw-resize", sw: "nesw-resize", nw: "nwse-resize", se: "nwse-resize" };
