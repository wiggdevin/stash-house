import { TOLERANCE_MS, TOLERANCE_POSITION } from "./energy";
import type { BoxSample } from "./manifest";

/**
 * What is laid over film. The whole-frame check leaves film out, and with it all that lies on it, so there the boxes alone
 * would say that a title is right whatever it reads. Film never rests, so the marks of a part that does can be told from it:
 * they are the pixels that keep one level, with an edge close by. They have to be in both videos, at the same level.
 */
const STEADY = 30, EDGE = 35, LIGHT = 195, DARK = 45, LEVEL = 40, LEAST = 24, ALIKE = 0.8, MOST = 1200;
/** Resting for less than this, a part has too few frames to be told from film. */
const LEAST_FRAMES = 4, MOVED = 0.004;

export interface Rest { box: BoxSample; startMs: number; endMs: number }
/** The longest time a part stands still, fully shown, less the tolerance at both ends: the render may come and go that much later. */
export function restOf(v: readonly BoxSample[]): Rest | null {
  let best: Rest | null = null, a = 0;
  for (let i = 0; i <= v.length; i++) {
    const from = v[a], b = v[i]; if (b && from && (b.opacity ?? 1) >= 0.95 && Math.max(Math.abs(b.x - from.x), Math.abs(b.y - from.y), Math.abs(b.w - from.w), Math.abs(b.h - from.h)) <= MOVED) continue;
    if (i > a && from && (!best || v[i - 1]!.t - from.t > best.endMs - best.startMs)) best = { box: from, startMs: from.t, endMs: v[i - 1]!.t }; a = b && (b.opacity ?? 1) < 0.95 ? i + 1 : i;
  }
  return best && best.endMs - best.startMs > 2 * TOLERANCE_MS ? { ...best, startMs: best.startMs + TOLERANCE_MS, endMs: best.endMs - TOLERANCE_MS } : null;
}

export interface Levels { lo: Uint8Array; hi: Uint8Array; w: number; h: number; box: [number, number, number, number]; frames: number }
/** The lowest and highest level of each pixel round a part while it rests. */
export function levelReader({ w, h }: { w: number; h: number }, { box: b, startMs, endMs }: Rest) {
  const out: Levels = { lo: new Uint8Array(w * h).fill(255), hi: new Uint8Array(w * h), w, h, frames: 0, box: [Math.floor(b.x * w) - 1, Math.floor(b.y * h) - 1, Math.ceil((b.x + b.w) * w) + 1, Math.ceil((b.y + b.h) * h) + 1] };
  const X = Math.ceil(w * TOLERANCE_POSITION) + 12, Y = Math.ceil(h * TOLERANCE_POSITION) + 2, [x0, y0, x1, y1] = [Math.max(0, out.box[0] - X), Math.max(0, out.box[1] - Y), Math.min(w, out.box[2] + X), Math.min(h, out.box[3] + Y)];
  return { levels: out, read(t: number, px: Uint8Array) { if (t < startMs || t > endMs) return; out.frames++; for (let y = y0; y < y1; y++) for (let p = y * w + x0; p < y * w + x1; p++) { const v = px[p]!; if (v < out.lo[p]!) out.lo[p] = v; if (v > out.hi[p]!) out.hi[p] = v; } } };
}

/** The steady pixels with an edge beside them: near white and near black ones each by themselves, or those of any level when there are none. Film has steady edges too, and it may be other film in the render. */
function marksOf({ lo, hi, w, h, box }: Levels, dx = 0, dy = 0): number[][] {
  const light: number[] = [], dark: number[] = [], any: number[] = [], x0 = Math.max(0, box[0] + dx), x1 = Math.min(w, box[2] + dx);
  for (let y = Math.max(0, box[1] + dy); y < Math.min(h, box[3] + dy); y++) for (let x = x0; x < x1; x++) {
    const p = y * w + x; if (hi[p]! - lo[p]! > STEADY) continue; let edge = false;
    for (let k = 2; k <= 8 && !edge; k += 2) for (const q of [x >= k ? p - k : -1, x + k < w ? p + k : -1]) if (q >= 0 && lo[q]! <= hi[q]! && Math.max(lo[p]! - lo[q]!, hi[q]! - hi[p]!) > EDGE) edge = true;
    if (edge) { any.push(p); if (lo[p]! >= LIGHT) light.push(p); else if (hi[p]! <= DARK) dark.push(p); }
  }
  const sure = [light, dark].filter((v) => v.length >= LEAST); return sure.length ? sure : any.length >= LEAST ? [any] : [];
}
/** Share of the marks that stand at the same level in the other video, moved by this much. A pixel beside it will do. */
function found(marks: readonly number[], a: Levels, b: Levels, dx: number, dy: number): number {
  const every = Math.ceil(marks.length / MOST); let n = 0, on = 0;
  for (let i = 0; i < marks.length; i += every) {
    const p = marks[i]!, x = (p % a.w) + dx, y = Math.floor(p / a.w) + dy, v = (a.lo[p]! + a.hi[p]!) / 2; n++; let hit = false;
    for (let j = Math.max(0, y - 1); j <= Math.min(b.h - 1, y + 1) && !hit; j++) for (let k = Math.max(0, x - 1); k <= Math.min(b.w - 1, x + 1) && !hit; k++) { const q = j * b.w + k; hit = b.lo[q]! <= b.hi[q]! && Math.abs(b.lo[q]! - v) <= LEVEL && Math.abs(b.hi[q]! - v) <= LEVEL; }
    if (hit) on++;
  }
  return on / n;
}
/** Why the render's own picture does not show these marks, or "" when it does. */
export function sameMarks(ref: Levels | undefined, got: Levels | undefined): string {
  if (!ref || !got || Math.min(ref.frames, got.frames) < LEAST_FRAMES) return "it lies on film and does not rest there long enough to be told from it";
  const own = marksOf(ref); if (!own.length) return "it lies on film and has no marks that can be told from it"; if (ref.w !== got.w || ref.h !== got.h) return "it lies on film, and the two pictures have no common size";
  const X = Math.floor(ref.w * TOLERANCE_POSITION), Y = Math.floor(ref.h * TOLERANCE_POSITION), least = (sets: number[][], a: Levels, b: Levels, dx: number, dy: number) => Math.min(...sets.map((m) => found(m, a, b, dx, dy)));
  let best = { v: -1, dx: 0, dy: 0 }; for (let dy = -Y; dy <= Y; dy++) for (let dx = -X; dx <= X; dx++) { const v = least(own, ref, got, dx, dy); if (v > best.v || (v === best.v && Math.hypot(dx, dy) < Math.hypot(best.dx, best.dy))) best = { v, dx, dy }; }
  const back = best.v >= ALIKE ? marksOf(got, best.dx, best.dy) : []; return back.length && least(back, got, ref, -best.dx, -best.dy) >= ALIKE ? "" : "it lies on film, and what it shows there is not the same in the two videos";
}
