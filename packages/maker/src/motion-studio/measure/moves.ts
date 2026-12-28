import { changeIn, type Survey } from "./survey";
import type { MeasuredMove, MeasuredSample } from "./types";

type Channel = "x0" | "x1" | "y0" | "y1" | "opacity";
/** One part over consecutive samples. Boxes in working pixels, opacity 0 to 1. */
export interface Series { frames: number[]; x0: number[]; x1: number[]; y0: number[]; y1: number[]; opacity: number[]; how?: (MeasuredSample["how"])[] }
export interface MoveContext {
  times: readonly number[]; w: number; h: number; survey: Survey; first: number; last: number;
  /** True when another part also moved in this area and time. */
  shared: (box: readonly [number, number, number, number], a: number, b: number) => boolean;
  /** What starts and ends the part, where that is not the shot itself. */
  appears: boolean; disappears: boolean;
  /** Rests known from elsewhere, as first and last frame, instead of read from the box. */
  rests?: readonly (readonly [number, number])[];
}
const CH: readonly Channel[] = ["x0", "x1", "y0", "y1", "opacity"], r4 = (n: number) => Math.round(n * 1e4) / 1e4, r1 = (n: number) => Math.round(n * 10) / 10;
/** A box may wobble this much, in working pixels, and still be at rest. */
const REST_PX = 1.5, REST_OPACITY = 0.07;

export const sampleOf = (s: Series, i: number, c: Pick<MoveContext, "times" | "w" | "h">): MeasuredSample => ({ t: r1(c.times[s.frames[i]!]!), x: r4(s.x0[i]! / c.w), y: r4(s.y0[i]! / c.h), w: r4((s.x1[i]! - s.x0[i]!) / c.w), h: r4((s.y1[i]! - s.y0[i]!) / c.h), opacity: Math.round(s.opacity[i]! * 100) / 100, ...(s.how?.[i] ? { how: s.how[i] } : {}) });

function restRuns(s: Series, frameMs: number): [number, number][] {
  const n = s.frames.length, least = Math.max(3, Math.round(120 / Math.max(1, frameMs))), runs: [number, number][] = [];
  for (let a = 0; a < n;) {
    const lo = CH.map((c) => s[c][a]!), hi = [...lo]; let b = a;
    while (b + 1 < n && CH.every((c, k) => Math.max(hi[k]!, s[c][b + 1]!) - Math.min(lo[k]!, s[c][b + 1]!) <= (c === "opacity" ? REST_OPACITY : REST_PX))) { b++; CH.forEach((c, k) => { lo[k] = Math.min(lo[k]!, s[c][b]!); hi[k] = Math.max(hi[k]!, s[c][b]!); }); }
    if (b - a + 1 >= least) { runs.push([a, b]); a = b + 1; } else a++;
  }
  // Slow drift reads as a row of short rests, each a little further on. Keep its first and last frame only.
  const out: [number, number][] = []; const at = (r: [number, number], c: Channel) => { const v = s[c].slice(r[0], r[1] + 1).sort((x, y) => x - y); return v[v.length >> 1]!; };
  for (let i = 0; i < runs.length;) {
    let j = i; while (j + 1 < runs.length && runs[j + 1]![0] - runs[j]![1] <= 2 && CH.some((c) => Math.abs(at(runs[j + 1]!, c) - at(runs[j]!, c)) >= (c === "opacity" ? 0.03 : 1)) && (runs[j]![1] - runs[j]![0]) * frameMs < 700) j++;
    const drift = j - i >= 2 && CH.some((c) => { const v = runs.slice(i, j + 1).map((r) => at(r, c)); return Math.abs(v.at(-1)! - v[0]!) >= (c === "opacity" ? 0.15 : 3) && v.every((x, k) => !k || Math.sign(x - v[k - 1]!) !== -Math.sign(v.at(-1)! - v[0]!)); });
    if (drift) out.push([runs[i]![0], runs[i]![0]], [runs[j]![1], runs[j]![1]]); else out.push(...runs.slice(i, j + 1));
    i = j + 1;
  }
  return out;
}

