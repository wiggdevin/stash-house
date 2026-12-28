import { boxAt, type Path } from "./boxes";
import { edges, type Edges } from "./energy";
import type { BoxSample } from "./manifest";

const FRAME_JITTER = 0.02;
/** A sample without an opacity counts as fully shown. */
type Boxes = readonly BoxSample[];
export function opacityAt(b: Boxes, p: Path, t: number): number {
  if (!boxAt(p, t)) return 0;
  let i = b.findIndex((s) => s.t >= t); if (i < 0) i = b.length - 1;
  const n = b[i]!, l = b[i - 1]; return !l || n.t <= t || n.t - l.t > p.step * 1.6 ? shown(n) : shown(l) + ((t - l.t) / (n.t - l.t)) * (shown(n) - shown(l));
}

const shown = (b: BoxSample) => b.opacity ?? 1;

export interface Trace { times: number[]; change: Float64Array }
/** Spans of change split by more than two quiet frames, each with its start and settle. */
export function burstsOf(v: Trace): Edges[] {
  const out: Edges[] = []; let a = -1, b = -1;
  const close = () => { if (a > 0) { const startMs = v.times[a - 1]!, endMs = v.times[b]!, e = edges(v, startMs, endMs, { startMs, endMs }); if (e) out.push(e); } a = -1; };
  for (let f = 1; f < v.times.length; f++) { if (v.change[f]! > 0) { if (a < 0) a = f; b = f; } else if (a > 0 && f - b > 2) close(); }
  close(); return out;
}
/** Opacity change per frame. A slow fade is counted once it adds up, on the frames that made it. */
export function fades(b: Boxes, p: Path, times: readonly number[]): Trace {
  const o = times.map((t) => opacityAt(b, p, t)), change = new Float64Array(times.length); let from = 0;
  for (let i = 1; i < o.length; i++) { const d = Math.abs(o[i]! - o[from]!); if (d < FRAME_JITTER) { if (i - from > 12) from = i - 12; continue; } let was = 0; for (let k = from + 1; k <= i; k++) { const so = Math.max(was, Math.abs(o[k]! - o[from]!)); change[k] = (so - was) * 100; was = so; } from = i; }
  return { times: [...times], change };
}
