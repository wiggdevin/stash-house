import { edges, inPlace, inTime, TOLERANCE_MS, windowOf, type Bounds, type Edges } from "./energy";
import type { BoxLimits, BoxSample, ScoreMove } from "./manifest";
import { fades } from "./traces";

export interface BoxPosition {
  status: "pass" | "miss" | "unmeasured";
  compared: number;
  /** Reference boxes the render has nothing for, and render boxes the reference has nothing for. Not counted within the time tolerance of the part's own appearing or going. */
  missing: number; extra: number;
  /** First time of either, ms. */
  missingAt: number | null; extraAt: number | null;
  meanError: number;
  worst: { error: number; t: number; dx: number; dy: number; dw: number; dh: number } | null;
  /** Set when the same path a little earlier or later would fit: the fault is timing, not place. */
  lateMs: number | null;
}
/** How far apart two boxes are: the largest distance between two like edges. */
export const gap = (a: Omit<BoxSample, "t">, b: Omit<BoxSample, "t">) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.x + a.w - b.x - b.w), Math.abs(a.y + a.h - b.y - b.h));

/** One part's boxes as a path with gaps: read between two samples, but never across a time when it was gone. */
export interface Path { samples: readonly BoxSample[]; /** Time from one sample to the next, as it mostly is. */ every: number; step: number; /** Spans it is on screen. */ runs: [number, number][] }
export function pathOf(samples: readonly BoxSample[], frameMs: number): Path {
  const gaps = samples.slice(1).map((s, i) => s.t - samples[i]!.t).sort((a, b) => a - b), every = Math.max(frameMs, gaps[gaps.length >> 1] ?? 0), step = Math.max(frameMs, Math.min(TOLERANCE_MS, every)), runs: [number, number][] = [];
  samples.forEach((s, i) => { if (i && s.t - samples[i - 1]!.t <= step * 1.6) runs.at(-1)![1] = s.t; else runs.push([s.t, s.t]); });
  return { samples, every, step, runs };
}
/** The box at a time, worked out between its two neighbours. Null while the part is off screen. */
export function boxAt(p: Path, t: number): BoxSample | null {
  const run = p.runs.find(([a, b]) => t >= a - p.step * 0.6 && t <= b + p.step * 0.6); if (!run) return null;
  const at = Math.min(run[1], Math.max(run[0], t)); let i = p.samples.findIndex((s) => s.t >= at); if (i < 0) i = p.samples.length - 1;
  const b = p.samples[i]!, a = p.samples[i - 1]; if (b.t === at || !a) return b;
  const k = (at - a.t) / (b.t - a.t), mix = (x: number, y: number) => x + k * (y - x); return { t, x: mix(a.x, b.x), y: mix(a.y, b.y), w: mix(a.w, b.w), h: mix(a.h, b.h) };
}
/** True within the time tolerance of the part appearing or going. The clip's own start and end are neither. */
const atEdge = (p: Path, t: number, from: number, to: number) => p.runs.some(([a, b]) => (a > from + p.step * 0.6 && inTime(t - a)) || (b < to - p.step * 0.6 && inTime(t - b)));

/** Places on the way between two samples that are looked at, on each side of a time. */
const BETWEEN = 16;
/** Reference and render boxes against each other, both ways round. Each edge may be off by 3% of the frame at some moment within 67 ms. */
export function scorePositions(ref: readonly BoxSample[], got: readonly BoxSample[], frameMs: number, span: Bounds = { startMs: ref[0]?.t ?? 0, endMs: Math.max(ref.at(-1)?.t ?? 0, got.at(-1)?.t ?? 0) }): BoxPosition {
  const out: BoxPosition = { status: "unmeasured", compared: 0, missing: 0, extra: 0, missingAt: null, extraAt: null, meanError: 0, worst: null, lateMs: null };
  if (!ref.length) return out;
  const a = pathOf(ref, frameMs), b = pathOf(got, frameMs), nearby = (p: Path, t: number) => [...p.samples.filter((g) => inTime(g.t - t)), ...Array.from({ length: 2 * BETWEEN + 1 }, (_, i) => boxAt(p, t + (i / BETWEEN - 1) * TOLERANCE_MS) ?? []).flat()];
  let sum = 0; const worse = (error: number, r: BoxSample, g: BoxSample, t: number) => { if (!out.worst || error > out.worst.error) out.worst = { error, t, dx: g.x + g.w / 2 - r.x - r.w / 2, dy: g.y + g.h / 2 - r.y - r.h / 2, dw: g.w - r.w, dh: g.h - r.h }; };
  for (const r of ref) {
    const now = boxAt(b, r.t);
    if (!now && !atEdge(a, r.t, span.startMs, span.endMs)) { out.missing++; out.missingAt ??= r.t; continue; }
    if (!now) continue;
    let g = now, e = gap(r, now); if (!inPlace(e)) for (const c of nearby(b, r.t)) { const v = gap(r, c); if (v < e) { e = v; g = c; } }
    out.compared++; sum += e; worse(e, r, g, r.t);
  }
  // The render's own boxes too, or one that is elsewhere for a moment would be made good by those beside it.
  for (const g of got) {
    const now = boxAt(a, g.t); if (!now) { if (!atEdge(a, g.t, span.startMs, span.endMs)) { out.extra++; out.extraAt ??= g.t; } continue; }
    // Where the reference is only just being followed, what it was a frame before is not known: two words may still have been read as one.
    if (inPlace(gap(now, g)) || atEdge(a, g.t, span.startMs, span.endMs)) continue; let r = now; for (const c of nearby(a, g.t)) if (gap(c, g) < gap(r, g)) r = c; if (!inPlace(gap(r, g))) worse(gap(r, g), r, g, g.t);
  }
  out.meanError = out.compared ? sum / out.compared : 0;
  out.status = out.compared > 0 && !out.missing && !out.extra && inPlace(out.worst!.error) ? "pass" : "miss";
  if (out.status === "miss" && out.compared && frameMs > 0) {
    for (let k = 1; k <= 12 && out.lateMs === null; k++) for (const s of [k, -k]) {
      if (out.lateMs !== null) break; let n = 0, fits = true;
      for (const r of ref) { const g = boxAt(b, r.t + s * frameMs); if (!g) continue; n++; if (!inPlace(gap(r, g))) { fits = false; break; } }
      if (fits && n >= ref.length * 0.8) out.lateMs = Math.round(s * frameMs);
    }
  }
  return out;
}

