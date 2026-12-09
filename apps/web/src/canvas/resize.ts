/**
 * Resize maths (pure; canvas audit #4). Boxes here are edge-based: x, y is the top-left corner. Every handle keeps the
 * opposite side still; an edge handle keeps the box centred on the other axis. Shift locks the start aspect ratio. A
 * group resize scales every box inside the group's bounds by the same factors, about the anchored side.
 */
export type Handle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
export const HANDLES: readonly Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Smallest edge a resize leaves (world units), as before. */
export const MIN_EDGE = 16;

export function resizeBox(b: Box, handle: Handle, dx: number, dy: number, opts: { lock?: boolean; min?: number; minW?: number; minH?: number } = {}): Box {
  const minW = opts.minW ?? opts.min ?? MIN_EDGE;
  const minH = opts.minH ?? opts.min ?? MIN_EDGE;
  const east = handle.includes("e");
  const west = handle.includes("w");
  const north = handle.includes("n");
  const south = handle.includes("s");
  let w = Math.max(minW, b.w + (east ? dx : west ? -dx : 0));
  let h = Math.max(minH, b.h + (south ? dy : north ? -dy : 0));
  if (opts.lock && b.w > 0 && b.h > 0) {
    const ratio = b.w / b.h;
    const horizontal = east || west;
    const vertical = north || south;
    // A corner follows the axis the pointer moved more on; an edge drives the other axis.
    if (horizontal && (!vertical || Math.abs(w / b.w - 1) >= Math.abs(h / b.h - 1))) h = w / ratio;
    else w = h * ratio;
    if (w < minW) [w, h] = [minW, minW / ratio];
    if (h < minH) [w, h] = [minH * ratio, minH];
  }
  const x = west ? b.x + b.w - w : east ? b.x : b.x + (b.w - w) / 2;
  const y = north ? b.y + b.h - h : south ? b.y : b.y + (b.h - h) / 2;
  return { x, y, w, h };
}

/** Where `box` goes when the group bounds go from `from` to `to`: same relative place, scaled by the same factors. */
export function scaleInto(from: Box, to: Box, box: Box): Box {
  const sx = from.w ? to.w / from.w : 1;
  const sy = from.h ? to.h / from.h : 1;
  return { x: to.x + (box.x - from.x) * sx, y: to.y + (box.y - from.y) * sy, w: box.w * sx, h: box.h * sy };
}

/**
 * Resize several boxes as one group (review 1z W11). The group cannot shrink past the scale at which its smallest
 * member reaches `min`, so every member keeps the same scale factors instead of being clamped one by one (which
 * distorted the group). A member already under `min` does not force the group to grow; it only stops the shrink.
 */
export function resizeGroup(boxes: readonly Box[], handle: Handle, dx: number, dy: number, opts: { lock?: boolean; min?: number } = {}): Box[] {
  const from = boundsOf(boxes);
  if (!from) return [];
  const min = opts.min ?? MIN_EDGE;
  let fx = 0;
  let fy = 0;
  for (const b of boxes) {
    if (b.w > 0) fx = Math.max(fx, Math.min(1, min / b.w));
    if (b.h > 0) fy = Math.max(fy, Math.min(1, min / b.h));
  }
  const to = resizeBox(from, handle, dx, dy, { lock: opts.lock, minW: Math.max(min, from.w * fx), minH: Math.max(min, from.h * fy) });
  return boxes.map((b) => scaleInto(from, to, b));
}

/**
 * Whether a group resize keeps its aspect ratio (review design/1d WARN 12). A corner drag on a group of media only
 * (images, videos, exploded image parts) keeps it by default, so no picture letterboxes; Shift frees it. Everywhere
 * else Shift locks it, as before.
 */
export const groupLocksRatio = (handle: Handle, allMedia: boolean, shift: boolean) => (allMedia && handle.length === 2 ? !shift : shift);

/** An item node that shows one picture or film: image and video items, and exploded image parts. */
export const isMediaNode = (n: { type?: string; itemKind?: string; part?: string | null }) =>
  n.type === "item" && (n.itemKind === "image" || n.itemKind === "video" || /^assets\[\d+\]$/.test(n.part ?? ""));

/** The bounds of several boxes; null for none. */
export function boundsOf(boxes: readonly Box[]): Box | null {
  if (!boxes.length) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const b of boxes) {
    x0 = Math.min(x0, b.x);
    y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w);
    y1 = Math.max(y1, b.y + b.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** A centre-based node (left, top = centre) as an edge-based box, and back. */
export const boxOf = (n: { left: number; top: number; width: number; height: number }): Box => ({
  x: n.left - n.width / 2,
  y: n.top - n.height / 2,
  w: n.width,
  h: n.height,
});
export const boundsFromBox = (b: Box) => ({ left: b.x + b.w / 2, top: b.y + b.h / 2, width: b.w, height: b.h });

export const HANDLE_CURSOR: Record<Handle, string> = {
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  nw: "nwse-resize",
  se: "nwse-resize",
};