const TABLE = 48;
function curveAt(c: readonly number[], p: readonly number[]): number[] {
  const xs = new Float64Array(TABLE + 1), ys = new Float64Array(TABLE + 1); for (let i = 0; i <= TABLE; i++) { const u = i / TABLE, v = 1 - u; xs[i] = 3 * v * v * u * c[0]! + 3 * v * u * u * c[2]! + u ** 3; ys[i] = 3 * v * v * u * c[1]! + 3 * v * u * u * c[3]! + u ** 3; }
  return p.map((q) => { if (q <= 0) return 0; if (q >= 1) return 1; let lo = 0, hi = TABLE; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xs[m]! <= q) lo = m; else hi = m; } return ys[lo]! + ((ys[hi]! - ys[lo]!) * (q - xs[lo]!)) / Math.max(1e-9, xs[hi]! - xs[lo]!); });
}
/** Best cubic-bezier for a progress series, and its root mean square miss. */
export function fitCurve(times: readonly number[], progress: readonly number[], t0: number, t1: number): { bezier: [number, number, number, number]; error: number } {
  const p = times.map((t) => (t - t0) / Math.max(1, t1 - t0)), miss = (c: readonly number[]) => { const q = curveAt(c, p); let s = 0; for (let i = 0; i < q.length; i++) s += (q[i]! - progress[i]!) ** 2; return Math.sqrt(s / q.length); };
  let best: number[] = [0, 0, 1, 1], err = miss(best); const top: { c: number[]; e: number }[] = [];
  for (const x1 of [0, 0.3, 0.6, 0.9]) for (const x2 of [0.1, 0.4, 0.7, 1]) for (const y1 of [0, 0.5, 1, 1.5]) for (const y2 of [0, 0.5, 1]) { const c = [x1, y1, x2, y2]; top.push({ c, e: miss(c) }); }
  top.sort((a, b) => a.e - b.e);
  for (const seed of [{ c: best, e: err }, ...top.slice(0, 3)]) {
    let c = seed.c, e = seed.e;
    for (const step of [0.15, 0.05, 0.02, 0.01]) for (let go = true, n = 0; go && n < 40; n++) { go = false; for (let k = 0; k < 4; k++) for (const d of [step, -step]) { const next = [...c]; next[k] = k % 2 ? Math.max(-1, Math.min(2, next[k]! + d)) : Math.max(0, Math.min(1, next[k]! + d)); const m = miss(next); if (m < e - 1e-6) { c = next; e = m; go = true; } } }
    if (e < err) { best = c; err = e; }
  }
  return { bezier: best.map((n) => Math.round(n * 100) / 100) as [number, number, number, number], error: err };
}

/**
 * Moves of a single number over consecutive frames, such as the offset of a card row. A rest is three frames or more that stay
 * within `still`; one repeated frame is not a rest. Steps that run into each other are cut where the speed dips.
 */
