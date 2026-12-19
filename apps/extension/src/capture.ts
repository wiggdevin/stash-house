export const CAPTURE_GAP_MS = 550;
export const CANVAS_MAX_SIDE = 32_767;
export const CANVAS_MAX_AREA = 268_435_456;
const CAPTURE_MAX_BYTES = 25 * 1024 * 1024;

export const maxDocHeight = (widthPx: number, scale: number) => Math.floor(Math.min(CANVAS_MAX_SIDE, Math.floor(CANVAS_MAX_AREA / Math.max(1, widthPx))) / scale);

export function planFrames(docH: number, viewH: number, maxH = Infinity): number[] {
  const h = Math.min(docH, maxH);
  if (!(viewH > 0) || !(h > 0)) return [];
  const ys: number[] = [];
  for (let y = 0; y + viewH < h; y += viewH) ys.push(y);
  ys.push(Math.max(0, h - viewH));
  return ys;
}

export interface Slice { srcY: number; dstY: number; h: number; }

export function stitchPlan(ys: readonly number[], viewH: number, docH: number, scale: number): { height: number; slices: Slice[] } {
  const height = Math.round(docH * scale);
  const slices: Slice[] = [];
  let covered = 0;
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

export function cropRect(r: { x: number; y: number; w: number; h: number }, scale: number, bw: number, bh: number) {
  const x = Math.max(0, Math.round(r.x * scale));
  const y = Math.max(0, Math.round(r.y * scale));
  const w = Math.min(bw, Math.round((r.x + r.w) * scale)) - x;
  const h = Math.min(bh, Math.round((r.y + r.h) * scale)) - y;
  return w >= 2 && h >= 2 ? { x, y, w, h } : null;
}

export const ENCODE_STEPS = [
  { type: "image/png", quality: 1, scale: 1 },
  { type: "image/jpeg", quality: 0.9, scale: 1 },
  { type: "image/jpeg", quality: 0.85, scale: 0.75 },
  { type: "image/jpeg", quality: 0.8, scale: 0.5 },
] as const;

export async function encodeUnder(encode: (s: (typeof ENCODE_STEPS)[number]) => Promise<Blob>, max = CAPTURE_MAX_BYTES) {
  for (const step of ENCODE_STEPS) {
    const blob = await encode(step);
    if (blob.size <= max) return { blob, step };
  }
  throw new Error("The capture is too large to stash");
}

export const waitBeforeCapture = (lastAt: number, now: number) => Math.max(0, lastAt + CAPTURE_GAP_MS - now);
