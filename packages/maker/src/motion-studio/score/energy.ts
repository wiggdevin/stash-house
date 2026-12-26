import type { Roi, ScoreMove } from "./manifest";

/** Times within this many ms agree. */
export const TOLERANCE_MS = 67;
/** Positions within this share of the frame agree. */
export const TOLERANCE_POSITION = 0.03;
/** Room for the last binary digit only, so 67.0 ms and 3.0% are inside. */
const EPS = 1e-6;
export const inTime = (ms: number) => Math.abs(ms) <= TOLERANCE_MS + EPS, inPlace = (share: number) => Math.abs(share) <= TOLERANCE_POSITION + EPS;
/** Width both videos are read at. The noise floor and likeness limits below hold for this size and for raw luma. */
export const SCORE_WIDTH = 480;
const LOW = 0.05, HIGH = 0.95, PAD_MS = 300, NOISE = 6, GRID = 24;
/** Likeness at rest: swapped parts reach 0.41 at most, right parts in another font 0.73 at least. */
export const SAME = 0.6;
/** Less than this share of a part left after taking out reused pixels, and there is nothing to score. */
const LEAST_LEFT = 0.1;

export interface Mask { roi: Roi; startMs: number; endMs: number; /** Where it is at a time, when it moves or is not always there. */ at?: (t: number) => { x: number; y: number; w: number; h: number } | null }

/** What is kept of one video for one region: change per frame and a small sample grid, never the pixels. */
export interface RegionTrace {
  times: readonly number[];
  change: Float64Array;
  /** 24x24 grey samples per frame, for comparing looks. Only kept near the times that are compared. */
  looks: (Uint8Array | undefined)[];
  /** Same grid: 1 where the sample is a reused pixel. */
  hidden: (Uint8Array | undefined)[];
  /** Share of the region that was not reused, per frame. */
  left: Float32Array;
}

interface Size { w: number; h: number }
const rect = (v: Size, roi: Roi) => [Math.floor(roi[0] * v.w), Math.floor(roi[1] * v.h), Math.min(v.w, Math.ceil(roi[2] * v.w)), Math.min(v.h, Math.ceil(roi[3] * v.h))] as const;

/** Reads one region from frames handed over in order. Looks are kept inside `spans` only, so a long clip with many parts stays small. */
export function regionReader(size: Size, times: readonly number[], roi: Roi, masks: readonly Mask[] = [], fromMs = -Infinity, toMs = Infinity, spans: readonly (readonly [number, number])[] = []) {
  const [x0, y0, x1, y1] = rect(size, roi), { w, h } = size;
  const trace: RegionTrace = { times, change: new Float64Array(times.length), looks: new Array(times.length), hidden: new Array(times.length), left: new Float32Array(times.length).fill(1) };
  const near = masks.filter((m) => m.roi[0] < roi[2] && m.roi[2] > roi[0] && m.roi[1] < roi[3] && m.roi[3] > roi[1]);
  const at: number[] = [];
  for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) at.push(Math.min(h - 1, Math.floor(y0 + ((j + 0.5) * (y1 - y0)) / GRID)) * w + Math.min(w - 1, Math.floor(x0 + ((i + 0.5) * (x1 - x0)) / GRID)));
  let key = "", hide: Uint8Array | undefined, left = 1, area = (x1 - x0) * (y1 - y0) || 1;
  const maskFor = (now: number, before: number) => {
    const on = near.filter((m) => m.startMs <= now && m.endMs >= before), next = on.map((m) => near.indexOf(m)).join();
    if (next === key) return;
    key = next; hide = on.length ? new Uint8Array(w * h) : undefined; area = 0;
    for (const m of on) { const [a, b, c, d] = rect(size, m.roi); for (let y = b; y < d; y++) hide!.fill(1, y * w + a, y * w + c); }
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (!hide?.[y * w + x]) area++;
    left = area / ((x1 - x0) * (y1 - y0) || 1); area ||= 1;
  };
  return {
    trace,
    read(f: number, now: Uint8Array, before: Uint8Array | null) {
      const t = times[f]!;
      if (t < fromMs || t > toMs) return;
      if (near.length) { maskFor(t, f ? times[f - 1]! : t); trace.left[f] = left; }
      if (before) {
        let s = 0;
        for (let y = y0; y < y1; y++) for (let p = y * w + x0, end = y * w + x1; p < end; p++) { const d = Math.abs(now[p]! - before[p]!); if (d > NOISE && !hide?.[p]) s += d; }
        trace.change[f] = s / area;
      }
      if (!spans.some(([a, b]) => t >= a && t <= b)) return;
      const look = new Uint8Array(GRID * GRID); for (let k = 0; k < at.length; k++) look[k] = now[at[k]!]!;
      trace.looks[f] = look;
      if (hide) { const off = new Uint8Array(at.length); for (let k = 0; k < at.length; k++) off[k] = hide[at[k]!]!; trace.hidden[f] = off; }
    },
  };
}

