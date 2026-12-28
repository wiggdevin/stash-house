import { sizeFor, streamFrames, type DecodeOptions, type VideoSource } from "./decode";
import type { ShotSpan } from "./shots";

/** Same width, luma and noise floor as the scorer, so both agree on what counts as change. */
const WIDTH = 480, NOISE = 6, BLOCK = 8, SMALL = 120;

export interface ShotSurvey {
  /** Share of pixels with no slope at all around them. Flat design is mostly flat; footage has grain and detail everywhere. */
  flat: number;
  /** Median share of blocks that change from one frame to the next. */
  stir: number;
  /** Whole-picture movement between frames about a quarter second apart, in shares of the frame, where one shift or zoom explains the change. */
  camera: { fromMs: number; toMs: number; dx: number; dy: number; zoom: number; explains: number }[];
}
export interface Survey {
  cols: number; rows: number;
  /** Per frame, change against the frame before in each 8 px block, above the noise floor. */
  change: Uint16Array[];
  /** The part of that change no shift of under a pixel explains: levels that were not there within one pixel in the other frame. */
  fresh: Uint16Array[];
  /** The same between frames about a quarter of a second apart inside one shot, for what changes too slowly to show from frame to frame. */
  slow: { from: number; to: number; map: Uint16Array; fresh: Uint16Array }[];
  shots: ShotSurvey[];
}

function shiftBetween(a: Uint8Array, b: Uint8Array, w: number, h: number) {
  const at = (dx: number, dy: number, z: number) => { let d = 0, n = 0; for (let y = 6; y < h - 6; y += 2) for (let x = 6; x < w - 6; x += 2) { const sx = Math.round((x - w / 2) / z + w / 2 - dx), sy = Math.round((y - h / 2) / z + h / 2 - dy); if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue; d += Math.abs(b[y * w + x]! - a[sy * w + sx]!); n++; } return d / Math.max(1, n); };
  const still = at(0, 0, 1); let best = { dx: 0, dy: 0, zoom: 1, d: still };
  for (const zoom of [1, 0.94, 0.97, 1.03, 1.06]) for (let dy = -6; dy <= 6; dy++) for (let dx = -6; dx <= 6; dx++) { const d = at(dx, dy, zoom); if (d < best.d - 0.01) best = { dx, dy, zoom, d }; }
  return { dx: best.dx / w, dy: best.dy / h, zoom: best.zoom, still, explains: still > 0 ? 1 - best.d / still : 0 };
}