/** Edge travel per frame in percent of the frame, so a box move is timed by the same start and settle rule as pixels. Slow travel is counted once it adds up, on the frames that made it, so a sharp start after a rest stays where it is. */
export function travel(s: readonly BoxSample[]) {
  const change = new Float64Array(s.length); let from = 0;
  for (let i = 1; i < s.length; i++) { const d = gap(s[from]!, s[i]!) * 100; if (d <= 0.2) { if (i - from > 12) from = i - 12; continue; } let was = 0; for (let k = from + 1; k <= i; k++) { const so = Math.max(was, gap(s[from]!, s[k]!) * 100); change[k] = so - was; was = so; } from = i; }
  return { times: s.map((b) => b.t), change };
}
/** Boxes as far as both sides can be held to them: inside the window, and not where the reference could not be read. */
export function withinLimits(s: readonly BoxSample[], { window, unread }: BoxLimits = {}): BoxSample[] {
  return s.flatMap((b) => {
    if (unread?.some((u) => b.t >= u.startMs && b.t <= u.endMs)) return []; if (!window) return [b];
    const x = Math.max(window[0], b.x), y = Math.max(window[1], b.y), w = Math.min(window[2], b.x + b.w) - x, h = Math.min(window[3], b.y + b.h) - y; return w > 0 && h > 0 ? [{ ...b, x, y, w, h }] : [];
  });
}
/**
 * True when a move that is off in time agrees well as soon as a little more, or less, of the slow drift around it is counted.
 * Where that drift lies right at the limit of what counts as rest, a rounding step decides the start, and it proves nothing.
 * A move that is really late is late whatever is counted.
 */
export function inDoubt(ref: readonly BoxSample[], got: readonly BoxSample[], moves: readonly ScoreMove[], i: number, shot?: Bounds, gotShot = shot): boolean {
  if (moves[i]!.by) return false; const near = (n: number) => Math.abs(n) <= TOLERANCE_MS / 2;
  return [0.01, 0.04].some((rest) => { const r = edgesOf(ref, moves, i, shot, undefined, TOLERANCE_MS, rest), g = edgesOf(got, moves, i, gotShot, undefined, undefined, rest); return !!r && !!g && near(g.start - r.start) && near(g.end - r.end); });
}
/** What one move is timed by: how the box travels, or how strongly the part shows. */
const traced = (s: readonly BoxSample[], m: ScoreMove, times: readonly number[]) => (m.by ? fades(s, pathOf(s, times.length > 1 ? times[1]! - times[0]! : 0), times) : travel(s));
/** Start and settle of one listed move in one side's boxes. A fade and a move of one part may run together, so each keeps clear only of its own kind. */
export function edgesOf(b: readonly BoxSample[], moves: readonly ScoreMove[], i: number, shot?: Bounds, times: readonly number[] = b.map((x) => x.t), within?: number, rest?: number): Edges | null {
  const m = moves[i]!, like = moves.filter((x) => x.by === m.by), [lo, hi] = windowOf(like, like.indexOf(m), shot); return b.length > 1 ? edges(traced(b, m, times), lo, hi, m, within, rest) : null;
}
export type BoxMove = { status: "unmeasured" } | { status: "miss"; ref: Edges } | { status: "pass" | "miss"; ref: Edges; startOffMs: number; endOffMs: number };
export function scoreBoxMove(ref: readonly BoxSample[], got: readonly BoxSample[], moves: readonly ScoreMove[], i: number, shot?: Bounds, gotShot = shot, times: { ref: readonly number[]; got: readonly number[] } = { ref: ref.map((b) => b.t), got: got.map((b) => b.t) }): BoxMove {
  const r = edgesOf(ref, moves, i, shot, times.ref, TOLERANCE_MS);
  if (!r) return { status: "unmeasured" };
  const g = edgesOf(got, moves, i, gotShot, times.got);
  if (!g) return { status: "miss", ref: r };
  const startOffMs = g.start - r.start, endOffMs = g.end - r.end;
  return { status: inTime(startOffMs) && inTime(endOffMs) ? "pass" : "miss", ref: r, startOffMs, endOffMs };
}