export function movesOfNumber(v: readonly number[], times: readonly number[], first: number, still: number) {
  const rests: [number, number][] = [], N = v.length; for (let a = 0; a < N;) { let b = a; while (b + 1 < N && Math.abs(v[b + 1]! - v[a]!) <= still) b++; if (b - a >= 2) rests.push([a, b]); a = b > a ? b : a + 1; }
  if (!rests.length || rests[0]![0] > 0) rests.unshift([0, 0]); if (rests.at(-1)![1] < N - 1) rests.push([N - 1, N - 1]);
  const speed = v.map((_, i) => Math.abs(v[Math.min(N - 1, i + 1)]! - v[Math.max(0, i - 1)]!)), dips = (a: number, b: number): number[] => { let at = -1, low = Infinity; for (let i = a + 2; i <= b - 2; i++) { const top = Math.min(Math.max(...speed.slice(a, i)), Math.max(...speed.slice(i + 1, b + 1))), q = speed[i]! / (top || 1); if (top > still * 2 && q < 0.35 && q < low) { low = q; at = i; } } return at < 0 ? [] : [...dips(a, at), at, ...dips(at, b)]; };
  for (let i = rests.length - 1; i > 0; i--) rests.splice(i, 0, ...dips(rests[i - 1]![1], rests[i]![0]).map((k): [number, number] => [k, k]));
  const moves = rests.slice(1).map((next, i) => { const a = rests[i]![1], b = next[0], d = v[b]! - v[a]!, T = Array.from({ length: b - a + 1 }, (_, k) => times[first + a + k]!), P = T.map((_, k) => (v[a + k]! - v[a]!) / (d || 1)), cross = (q: number) => { const k = P.findIndex((p, i) => i > 0 && p >= q); return k < 1 ? null : r1(T[k - 1]! + ((q - P[k - 1]!) / (P[k]! - P[k - 1]! || 1)) * (T[k]! - T[k - 1]!)); }, fit = b - a >= 4 && d ? fitCurve(T, P, T[0]!, T.at(-1)!) : null; return { startMs: r1(T[0]!), settleMs: r1(T.at(-1)!), from: r4(v[a]!), to: r4(v[b]!), p10Ms: cross(0.1), p50Ms: cross(0.5), p90Ms: cross(0.9), curve: fit && fit.error <= 0.03 ? { bezier: fit.bezier, startMs: r1(T[0]!), endMs: r1(T.at(-1)!), error: r4(fit.error) } : null, ...(fit && fit.error <= 0.03 ? {} : { progress: P.map((p, k): [number, number] => [r1(T[k]!), r4(p)]) }) }; }).filter((m) => Math.abs(m.to - m.from) > still);
  return { rests: rests.map(([a, b]): [number, number] => [first + a, first + b]), moves };
}

/** The fewest samples that keep every channel within a pixel when joined by straight lines. */
function keysOf(s: Series, a: number, b: number, c: MoveContext): MeasuredSample[] {
  const keep = new Set([a, b]), walk = (i: number, j: number) => { let worst = 0, cut = -1; for (let k = i + 1; k < j; k++) { const at = (n: number) => c.times[s.frames[n]!]!, q = (at(k) - at(i)) / Math.max(1e-9, at(j) - at(i)); for (const ch of CH) { const d = Math.abs(s[ch][k]! - s[ch][i]! - q * (s[ch][j]! - s[ch][i]!)) / (ch === "opacity" ? 0.05 : 1); if (d > worst) { worst = d; cut = k; } } } if (worst > 1 && cut > 0) { keep.add(cut); walk(i, cut); walk(cut, j); } };
  walk(a, b); return [...keep].sort((x, y) => x - y).map((i) => sampleOf(s, i, c));
}