export interface Edges { start: number; end: number; total: number }
/**
 * Start and settle of the change nearest a listed move. Change is grouped into bursts split by more than two quiet
 * frames; the burst that overlaps the listed move most is used, so a small change nearby is not counted as part of it.
 * With `within`, a burst further than that many ms from the listed move is not taken for it.
 * Start is where 5% of the burst's change has happened, settle where 95% has, interpolated between frames.
 * `rest` is the share of the busiest frame under which a frame counts as quiet.
 */
export function edges(v: Pick<RegionTrace, "times" | "change">, lo: number, hi: number, m: Pick<ScoreMove, "startMs" | "endMs">, within?: number, rest = 0.02): Edges | null {
  const { times, change } = v, fs: number[] = [];
  for (let f = 1; f < times.length; f++) if (times[f]! > lo && times[f]! <= hi) fs.push(f);
  let peak = 0; for (const f of fs) peak = Math.max(peak, change[f]!);
  if (peak < 0.1) return null;
  const bursts: { a: number; b: number; total: number }[] = [];
  let cur: (typeof bursts)[number] | null = null, quiet = 0;
  for (const f of fs) {
    if (change[f]! >= peak * rest) { if (!cur) bursts.push((cur = { a: f, b: f, total: 0 })); cur.b = f; cur.total += change[f]!; quiet = 0; }
    else if (cur && ++quiet > 2) cur = null;
  }
  const mid = (m.startMs + m.endMs) / 2, over = (x: { a: number; b: number }) => Math.min(times[x.b]!, m.endMs) - Math.max(times[x.a - 1]!, m.startMs), off = (x: { a: number; b: number }) => Math.abs((times[x.a]! + times[x.b]!) / 2 - mid);
  const best = bursts.filter((x) => x.total >= 0.4 || x.total >= peak).sort((x, y) => over(y) - over(x) || off(x) - off(y))[0];
  if (!best || (within !== undefined && over(best) < -within)) return null;
  let sum = 0, start: number | null = null;
  for (let f = best.a; f <= best.b; f++) {
    if (change[f]! < peak * rest) continue;
    const p = sum / best.total, q = (sum + change[f]!) / best.total, at = (k: number) => times[f - 1]! + ((k - p) / (q - p)) * (times[f]! - times[f - 1]!);
    if (start === null && q >= LOW) start = at(LOW);
    if (q >= HIGH) return { start: start!, end: at(HIGH), total: best.total };
    sum += change[f]!;
  }
  return null;
}

/** Correlation of two sample grids, 1 for the same picture. Two flat regions compare by level. */
export function likeness(a: Uint8Array, b: Uint8Array, hideA?: Uint8Array, hideB?: Uint8Array): number | null {
  let sa = 0, sb = 0, aa = 0, bb = 0, ab = 0, diff = 0, c = 0;
  for (let k = 0; k < a.length; k++) { if (hideA?.[k] || hideB?.[k]) continue; const p = a[k]!, q = b[k]!; c++; sa += p; sb += q; aa += p * p; bb += q * q; ab += p * q; diff += Math.abs(p - q); }
  if (!c) return null;
  const va = aa - (sa * sa) / c, vb = bb - (sb * sb) / c;
  if (va < 40 * c && vb < 40 * c) return diff / c < 12 ? 1 : 0;
  return va && vb ? (ab - (sa * sb) / c) / Math.sqrt(va * vb) : 0;
}
export const frameAt = (times: readonly number[], ms: number) => { let k = 0; while (k + 1 < times.length && times[k + 1]! <= ms + 1) k++; return k; };

