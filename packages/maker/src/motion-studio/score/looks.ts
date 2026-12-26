import { sizeFor, streamFrames, type DecodeOptions, type VideoSource } from "../measure/decode";
import { together } from "../together";
import { boxAt, type Path } from "./boxes";
import { TOLERANCE_MS } from "./energy";
import type { BoxSample } from "./manifest";

/**
 * Whether a small part shows the same thing in both videos, read close by. The whole-frame check lets every pixel lie 3% of
 * the frame away, and that is more than a letter: there one word can stand in for another. Here both are laid over each
 * other and compared piece by piece, each piece about a letter wide. This only speaks against: the right word in quite
 * another font can look as unlike as a wrong one, and a single wrong letter can look as alike as another weight.
 */
const WIDTH = 960, TALL = 28, SHIFT = 3, PIECE = 22, FAINT = 6;
/** Taller than this share of the frame, a part is seen well enough by the whole-frame check. */
const MOST_HEIGHT = 0.15;
/** Under this a piece is not the same. The right words of a real piece stay over 0.74 and three whole wrong ones under 0.4. */
export const SAME_LOOK = 0.55;

export interface LookAt { box: BoxSample; got: Path }
interface Patch { w: number; h: number; px: Float32Array }
/** A box and a rim of `SHIFT` around it, drawn at a common size. */
function patchOf(px: Uint8Array, W: number, H: number, b: Omit<BoxSample, "t">, w: number, h: number): Patch {
  const out: Patch = { w: w + 2 * SHIFT, h: h + 2 * SHIFT, px: new Float32Array((w + 2 * SHIFT) * (h + 2 * SHIFT)) }, sx = (b.w * W) / w, sy = (b.h * H) / h, n = Math.max(1, Math.ceil(Math.max(sx, sy)));
  for (let y = 0; y < out.h; y++) for (let x = 0; x < out.w; x++) {
    let s = 0; for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const u = Math.min(W - 1, Math.max(0, Math.floor(b.x * W + (x - SHIFT + (i + 0.5) / n) * sx))), v = Math.min(H - 1, Math.max(0, Math.floor(b.y * H + (y - SHIFT + (j + 0.5) / n) * sy))); s += px[v * W + u]!; }
    out.px[y * out.w + x] = s / (n * n);
  }
  return out;
}
/** How alike a piece of each is: 1 is the same but for its contrast. */
function alike(a: Patch, b: Patch, x0: number, w: number, dx: number, dy: number): { v: number; range: number } {
  let sa = 0, sb = 0, aa = 0, bb = 0, ab = 0; const n = w * (a.h - 2 * SHIFT);
  for (let y = SHIFT; y < a.h - SHIFT; y++) for (let x = x0; x < x0 + w; x++) { const p = a.px[y * a.w + x]!, q = b.px[(y + dy) * b.w + x + dx]!; sa += p; sb += q; aa += p * p; bb += q * q; ab += p * q; }
  const va = aa - (sa * sa) / n, vb = bb - (sb * sb) / n; return { v: va < 1 || vb < 1 ? 0 : (ab - (sa * sb) / n) / Math.sqrt(va * vb), range: Math.sqrt(Math.max(0, va) / n) };
}
/** The piece that is least alike, each at its best place. A piece with hardly anything in it says nothing. */
function least(a: Patch, b: Patch): number {
  const w = a.w - 2 * SHIFT, k = Math.min(PIECE, w), range = alike(a, a, SHIFT, w, 0, 0).range; let out = 1;
  for (let x = SHIFT; x + k <= SHIFT + w; x += Math.max(1, k >> 2)) { if (alike(a, a, x, k, 0, 0).range < Math.max(FAINT, range / 2)) continue; let best = -1; for (let dy = -SHIFT; dy <= SHIFT; dy++) for (let dx = -SHIFT; dx <= SHIFT; dx++) best = Math.max(best, alike(a, b, x, k, dx, dy).v); out = Math.min(out, best); }
  return out;
}

/** How alike each is at its worst, at the moment within the time tolerance that fits best. Null where it cannot be read this way. */
export async function lookAt(asks: readonly LookAt[], ref: VideoSource, got: VideoSource, opts: DecodeOptions): Promise<(number | null)[]> {
  const { w: W, h: H } = sizeFor(ref, Math.min(WIDTH, ref.width)), fmt = { width: W, height: H, pix: "gray" as const }, out: (number | null)[] = asks.map(() => null);
  const sizes = asks.map(({ box: b }) => { const h = Math.min(TALL, Math.round(b.h * H)); return b.h <= MOST_HEIGHT && h >= 6 && b.w * W >= 6 ? { w: Math.max(6, Math.round((b.w * W * h) / (b.h * H))), h } : null; }), last = Math.max(-1, ...asks.flatMap((a, i) => (sizes[i] ? [a.box.t] : []))); if (last < 0) return out;
  /** Hands over each frame with the asks it is shown for. */
  const read = async (v: VideoSource, slack: number, signal: AbortSignal, take: (i: number, t: number, px: Uint8Array) => void) => { for await (const f of streamFrames(v, fmt, { ...opts, signal })) { if (f.timeMs > last + slack) break; const end = v.times[f.index + 1] ?? Infinity; asks.forEach((a, i) => { if (sizes[i] && f.timeMs <= a.box.t + slack && end > a.box.t - slack) take(i, f.timeMs, f.data); }); } };
  const mine = new Map<number, Patch>(), theirs = asks.map((): Patch[] => []);
  await together(opts.signal, (signal) => [
    read(ref, 0.01, signal, (i, _, px) => { mine.set(i, patchOf(px, W, H, asks[i]!.box, sizes[i]!.w, sizes[i]!.h)); }),
    read(got, TOLERANCE_MS, signal, (i, t, px) => {
      const { box: b, got } = asks[i]!, g = boxAt(got, t), { w, h } = sizes[i]!; if (!g) return;
      // The same place, its own box, and one of the reference's size: the box of the same word may be read a little larger, smaller or to one side.
      theirs[i]!.push(patchOf(px, W, H, b, w, h), patchOf(px, W, H, g, w, h), patchOf(px, W, H, { x: g.x + (g.w - b.w) / 2, y: g.y + (g.h - b.h) / 2, w: b.w, h: b.h }, w, h));
    }),
  ]);
  asks.forEach((_, i) => { const a = mine.get(i); if (!a) return; for (const b of theirs[i]!) { out[i] = Math.max(out[i] ?? -1, least(a, b)); if (out[i]! >= SAME_LOOK) break; } });
  return out;
}