/** Rests and moves of one part. */
export function movesOf(id: string, s: Series, c: MoveContext): MeasuredMove[] {
  const n = s.frames.length; if (n < 1) return [];
  const frameMs = c.times.length > 1 ? (c.times.at(-1)! - c.times[0]!) / (c.times.length - 1) : 40, rests = c.rests ? c.rests.flatMap(([a, b]): [number, number][] => { const i = s.frames.findIndex((f) => f >= a), j = s.frames.findLastIndex((f) => f <= b); return i >= 0 && j >= i ? [[i, j]] : []; }) : restRuns(s, frameMs), spans: { a: number; b: number; open: boolean; close: boolean }[] = [];
  const first = rests[0], last = rests.at(-1); if (!first || !last) { if (n > 1) spans.push({ a: 0, b: n - 1, open: true, close: true }); } else {
    if (first[0] > 0) spans.push({ a: 0, b: first[0], open: true, close: false });
    for (let i = 0; i + 1 < rests.length; i++) spans.push({ a: rests[i]![1], b: rests[i + 1]![0], open: false, close: false });
    if (last[1] < n - 1) spans.push({ a: last[1], b: n - 1, open: false, close: true });
  }
  // A clear turn back in the middle is two moves. A small overshoot stays inside one.
  const cut = (p: (typeof spans)[number]): typeof spans => {
    if (p.b - p.a < 4) return [p];
    let at = -1, most = 0;
    for (const ch of CH) { const v = s[ch], from = v[p.a]!, to = v[p.b]!, unit = ch === "opacity" ? 0.02 : 1; for (let k = p.a + 1; k < p.b; k++) { const x = v[k]!, back = Math.min((x - from) * Math.sign(x - to || 1), (x - to) * Math.sign(x - to || 1)); const amount = back / unit; if (amount > most && amount > 5 && back > 0.25 * Math.abs(to - from)) { most = amount; at = k; } } }
    if (at < 0 || at - p.a < 2 || p.b - at < 2) return [p];
    return [...cut({ ...p, b: at, close: false }), ...cut({ ...p, a: at, open: false })];
  };
  // Spans too small to count as moves are left out first, so the last pixels of a landing never pass for the next move.
  const least = Math.max(2, c.w * 0.004), widest = (p: (typeof spans)[number], of: readonly Channel[]) => Math.max(...of.map((ch) => { const v = s[ch].slice(p.a, p.b + 1); return Math.max(...v) - Math.min(...v); }));
  const parts = spans.flatMap(cut).filter((p) => widest(p, CH.slice(0, 4)) >= least || widest(p, ["opacity"]) >= 0.15);
  const moves: MeasuredMove[] = [];
  for (const p of parts) {
    const cx = (i: number) => (s.x0[i]! + s.x1[i]!) / 2, cy = (i: number) => (s.y0[i]! + s.y1[i]!) / 2, dw = s.x1[p.b]! - s.x0[p.b]! - s.x1[p.a]! + s.x0[p.a]!, dh = s.y1[p.b]! - s.y0[p.b]! - s.y1[p.a]! + s.y0[p.a]!;
    const changes = ([["x", cx(p.b) - cx(p.a), least], ["y", cy(p.b) - cy(p.a), least], ["w", dw, least], ["h", dh, least], ["opacity", s.opacity[p.b]! - s.opacity[p.a]!, 0.15]] as const).filter(([, d, l]) => Math.abs(d) >= l).map(([k]) => k);
    const box = [Math.min(...s.x0.slice(p.a, p.b + 1)) / c.w, Math.min(...s.y0.slice(p.a, p.b + 1)) / c.h, Math.max(...s.x1.slice(p.a, p.b + 1)) / c.w, Math.max(...s.y1.slice(p.a, p.b + 1)) / c.h] as const, fa = s.frames[p.a]!, fb = s.frames[p.b]!;
    // Box edges stop a pixel short of a soft landing. The pixels say when change really ends: follow them until they go quiet.
    const near = parts.indexOf(p), before = near ? s.frames[parts[near - 1]!.b]! : c.first, after = near + 1 < parts.length ? s.frames[parts[near + 1]!.a]! : p.close ? fb : c.last, reach = Math.round(600 / frameMs), lo = Math.max(before, fa - reach), hi = Math.min(after, fb + reach), ch = changeIn(c.survey, box, lo, hi); let peak = 0; for (let f = fa + 1; f <= fb; f++) peak = Math.max(peak, ch[f - lo]!);
    let start = fa, end = fb; if (peak > 0) {
      // A part cannot change along more than its own edge, so quiet is a small share of that edge.
      const rim = 2 * ((box[2] - box[0]) * 480 + (box[3] - box[1]) * 480 * c.h / c.w), still = Math.max(6, rim * 0.06), gap = Math.max(1, Math.round(60 / frameMs)), quiet = (f: number) => ch[f - lo]! <= still;
      // Outward until it stays quiet for over 60 ms, or until the change clearly climbs again: that is another move in the same place.
      // A slow landing drawn on whole pixels steps, rests a frame and steps again, so a step is compared with the last step, not with the rest.
      const edge = (from: number, step: 1 | -1, stop: number, mark: (f: number) => void) => { let low = Infinity; for (let f = from, q = 0; (stop - f) * step >= 0 && q <= gap; f += step) { const n = ch[f - lo]!; if (n > low * 3 + rim * 0.12) return; if (quiet(f)) { q++; if (low === Infinity) { let k = f - step; while (k > lo && k < hi && k >= fa && k <= fb && quiet(k)) k -= step; low = Math.max(still, ch[k - lo] ?? 0); } } else { q = 0; low = Math.min(low, n); mark(f); } } };
      edge(fb + 1, 1, hi, (f) => { end = f; }); edge(fa, -1, lo + 1, (f) => { start = f - 1; });
      while (end > start + 1 && end <= fb && quiet(end)) end--; }
    const settleFrom = !peak ? "boxes" : c.shared(box, start, end) ? "pixels_shared" : "pixels", t = (f: number) => c.times[f]!;
    const lead = CH.map((k) => ({ k, d: s[k][p.b]! - s[k][p.a]! })).sort((x, y) => Math.abs(y.d) / (y.k === "opacity" ? 0.01 : 1) - Math.abs(x.d) / (x.k === "opacity" ? 0.01 : 1))[0]!, along = (i: number) => (s[lead.k][i]! - s[lead.k][p.a]!) / lead.d;
    const cross = (q: number) => { if (!lead.d) return null; for (let i = p.a + 1; i <= p.b; i++) if (along(i) >= q) { const u = along(i - 1), v = along(i); return r1(t(s.frames[i - 1]!) + ((q - u) / (v - u || 1)) * (t(s.frames[i]!) - t(s.frames[i - 1]!))); } return null; };
    const settled = !p.close, kind = p.open && c.appears ? "enter" : p.close && c.disappears ? "exit" : "change", idx = Array.from({ length: p.b - p.a + 1 }, (_, i) => p.a + i), between = idx.slice(1, -1).filter((i) => { const q = along(i); return q > 0.01 && q < 0.99; });
    let curve: MeasuredMove["curve"] = null, reason = "";
    if (!changes.length) reason = "it comes back to where it began";
    else if (p.open && p.close) reason = "it never rests, so where it starts and ends is not known";
    else if (p.open || p.close) reason = p.open ? "it is already moving when first seen" : "it is still moving when last seen";
    else if (between.length < 3) reason = `only ${between.length} frames fall inside the move, too few for a curve`;
    // Where the travel is cut off by appearing or vanishing, the ends still count as seen when the part was at full strength there.
    if (reason.startsWith("it is") && between.length >= 3) reason = "";
    if (!reason) {
      const active = CH.map((k) => ({ k, d: s[k][p.b]! - s[k][p.a]! })).filter(({ k, d }) => Math.abs(d) >= (k === "opacity" ? 0.3 : 8));
      let best: { bezier: [number, number, number, number]; error: number; a: number; b: number } | null = null; const T = idx.map((i) => t(s.frames[i]!)), P = idx.map(along);
      for (const [a, b] of [[fa, fb], [fa, end], [start, end]] as const) { if (best && a === best.a && b === best.b) continue; const fit = fitCurve(T, P, t(a), t(b)); if (!best || fit.error < best.error - 0.002) best = { ...fit, a, b }; }
      const misses = active.map(({ k, d }) => { const q = curveAt(best!.bezier, T.map((x) => (x - t(best!.a)) / Math.max(1, t(best!.b) - t(best!.a)))); let e = 0; idx.forEach((i, j) => { e += (q[j]! - (s[k][i]! - s[k][p.a]!) / d) ** 2; }); return { e: Math.sqrt(e / idx.length), room: Math.max(0.03, k === "opacity" ? 0.05 : 0.8 / Math.abs(d)) }; }), worst = Math.max(best!.error, ...misses.map((m) => m.e)), room = Math.max(0.03, lead.k === "opacity" ? 0.05 : 0.8 / Math.abs(lead.d));
      if (best!.error <= room && misses.every((m) => m.e <= m.room)) curve = { bezier: best!.bezier, startMs: r1(t(best!.a)), endMs: r1(t(best!.b)), error: r4(worst) }; else reason = best!.error <= room ? "its edges do not move together, so one curve does not hold" : `the best curve misses by ${(best!.error * 100).toFixed(1)}% of the travel`;
    }
    moves.push({ id: `${id}.m${moves.length + 1}`, kind, startMs: r1(t(start)), settleMs: r1(t(end)), settleFrom, settled, from: sampleOf(s, p.a, c), to: sampleOf(s, p.b, c), changes, p10Ms: cross(0.1), p50Ms: cross(0.5), p90Ms: cross(0.9), curve, ...(curve ? {} : { keys: keysOf(s, p.a, p.b, c), keysReason: reason }) });
  }
  return moves;
}
