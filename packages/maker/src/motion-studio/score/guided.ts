import { together } from "../together";
import { sizeFor, streamFrames, type DecodeOptions, type VideoSource } from "../measure/decode";
import { TOLERANCE_MS, TOLERANCE_POSITION } from "./energy";
import { readInk, type Axis, type Ink } from "./ink";
import type { Roi } from "./manifest";

/**
 * Reads the render at the place and time where the reference has a part, with the reference's own picture of it as the guide.
 * Two encodes of one video are not always cut into the same pieces, so boxes that disagree may only mean that. This tells
 * which it is: the same picture at the same time, the same picture at another time, or not to be told.
 */
export interface Question { /** Where the part is in that time, as shares of the frame. */ roi: Roi; startMs: number; endMs: number; /** The shot. Frames outside it are another picture. */ inside?: { startMs: number; endMs: number }; /** Also ask whether it would show if the part were somewhere else: by its own edges, or for writing by the writing itself. */ place?: "edges" | "ink"; /** For lettering: also ask where the ink is, along these axes, whatever the letters look like. */ ink?: readonly Axis[] }
export interface Answer {
  /** right: the same picture within the time tolerance, where a later or earlier one would differ. wrong: it fits clearly better at another time. off: no time and place within the tolerance gives the same picture. */
  time: "right" | "wrong" | "off" | "unknown" | "still"; /** How late the best fit is, ms. */ lateMs: number;
  /** The part stands out from what is around it, so that the whole-frame check would have shown it in another place. */ stands: boolean;
  /** A good deal of the picture is tinted or softened, but it changes as the reference does, by as much, and at this time only. */ same?: boolean;
  /** The same with less said about how well it goes along: enough where its moves were read one by one. */ about?: boolean;
  /** Why it is unknown. */ why?: string;
  /** What the place of the ink says, where that was asked. */ ink?: Ink;
}
/** Frames are read at this width: enough to time a move by, and little to keep. */
const WIDTH = 160, REACH = 500, ACTIVE = 14, LEAST = 12, MOST_BYTES = 600_000_000, MOST_FRAMES = 48;
/** Gray levels a pixel is off by on average, and for how many frames in a row, before no allowed time and place explains it. A copy that is a few pixels and one frame off stays under 11. */
const OFF = 14, OFF_FRAMES = 3, MOST_PIXELS = 2000;
/** How well the change of each pixel over time goes along with the reference's (1 is exactly), by how much more or less it may change, and how much worse it must go along outside the tolerance. */
const ALONG = 0.9, WORSE = 0.1;
/** How much of the change has to be there, or how much more there may be. */
export const AMOUNT = 0.75;
const SHORT = "it is too short to be read from the picture", FAINT = "too little changes in the picture there to tell when it is", UNLIKE = "the two pictures differ too much there to tell", FLAT = "the picture fits almost as well a little earlier or later", OTHERWISE = "the picture does not change there quite as the reference does";