/** One pass at the scorer's size. Keeps a small change map per frame, never the frames. */
export async function surveyShots(v: VideoSource, shots: readonly ShotSpan[], opts: DecodeOptions = {}): Promise<Survey> {
  const { w: W, h } = sizeFor(v, WIDTH), cols = Math.ceil(W / BLOCK), rows = Math.ceil(h / BLOCK), change: Uint16Array[] = [], fresh: Uint16Array[] = [], sw = Math.max(2, Math.min(SMALL, W >> 2)), sh = Math.max(2, Math.round((h * sw) / W)), step = W / sw, gap = Math.max(1, Math.round(250 / Math.max(1, v.frameMs)));
  const sums = shots.map(() => ({ flat: 0, n: 0, stir: [] as number[], camera: [] as ShotSurvey["camera"] })); const slow: Survey["slow"] = [], beyond = (v: number, o: Uint8Array, x: number, y: number) => { let lo = 255, hi = 0; for (let j = Math.max(0, y - 1); j <= Math.min(h - 1, y + 1); j++) for (let i = Math.max(0, x - 1); i <= Math.min(W - 1, x + 1); i++) { const q = o[j * W + i]!; if (q < lo) lo = q; if (q > hi) hi = q; } return Math.max(0, lo - v, v - hi); };
  const diff = (a: Uint8Array, b: Uint8Array) => { const map = new Uint16Array(cols * rows), fresh = new Uint16Array(cols * rows); for (let y = 0; y < h; y++) for (let x = 0; x < W; x++) { const p = y * W + x, d = Math.abs(a[p]! - b[p]!); if (d <= NOISE) continue; const q = (y >> 3) * cols + (x >> 3), e = Math.max(beyond(a[p]!, b, x, y), beyond(b[p]!, a, x, y)); map[q]! += d; if (e > NOISE) fresh[q]! += e; } return { map, fresh }; }; let prev: Uint8Array | null = null, k = 0, mark: { f: number; px: Uint8Array; full: Uint8Array } | null = null;
  for await (const f of streamFrames(v, { width: W, height: h, pix: "gray" }, opts)) {
    while (k + 1 < shots.length && f.index > shots[k]!.last) { k++; mark = null; }
    const shot = shots[k]!, px = f.data, both = prev ? diff(px, prev) : { map: new Uint16Array(cols * rows), fresh: new Uint16Array(cols * rows) }, map = both.map, sum = sums[k]!, clean = f.index >= shot.cleanFirst && f.index <= shot.cleanLast;
    if (prev && clean && f.index > shot.cleanFirst) { let n = 0; for (const c of map) if (c) n++; sum.stir.push(n / map.length); }
    change.push(map); fresh.push(both.fresh);
    if (clean && (f.index - shot.cleanFirst) % 6 === 0) { let flat = 0, n = 0; for (let y = 1; y < h - 1; y += 2) for (let x = 1; x < W - 1; x += 2) { const p = y * W + x, c = px[p]!; n++; if (Math.max(Math.abs(c - px[p - 1]!), Math.abs(c - px[p + 1]!), Math.abs(c - px[p - W]!), Math.abs(c - px[p + W]!)) <= 1) flat++; } if (n) { sum.flat += flat / n; sum.n++; } }
    if (clean && (!mark || f.index - mark.f >= gap)) {
      const small = new Uint8Array(sw * sh); for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) { let s = 0, n = 0; const y0 = Math.floor((y * h) / sh), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / sh)); for (let j = y0; j < y1; j++) for (let i = Math.floor(x * step); i < Math.floor((x + 1) * step); i++) { s += px[j * W + i]!; n++; } small[y * sw + x] = s / Math.max(1, n); }
      if (mark) { slow.push({ from: mark.f, to: f.index, ...diff(px, mark.full) }); const m = shiftBetween(mark.px, small, sw, sh); if (m.still > 1.5 && m.explains > 0.3 && (m.dx || m.dy || m.zoom !== 1)) sum.camera.push({ fromMs: v.times[mark.f]!, toMs: f.timeMs, dx: m.dx, dy: m.dy, zoom: m.zoom, explains: m.explains }); }
      mark = { f: f.index, px: small, full: px };
    }
    prev = px;
  }
  const mid = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[a.length >> 1]! : 0);
  return { cols, rows, change, fresh, slow, shots: sums.map((s) => ({ flat: s.n ? s.flat / s.n : 0, stir: mid(s.stir), camera: s.camera })) };
}

/** Change inside a box (shares of the frame) for frames a to b, for finding when it goes quiet. */
export function changeIn(s: Survey, box: readonly [number, number, number, number], a: number, b: number): Float64Array {
  const x0 = Math.max(0, Math.floor(box[0] * s.cols)), y0 = Math.max(0, Math.floor(box[1] * s.rows)), x1 = Math.min(s.cols, Math.ceil(box[2] * s.cols)), y1 = Math.min(s.rows, Math.ceil(box[3] * s.rows)), out = new Float64Array(Math.max(0, b - a + 1));
  for (let f = a; f <= b; f++) { const m = s.change[f]; if (!m) continue; let t = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) t += m[y * s.cols + x]!; out[f - a] = t; }
  return out;
}

/** Blocks of a box that count as changed, as in `holds`, and the share of them that has to, most of the time it rests, for it to be film. */
const STIRS = 200, FILMED = 0.1;
/** Frames before and after a change in which the box has to stay where it is, or a still that slides slowly would be film. */
const RESTS = 6;
/** Whether the picture in a box goes on changing while the box itself rests, fully shown. `frames` are those of its samples. */
export function filmed(s: Survey, frames: readonly number[], boxes: readonly { x: number; y: number; w: number; h: number; opacity: number }[]): boolean {
  const at = new Map(frames.map((f, k) => [f, boxes[k]!])), shares: number[] = [];
  const share = (map: Uint16Array | undefined, from: number, to: number) => {
    const b = at.get(to); if (!map || !b || !at.has(from) || [from - RESTS, from, to, to + RESTS].some((f) => { const a = at.get(f); return a && (a.opacity < 0.95 || Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h)) > 0.003); })) return;
    let n = 0, on = 0; for (let y = Math.max(0, Math.ceil(b.y * s.rows)); y < Math.min(s.rows, Math.floor((b.y + b.h) * s.rows)); y++) for (let x = Math.max(0, Math.ceil(b.x * s.cols)); x < Math.min(s.cols, Math.floor((b.x + b.w) * s.cols)); x++) { n++; if (map[y * s.cols + x]! >= STIRS) on++; } if (n) shares.push(on / n);
  };
  for (const g of s.slow) share(g.map, g.from, g.to); if (!shares.length) for (const f of frames) share(s.change[f], f - 1, f);
  return shares.length > 0 && shares.sort((a, b) => a - b)[shares.length >> 1]! > FILMED;
}