/** Best likeness to the reference at a time, over the render's frames within the time tolerance. -1 when there are none. */
export function likenessAt(ref: RegionTrace, got: RegionTrace, ms: number): number {
  const f = frameAt(ref.times, ms), a = ref.looks[f]; let best = -Infinity;
  if (!a) return -1; let covered = false;
  for (let g = 0; g < got.times.length; g++) { const b = got.looks[g]; if (b && inTime(got.times[g]! - ref.times[f]!)) { const v = likeness(a, b, ref.hidden[f], got.hidden[g]); if (v === null) covered = true; else best = Math.max(best, v); } }
  // Reused pixels cover all of it at this time, so there is nothing to hold against the render.
  return best === -Infinity ? (covered ? 1 : -1) : best;
}

export interface Bounds { startMs: number; endMs: number }
/** A move's search window: up to 300 ms around it, stopping half way to the same part's neighbours and at the shot's ends. */
export function windowOf(moves: readonly ScoreMove[], i: number, shot?: Bounds): [number, number] {
  const m = moves[i]!, lo = Math.max(m.startMs - PAD_MS, i ? (moves[i - 1]!.endMs + m.startMs) / 2 : -Infinity), hi = Math.min(m.endMs + PAD_MS, i + 1 < moves.length ? (m.endMs + moves[i + 1]!.startMs) / 2 : Infinity);
  return shot ? [Math.max(lo, shot.startMs), Math.min(hi, shot.endMs)] : [lo, hi];
}
/** Moves in order, on the annotator's own times where they were kept. */
const PAD_LOOK = PAD_MS + 2 * TOLERANCE_MS;
/** The times whose looks a move or a cut compares. */
export const lookSpans = (moves: readonly ScoreMove[]) => moves.map((m) => [m.startMs - PAD_LOOK, m.endMs + PAD_LOOK] as const);
export const listed = (moves: readonly ScoreMove[]) => moves.map((m) => (m.eyeMs ? { ...m, startMs: m.eyeMs[0], endMs: m.eyeMs[1] } : m)).sort((a, b) => a.startMs - b.startMs);

/** Whether reused pixels cover the region while something moves: all of the time, some of it, or never. */
export function reusedDuring(v: RegionTrace, startMs: number, endMs: number): "all" | "some" | "none" {
  let on = 0, n = 0; for (let f = frameAt(v.times, startMs); f < v.times.length && (v.times[f]! <= endMs || !n); f++) { n++; if (v.left[f]! < LEAST_LEFT) on++; }
  return !on ? "none" : on === n ? "all" : "some";
}

export type MoveOutcome =
  | { status: "unmeasured"; reason: string }
  | { status: "excluded"; reason: string }
  | { status: "miss"; reason: "does not move"; refMs: [number, number] }
  | { status: "pass" | "miss"; reason: "" | "timing" | "amount" | "looks"; refMs: [number, number]; startOffMs: number; endOffMs: number; changeRatio: number; likeness: [number, number, number] };

/** One listed move, scored from pixel change alone. `gotShot` lets a cut that lands a frame off keep its own window. */
export function scoreMove(ref: RegionTrace, got: RegionTrace, moves: readonly ScoreMove[], i: number, shot?: Bounds, gotShot = shot): MoveOutcome {
  const m = moves[i]!, reused = [ref, got].map((v) => reusedDuring(v, m.startMs, m.endMs));
  if (reused.includes("all")) return { status: "excluded", reason: "this region is filled with pixels reused from the reference" };
  if (reused.includes("some")) return { status: "unmeasured", reason: "pixels reused from the reference cover this region for part of the move" };
  const [lo, hi] = windowOf(moves, i, shot), [glo, ghi] = windowOf(moves, i, gotShot), r = edges(ref, lo, hi, m, TOLERANCE_MS), g = edges(got, glo, ghi, m);
  if (!r) return { status: "unmeasured", reason: "no change was found in the reference here, so the manifest is wrong for this move" };
  const refMs: [number, number] = [r.start, r.end];
  if (!g) return { status: "miss", reason: "does not move", refMs };
  const startOffMs = g.start - r.start, endOffMs = g.end - r.end, like = [lo, (r.start + r.end) / 2, hi].map((t) => likenessAt(ref, got, t)) as [number, number, number], changeRatio = g.total / r.total;
  const timing = inTime(startOffMs) && inTime(endOffMs), amount = changeRatio >= 0.5 && changeRatio <= 2, looks = Math.min(like[0], like[2]) >= SAME;
  return { status: timing && amount && looks ? "pass" : "miss", reason: !timing ? "timing" : !amount ? "amount" : !looks ? "looks" : "", refMs, startOffMs, endOffMs, changeRatio, likeness: like };
}