/** Frames that are held of the video that has more of them in this time. Counted, as their times need not be even. */
const heldFor = (from: number, to: number, ...all: readonly Pick<VideoSource, "times">[]) => Math.max(...all.map(({ times }) => times.reduce((n, t) => n + (t >= from - REACH && t <= to + REACH ? 1 : 0), 0)));
/** The width frames are read at. A long move in a tall video is read smaller, so that both videos fit in memory while it is compared. */
export function widthFor(questions: readonly Question[], ref: Pick<VideoSource, "width" | "height" | "times">, got: Pick<VideoSource, "times">): number {
  const { w, h } = sizeFor(ref, WIDTH), frames = Math.max(1, ...questions.map((q) => heldFor(q.startMs, q.endMs, ref, got))); return Math.floor(WIDTH * Math.min(1, Math.sqrt(MOST_BYTES / 2 / (w * h * frames))));
}
export async function readGuided(questions: readonly Question[], ref: VideoSource, got: VideoSource, opts: DecodeOptions): Promise<Answer[]> {
  if (!questions.length) return []; const { w, h } = sizeFor(ref, widthFor(questions, ref, got)), fmt = { width: w, height: h, pix: "gray" as const }, none: Answer = { time: "unknown", lateMs: 0, stands: false, why: SHORT }, out: Answer[] = questions.map(() => none);
  // Asked in the order of time and in groups, so that a long video is not held in memory as a whole.
  const order = questions.map((q, i) => ({ q, i })).sort((a, b) => a.q.startMs - b.q.startMs), most = Math.max(60, Math.floor(MOST_BYTES / 2 / (w * h)));
  for (let k = 0; k < order.length;) {
    const group = [order[k]!]; let end = order[k]!.q.endMs; const from = order[k]!.q.startMs; k++;
    while (k < order.length && heldFor(from, Math.max(end, order[k]!.q.endMs), ref, got) < most) { end = Math.max(end, order[k]!.q.endMs); group.push(order[k]!); k++; }
    const [a, b] = await together(opts.signal, (signal) => ([[ref, 0], [got, REACH]] as const).map(async ([v, more]) => { const kept: { t: number; px: Uint8Array }[] = []; for await (const f of streamFrames(v, fmt, { ...opts, signal })) { if (f.timeMs > end + more) break; if (f.timeMs >= from - more) kept.push({ t: f.timeMs, px: f.data }); } return kept; }) as [Promise<Frame[]>, Promise<Frame[]>]);
    for (const { q, i } of group) { const { startMs, endMs } = q.inside ?? { startMs: -Infinity, endMs: Infinity }, own = (f: Frame) => f.t >= startMs && f.t <= endMs; out[i] = { ...answer(q, a, b, w, h, got.frameMs), ...(q.ink ? { ink: readInk(q.roi, q.ink, a.filter((f) => own(f) && f.t >= q.startMs && f.t <= q.endMs), b.filter(own), w, h) } : {}) }; }
  }
  return out;
}
interface Frame { t: number; px: Uint8Array }
function answer(q: Question, ref: readonly Frame[], got: readonly Frame[], w: number, h: number, frameMs: number): Answer {
  const x0 = Math.max(0, Math.floor((q.roi[0] - 0.02) * w)), y0 = Math.max(0, Math.floor((q.roi[1] - 0.02) * h)), x1 = Math.min(w, Math.ceil((q.roi[2] + 0.02) * w)), y1 = Math.min(h, Math.ceil((q.roi[3] + 0.02) * h)), { startMs, endMs } = q.inside ?? { startMs: -Infinity, endMs: Infinity };
  const all = ref.filter((f) => f.t >= q.startMs && f.t <= q.endMs && f.t >= startMs && f.t <= endMs), every = Math.max(1, Math.ceil(all.length / MOST_FRAMES)), on = all.filter((_, i) => i % every === 0), other = got.filter((f) => f.t >= startMs && f.t <= endMs);
  if (on.length < 2 || other.length < 2 || x1 <= x0 || y1 <= y0) return { time: "unknown", lateMs: 0, stands: false, why: SHORT };
  const stands = !!q.place && standsOut(on, w, h, q.roi, q.place);
  // Only pixels that change in this time can tell when it is.
  const active: number[] = []; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const p = y * w + x; let lo = 255, hi = 0; for (const f of on) { const v = f.px[p]!; if (v < lo) lo = v; if (v > hi) hi = v; } if (hi - lo >= ACTIVE) active.push(p); }
  if (active.length < LEAST) return { time: "still", lateMs: 0, stands, why: FAINT };
  const near = (t: number) => { let k = 0; for (let i = 1; i < other.length; i++) if (Math.abs(other[i]!.t - t) < Math.abs(other[k]!.t - t)) k = i; return other[k]!; };
  const cost = (dt: number) => { let s = 0, n = 0; for (const f of on) { const g = near(f.t + dt); if (Math.abs(g.t - f.t - dt) > frameMs * 0.75) continue; for (const p of active) s += Math.abs(f.px[p]! - g.px[p]!); n++; } return n < Math.max(2, on.length * 0.5) ? null : s / (n * active.length); };
  const costs: { dt: number; c: number }[] = []; for (let k = -Math.floor(REACH / frameMs); k * frameMs <= REACH; k++) { const c = cost(k * frameMs); if (c !== null) costs.push({ dt: k * frameMs, c }); }
  const inside = costs.filter((x) => Math.abs(x.dt) <= TOLERANCE_MS + 1), outside = costs.filter((x) => Math.abs(x.dt) > TOLERANCE_MS + 1 && Math.abs(x.dt) <= TOLERANCE_MS + 110), least = (v: typeof costs) => v.reduce((a, b) => (b.c < a.c ? b : a));
  if (!inside.length || !outside.length) return { time: "unknown", lateMs: 0, stands, why: SHORT };
  const best = least(costs), here = least(inside), away = least(outside);
  if (Math.abs(best.dt) > TOLERANCE_MS + 1 && here.c > 3 && best.c < 0.6 * here.c) return { time: "wrong", lateMs: best.dt, stands };
  if (q.place && offAnyway(on, other, active, w, h)) return { time: "off", lateMs: here.dt, stands };
  if (here.c <= 6 && away.c > 1.6 * here.c + 0.8) return { time: "right", lateMs: here.dt, stands };
  if (!q.place && here.c > 3 && offAnyway(on, other, active, w, h)) return { time: "off", lateMs: here.dt, stands };
  // The mean difference cannot tell another tint from another time. What each pixel does over time can, whatever its level.
  const along = (dt: number) => { const pairs = on.map((f) => [f, near(f.t + dt)] as const).filter(([f, g]) => Math.abs(g.t - f.t - dt) <= frameMs * 0.75); let ab = 0, aa = 0, bb = 0; for (const p of active) { let ma = 0, mb = 0; for (const [f, g] of pairs) { ma += f.px[p]!; mb += g.px[p]!; } ma /= pairs.length; mb /= pairs.length; for (const [f, g] of pairs) { const a = f.px[p]! - ma, b = g.px[p]! - mb; ab += a * b; aa += a * a; bb += b * b; } } return { how: aa && bb ? ab / Math.sqrt(aa * bb) : 0, much: aa ? ab / aa : 0 }; };
  const now = along(here.dt), then = Math.max(...outside.map((x) => along(x.dt).how)), timed = Math.abs(best.dt) <= TOLERANCE_MS + 1 && now.how - then >= WORSE, about = here.c <= OFF && timed && now.much >= AMOUNT && now.much <= 1 / AMOUNT, same = about && now.how >= ALONG;
  return { time: "unknown", lateMs: here.dt, stands, same, about, why: here.c > OFF ? UNLIKE : !timed ? FLAT : OTHERWISE };
}
/** Held against every time and place within the tolerance, frame by frame: a move at half speed fits no single time, and still differs. */
function offAnyway(on: readonly Frame[], other: readonly Frame[], active: readonly number[], w: number, h: number): boolean {
  const px = active.filter((_, i) => i % Math.ceil(active.length / MOST_PIXELS) === 0), X = Math.floor(w * TOLERANCE_POSITION), Y = Math.floor(h * TOLERANCE_POSITION), every = on.length > 1 ? (on.at(-1)!.t - on[0]!.t) / (on.length - 1) : 0, inRow = every > 0 ? Math.max(2, Math.min(OFF_FRAMES, Math.ceil(100 / every))) : OFF_FRAMES, shifts = Array.from({ length: (2 * X + 1) * (2 * Y + 1) }, (_, i) => [(i % (2 * X + 1)) - X, Math.floor(i / (2 * X + 1)) - Y] as const).sort((a, b) => Math.hypot(...a) - Math.hypot(...b)), soft = new Map<Frame, Float32Array>(), blurred = (f: Frame) => { let s = soft.get(f); if (!s) soft.set(f, (s = soften(f.px, w, h))); return s; }; let run = 0;
  for (const f of on) {
    const a = blurred(f), most = OFF * px.length; let fits = false; for (const g of other.filter((g) => Math.abs(g.t - f.t) <= TOLERANCE_MS + 1).sort((p, q) => Math.abs(p.t - f.t) - Math.abs(q.t - f.t))) {
      if (fits) break; const b = blurred(g);
      for (const [dx, dy] of shifts) { if (fits) break; let s = 0; for (const p of px) { const x = (p % w) + dx, y = Math.floor(p / w) + dy; if (x >= 0 && x < w && y >= 0 && y < h) s += Math.abs(a[p]! - b[y * w + x]!); if (s > most) break; } fits = s <= most; }
    }
    run = fits ? 0 : run + 1; if (run >= inRow) return true;
  }
  return false;
}
/** Without this, small writing that lies a part of a pixel off counts as another picture. */
function soften(px: Uint8Array, w: number, h: number): Float32Array {
  const out = new Float32Array(px.length); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0, n = 0; for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 1); v++) for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) { s += px[v * w + u]!; n++; } out[y * w + x] = s / n; } return out;
}
/** Its own edges can be seen all round, so moved a little further than the tolerance it would not look the same. What is written on a surface does not count for the surface. */
function standsOut(on: readonly Frame[], w: number, h: number, roi: Roi, by: "edges" | "ink"): boolean {
  const f = on[on.length >> 1]!, dx = Math.ceil(w * (TOLERANCE_POSITION + 0.015)), dy = Math.ceil(h * (TOLERANCE_POSITION + 0.015)), l = Math.round(roi[0] * w), u = Math.round(roi[1] * h), r = Math.round(roi[2] * w), d = Math.round(roi[3] * h);
  const differs = (x0: number, y0: number, x1: number, y1: number, sx: number, sy: number) => { let n = 0; for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) { const u = x + sx, v = y + sy; if (u >= 0 && u < w && v >= 0 && v < h && Math.abs(f.px[y * w + x]! - f.px[v * w + u]!) > ACTIVE) n++; } return n >= LEAST / 2; };
  if (by === "ink") return (roi[2] - roi[0] > 0.95 || differs(l, u, r, d, dx, 0) || differs(l, u, r, d, -dx, 0)) && (roi[3] - roi[1] > 0.95 || differs(l, u, r, d, 0, dy) || differs(l, u, r, d, 0, -dy));
  // At the frame's own edge there is nothing outside to compare with.
  return (l < 2 || differs(l, u, Math.min(r, l + dx), d, -dx, 0)) && (r > w - 2 || differs(Math.max(l, r - dx), u, r, d, dx, 0)) && (u < 2 || differs(l, u, r, Math.min(d, u + dy), 0, -dy)) && (d > h - 2 || differs(l, Math.max(u, d - dy), r, d, 0, dy));
}
