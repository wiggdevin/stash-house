import { TOLERANCE_MS, TOLERANCE_POSITION } from "./energy";
import type { Roi } from "./manifest";

/**
 * Where the writing is, whatever its letters look like. Pixels of another typeface never agree, but a line of lettering still
 * starts and ends in the same rows and columns. So each row and each column of the picture is taken as one number, how uneven
 * it is, and those are compared over time. The yardstick is the reference itself, moved a little further than is allowed: so it
 * needs no level for what counts as ink, and reads dark letters on a dark ground as well.
 */
export type Axis = "x" | "y";
/** right: one time and one place within the tolerance fit all of it, and fit clearly better than any outside. off: for some frames in a row it fits clearly better outside, or is not there. unknown: neither. */
export type Ink = "right" | "off" | "unknown";
interface Frame { t: number; px: Uint8Array }

const steps = (from: number, to: number, by: number) => Array.from({ length: Math.round((to - from) / by) + 1 }, (_, i) => from + i * by);
/** Places that are allowed, and those just past them on both sides, as shares of the frame. Times are tried up to LATER ms past the tolerance. */
const NEAR = steps(-TOLERANCE_POSITION, TOLERANCE_POSITION, 0.005), FAR = steps(TOLERANCE_POSITION + 0.0075, 0.09, 0.0075).flatMap((s) => [-s, s]), LATER = 110, LIMIT = TOLERANCE_MS + 1;
/** What is allowed has to fit twice as well as what is not. It is off where the misfit is more than TELLS of the yardstick and falls below ELSE of itself outside, or where less than GONE of the ink is there. */
const CLEAR = 0.5, ELSE = 0.7, TELLS = 0.25, GONE = 0.3, MOVES = 0.5, MOST_FRAMES = 600;
const least = (v: readonly number[]) => v.reduce((a, b) => Math.min(a, b), Infinity), sum = (v: readonly number[]) => v.reduce((a, b) => a + b, 0);

/** `on` is the reference while the part is there, `other` the render in the same shot. */
export function readInk(roi: Roi, axes: readonly Axis[], on: readonly Frame[], other: readonly Frame[], w: number, h: number): Ink {
  if (!axes.length || on.length < 2 || on.length > MOST_FRAMES || other.length < 2) return "unknown";
  const x0 = Math.max(0, Math.floor((roi[0] - 0.02) * w)), y0 = Math.max(0, Math.floor((roi[1] - 0.02) * h)), x1 = Math.min(w, Math.ceil((roi[2] + 0.02) * w)), y1 = Math.min(h, Math.ceil((roi[3] + 0.02) * h)), every = (on.at(-1)!.t - on[0]!.t) / (on.length - 1), inRow = Math.min(on.length, Math.max(2, Math.min(3, Math.ceil(100 / every))));
  const closest = (v: readonly Frame[], t: number) => v.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
  const per = axes.map((axis) => {
    const [size, lo, hi, from, to] = axis === "x" ? [w, x0, x1, y0, y1] : [h, y0, y1, x0, x1], memo = new Map<Frame, Float64Array>();
    const of = (f: Frame) => {
      const known = memo.get(f); if (known) return known; const raw = new Float64Array(size), out = new Float64Array(size), n = to - from;
      for (let k = 0; k < size; k++) { let s = 0, ss = 0; for (let j = from; j < to; j++) { const v = f.px[axis === "x" ? j * w + k : k * w + j]!; s += v; ss += v * v; } raw[k] = Math.sqrt(Math.max(0, ss / n - (s / n) ** 2)); }
      for (let k = 0; k < size; k++) out[k] = (raw[Math.max(0, k - 1)]! + 2 * raw[k]! + raw[Math.min(size - 1, k + 1)]!) / 4;
      memo.set(f, out); return out;
    };
    const apart = (a: Float64Array, b: Float64Array, share: number) => { const by = share * size, whole = Math.floor(by), part = by - whole; let d = 0, n = 0; for (let k = lo; k < hi; k++) { const j = k + whole; if (j < 0 || j + 1 >= size) continue; d += Math.abs(a[k]! - (b[j]! * (1 - part) + b[j + 1]! * part)); n++; } return n ? d / n : Infinity; };
    const self = on.map((f) => Math.min(apart(of(f), of(f), FAR[0]!), apart(of(f), of(f), FAR[1]!))), mean = sum(self) / self.length;
    return { of, apart, mean, yard: self.map((v) => Math.max(v, 0.5 * mean)), ink: (f: Frame) => sum([...of(f).subarray(lo, hi)]) };
  });
  if (per.some((p) => !(p.mean > 0))) return "unknown";

  // Frame by frame: a move at half speed fits no single time or place, and is still off.
  for (const { of, apart, yard, ink } of per) {
    let run = 0;
    for (const [i, f] of on.entries()) {
      const a = of(f); let inn = Infinity, out = Infinity, much = 0;
      for (const g of other) { const dt = Math.abs(g.t - f.t); if (dt > LIMIT + LATER) continue; const b = of(g), near = least(NEAR.map((s) => apart(a, b, s))); if (dt > LIMIT) { out = Math.min(out, near); continue; } much = Math.max(much, ink(g)); inn = Math.min(inn, near); out = Math.min(out, least(FAR.map((s) => apart(a, b, s)))); }
      run = much < GONE * ink(f) || (inn > TELLS * yard[i]! && out < ELSE * inn) ? run + 1 : 0; if (run >= inRow) return "off";
    }
  }

  // As a whole: one time and one place for all of it.
  const step = (other.at(-1)!.t - other[0]!.t) / (other.length - 1), reach = Math.floor((LIMIT + LATER) / step), times = Array.from({ length: 2 * reach + 1 }, (_, i) => (i - reach) * step), inTimes = times.filter((t) => Math.abs(t) <= LIMIT), outTimes = times.filter((t) => Math.abs(t) > LIMIT), all = on.map((_, i) => i);
  const pair = new Map(times.map((dt) => [dt, on.map((f) => { const g = closest(other, f.t + dt); return Math.abs(g.t - f.t - dt) <= 0.6 * step ? g : null; })]));
  const cost = (p: (typeof per)[number], frames: readonly number[], dt: number, share: number) => { let d = 0, n = 0; for (const i of frames) { const g = pair.get(dt)![i]; if (!g) continue; d += p.apart(p.of(on[i]!), p.of(g), share) / p.yard[i]!; n++; } return n >= Math.max(1, frames.length / 2) ? d / n : Infinity; };
  const best = (p: (typeof per)[number], shares: readonly number[]) => least(inTimes.flatMap((t) => shares.map((s) => cost(p, all, t, s))));
  if (!per.every((p) => best(p, NEAR) <= CLEAR * best(p, FAR))) return "unknown";
  // Only frames in which the reference itself changes can tell the time.
  const moving = all.filter((i) => per.some((p) => [-LIMIT - step, LIMIT + step].some((d) => p.apart(p.of(on[i]!), p.of(closest(on, on[i]!.t + d)), 0) > MOVES * p.yard[i]!))); if (moving.length < 2) return "unknown";
  const timed = (v: readonly number[]) => least(v.map((t) => sum(per.map((p) => least(NEAR.map((s) => cost(p, moving, t, s))))))), away = timed(outTimes);
  return Number.isFinite(away) && timed(inTimes) <= CLEAR * away ? "right" : "unknown";
}
