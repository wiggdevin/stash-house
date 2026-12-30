import { sizeFor, streamFrames, type DecodeOptions, type VideoSource } from "../measure/decode";
import { TOLERANCE_MS, TOLERANCE_POSITION, type Mask } from "./energy";

/**
 * The whole-frame check. Every pixel of one video must be found in the other within 67 ms and 3% of the frame, both
 * ways round, ground included. It compares where content is, not where it changes, so a part that stays too long, an
 * empty render or a wrong place shows up even in a still picture. It reads grey first, then colour, as two colours can be
 * the same grey.
 */
/** At this width 3% of the frame is 10 pixels, so a 5% shift leaves a strip 6 pixels wide. */
const WIDTH = 320, EPS = 1e-6;
/** Grey levels two encodes of one picture may differ by. Set from a render encoded again and scored against itself. */
const NEAR = 12;
/** Up to this range over 5x5 pixels a spot is flat, and its own level must be there. A sharper spot sits on an edge, where levels in between depend on the encoder, so it only has to lie between the darkest and lightest near it. */
const FLAT = 16, SOFT = 48, CELL = 8;
/** Smallest patch that counts, in pixels at the working width: this many in one frame and over all its frames. Half as many will do for one that stays, such as a small pointer: noise does not last. */
const LEAST = 6, LEAST_ALL = 12, LEAST_LASTING = 3, LASTING = 36, MOST_CELLS = 400_000, NAMED = 16, LINK_MS = 100;

export type AreaKind = "missing" | "extra" | "different";
export interface Area {
  /** missing: the reference shows it and the render does not. extra: the other way round. different: both show something there, not the same. */
  kind: AreaKind;
  fromMs: number; toMs: number;
  box: { x: number; y: number; w: number; h: number };
  /** Share of the frame at its largest. */
  size: number;
  /** Where or when the same content was found in the other video, if it was. Positive: the render is late, too far right, too low. */
  lateMs?: number; dx?: number; dy?: number;
  /** Set when only the colour differs: in grey the two are the same. */
  colour?: true;
}
/** Where the two videos differ in each frame, as pixels per cell: what the render lacks, and what it has too much. */
export interface Diff { cols: number; rows: number; /** Width and height of a cell, as a share of the frame. */ cw: number; ch: number; pixels: number; frameMs: number; at: ReadonlyMap<number, { lacks: Uint16Array; more: Uint16Array }> }
export interface FrameCheck {
  diff: Diff;
  areas: Area[];
  /** What differs on film or reused pixels. Other film may be right and a wrong title may not, and nothing here tells which, so it is no fault and no match either. */
  film: Area[];
  /** Share of all compared pixels and frames that lie on declared footage or reused pixels. */
  excluded: number;
  frames: number;
  /** True when so much differs that not every spot was kept. */
  cut: boolean;
}

type Op = 0 | 1 | 2;
const MIN: Op = 0, MAX: Op = 1, OR: Op = 2;
/** Running min, max or OR over 2r+1 values along rows, written turned by 90 degrees so a second call does the columns. */
function runTurned(src: Int32Array, w: number, h: number, r: number, op: Op, out: Int32Array) {
  const k = 2 * r + 1, n = w + 2 * r, none = op === MIN ? 0x7fffffff : op === MAX ? -0x80000000 : 0, line = new Int32Array(n).fill(none), a = new Int32Array(n), b = new Int32Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) line[x + r] = src[y * w + x]!;
    for (let i = 0; i < n; i++) { const v = line[i]!; if (i % k === 0) a[i] = v; else { const p = a[i - 1]!; a[i] = op === OR ? p | v : op === MIN ? (p < v ? p : v) : p > v ? p : v; } }
    for (let i = n - 1; i >= 0; i--) { const v = line[i]!; if (i === n - 1 || i % k === k - 1) b[i] = v; else { const p = b[i + 1]!; b[i] = op === OR ? p | v : op === MIN ? (p < v ? p : v) : p > v ? p : v; } }
    for (let x = 0; x < w; x++) { const p = b[x]!, q = a[x + k - 1]!; out[x * h + y] = op === OR ? p | q : op === MIN ? (p < q ? p : q) : p > q ? p : q; }
  }
}
function spread(src: Int32Array, w: number, h: number, rx: number, ry: number, op: Op): Int32Array { const mid = new Int32Array(w * h), out = new Int32Array(w * h); runTurned(src, w, h, rx, op, mid); runTurned(mid, h, w, ry, op, out); return out; }

/** Bits for every 8-level step from a to b. */
const steps = (a: number, b: number) => (0xffffffff >>> (31 - (b >> 3))) & (0xffffffff << (a >> 3));

interface Seen { t: number; px: Uint8Array; flat: Uint8Array; ground: number; levels: Int32Array; /** Its levels without those on the way from the frame before. */ own(): Int32Array; lo: Int32Array; hi: Int32Array }
function look(t: number, px: Uint8Array, before: Uint8Array | null, w: number, h: number, rx: number, ry: number): Seen {
  const n = w * h, v = Int32Array.from(px), lo = spread(v, w, h, 2, 2, MIN), hi = spread(v, w, h, 2, 2, MAX), flat = new Uint8Array(n), bits = new Int32Array(n), still = new Int32Array(n), hist = new Uint32Array(256);
  for (let p = 0; p < n; p++) {
    const range = hi[p]! - lo[p]!, now = px[p]!; hist[now]!++; if (range <= FLAT) flat[p] = 1; if (range > SOFT) continue;
    // Between two frames a fade or a passing edge goes through every level, and the other video may show any of them.
    const was = before ? before[p]! : now; still[p] = steps(now, now); bits[p] = now < was ? steps(now, was) : steps(was, now);
  }
  let ground = 0, most = -1; for (let g = 0; g < 256; g++) { let s = 0; for (let k = Math.max(0, g - 3); k <= Math.min(255, g + 3); k++) s += hist[k]!; if (s > most) { most = s; ground = g; } }
  let own: Int32Array | undefined; return { t, px, flat, ground, levels: spread(bits, w, h, rx, ry, OR), own: () => (own ??= spread(still, w, h, rx, ry, OR)), lo: spread(v, w, h, rx, ry, MIN), hi: spread(v, w, h, rx, ry, MAX) };
}

interface Spot { t: number; cell: number; n: number; kind: 0 | 1; solid: boolean }
interface SeenBundle { t: number; planes: [Seen, Seen, Seen] }
class Side {
  buf: SeenBundle[] = []; done = false; next = 0; private last: [Uint8Array, Uint8Array, Uint8Array] | null = null;
  constructor(private from: AsyncGenerator<{ timeMs: number; data: Uint8Array }>, private n: number, private make: (t: number, px: Uint8Array, before: Uint8Array | null) => Seen) {}
  /** Reads on until a frame after `t` is in, or the video ends. */
  async upTo(t: number) { while (!this.done && !(this.buf.length && this.buf.at(-1)!.t > t)) await this.pull(); }
  async pull() {
    const r = await this.from.next(); if (r.done) { this.done = true; return; }
    const { timeMs, data } = r.value, n = this.n;
    const raw: [Uint8Array, Uint8Array, Uint8Array] = [data.subarray(0, n), data.subarray(n, 2 * n), data.subarray(2 * n, 3 * n)];
    const planes: [Seen, Seen, Seen] = [this.make(timeMs, raw[0], this.last?.[0] ?? null), this.make(timeMs, raw[1], this.last?.[1] ?? null), this.make(timeMs, raw[2], this.last?.[2] ?? null)];
    this.buf.push({ t: timeMs, planes }); this.last = raw;
  }
  async head(): Promise<SeenBundle | null> { while (!this.done && this.next >= this.buf.length) await this.pull(); return this.buf[this.next] ?? null; }
  /** Keeps the one that is on screen at that time. */
  drop(before: number) { while (this.next > 0 && (this.buf[1]?.t ?? Infinity) <= before) { this.buf.shift(); this.next--; } }
  close() { return this.from.return(undefined); }
}

export interface FrameCheckInput { ref: VideoSource; got: VideoSource; masks: readonly Mask[]; /** Only frames inside these spans are judged. */ spans: readonly { startMs: number; endMs: number }[] }
export async function checkFrames(input: FrameCheckInput, opts: DecodeOptions = {}): Promise<FrameCheck> {
  const [grey, cb, cr] = await compareAll(input, opts), { w, h } = sizeFor(input.ref, WIDTH), tints = [cb, cr];
  const diff = diffOf([...grey.found, ...tints.flatMap((t) => t.found)], input.ref, w, h);
  if (grey.found.length) await nameCauses(grey.found.slice(0, NAMED), input.ref, input.got, { width: w, height: h, pix: "gray" }, opts);
  const areas = sameCause(grey.found), hue: Found[] = [];
  // What differs in grey differs in colour too, and has been told.
  for (const f of tints.flatMap((t) => t.found)) if (!areas.some((a) => overlap(a, f) > 0.5)) { const twin = hue.find((x) => overlap(x, f) > 0.5); if (twin) take(twin, f); else hue.push({ ...f, kind: "different", colour: true }); }
  const plain = ({ spots: _, ...area }: Found): Area => area;
  return { diff, areas: [...areas, ...hue].map(plain), film: [grey, ...tints].flatMap((c) => c.film.map(plain)), excluded: grey.excluded, frames: grey.frames, cut: grey.cut || tints.some((t) => t.cut) };
}
function diffOf(found: readonly Found[], ref: VideoSource, w: number, h: number): Diff {
  const cols = Math.ceil(w / CELL), rows = Math.ceil(h / CELL), at = new Map<number, { lacks: Uint16Array; more: Uint16Array }>();
  for (const f of found) for (const s of f.spots) { const i = Math.round(s.t / ref.frameMs); let o = at.get(i); if (!o) at.set(i, (o = { lacks: new Uint16Array(cols * rows), more: new Uint16Array(cols * rows) })); const into = s.kind ? o.more : o.lacks; into[s.cell] = Math.max(into[s.cell]!, s.n); }
  return { cols, rows, cw: CELL / w, ch: CELL / h, pixels: CELL * CELL, frameMs: ref.frameMs, at };
}
interface Compared { found: Found[]; film: Found[]; excluded: number; frames: number; cut: boolean }
async function compareAll({ ref, got, masks, spans }: FrameCheckInput, opts: DecodeOptions): Promise<[Compared, Compared, Compared]> {
  const { w, h } = sizeFor(ref, WIDTH), n = w * h, rx = Math.ceil(w * TOLERANCE_POSITION - EPS), ry = Math.ceil(h * TOLERANCE_POSITION - EPS), cols = Math.ceil(w / CELL), rows = Math.ceil(h / CELL), win = TOLERANCE_MS + EPS;
  const fmt = { width: w, height: h, pix: "planes" as const }, make = (t: number, px: Uint8Array, before: Uint8Array | null) => look(t, px, before, w, h, rx, ry), until = Math.min(ref.durationMs, got.durationMs, Math.max(...spans.map((s) => s.endMs)));
  const a = new Side(streamFrames(ref, fmt, opts), n, make), b = new Side(streamFrames(got, fmt, opts), n, make);
  const spots: [Spot[], Spot[], Spot[]] = [[], [], []], onFilm: [Spot[], Spot[], Spot[]] = [[], [], []], cut: [boolean, boolean, boolean] = [false, false, false];
  let film: Uint8Array | null = null, hidden = 0, all = 0, frames = 0;
  const mask = (t: number) => {
    // A cut or a slot may land up to the tolerance away, so its cover does too.
    const on = masks.filter((m) => m.startMs - win <= t && m.endMs + win >= t).flatMap((m) => (m.at ? [t - win, t, t + win].flatMap((u) => { const b = m.at!(u); return b ? [[b.x, b.y, b.x + b.w, b.y + b.h] as const] : []; }) : [m.roi])); film = on.length ? new Uint8Array(n) : null;
    for (const [x0, y0, x1, y1] of on) { const l = Math.max(0, Math.floor(x0 * w)), r = Math.min(w, Math.ceil(x1 * w)); if (r > l) for (let y = Math.max(0, Math.floor(y0 * h)); y < Math.min(h, Math.ceil(y1 * h)); y++) film!.fill(1, y * w + l, y * w + r); }
  };
  // An odd size is padded to an even one with a black line on the right or below. That line is no content.
  const padded = Math.abs(got.width * ref.height - got.height * ref.width) > EPS, right = padded ? w - Math.ceil(w / got.width) - 1 : w, below = padded ? h - Math.ceil(h / got.height) - 1 : h;
  const bad = new Uint8Array(n);
  const judgePlane = (k: 0 | 1 | 2, one: Seen, others: readonly Seen[], isRef: boolean) => {
    // A frame counts for as long as it is shown, and the last one for good.
    const near = others.filter((o, i) => o.t <= one.t + win && (others[i + 1]?.t ?? Infinity) > one.t - win); if (!near.length) return;
    // The levels a frame was reached through only count while that change is near enough itself.
    const levels = near.map((o) => (one.t - o.t <= win ? o.levels : o.own()));
    // The reference says what the ground is: in a render that flashes white the ground is not white.
    const base = isRef ? one.ground : near.reduce((x, o) => (Math.abs(o.t - one.t) < Math.abs(x.t - one.t) ? o : x)).ground;
    if (k === 0) { frames++; all += n; }
    bad.fill(0);
    for (let p = 0; p < n; p++) {
      if (k === 0 && film?.[p]) hidden++;
      const v = one.px[p]!; let ok = false;
      if (one.flat[p]) { const q = steps(Math.max(0, v - NEAR), Math.min(255, v + NEAR)); for (const l of levels) if (l[p]! & q) { ok = true; break; } }
      else { let lo = 255, hi = 0; for (const o of near) { if (o.lo[p]! < lo) lo = o.lo[p]!; if (o.hi[p]! > hi) hi = o.hi[p]!; } ok = v >= lo - NEAR && v <= hi + NEAR; }
      if (!ok) bad[p] = 1;
    }
    // Single rows and columns of pixels are encoder noise: only 2x2 blocks count. Cells hold what is thing and what is ground apart, and those on film come after the others.
    const cells = cols * rows, things = new Uint16Array(2 * cells), ground = new Uint16Array(2 * cells);
    for (let y = 0; y + 1 < below; y++) for (let x = 0, p = y * w; x + 1 < right; x++, p++) if (bad[p] && bad[p + 1] && bad[p + w] && bad[p + w + 1]) (Math.abs(one.px[p]! - base) <= NEAR ? ground : things)[(film?.[p] ? cells : 0) + (y >> 3) * cols + (x >> 3)]!++;
    // A mark in the ground's own grey that lies on something else, as a white pointer on a card, is a thing too: hardly any ground is around it.
    const around = (c: number) => { const cx = c % cols, cy = (c - cx) / cols; let on = 0, of = 0; for (let y = Math.max(0, cy - 1) * CELL; y < Math.min(h, (cy + 2) * CELL); y++) for (let x = Math.max(0, cx - 1) * CELL; x < Math.min(w, (cx + 2) * CELL); x++) { of++; if (Math.abs(one.px[y * w + x]! - base) <= NEAR) on++; } return on / of; };
    for (let c = 0; c < 2 * cells; c++) if (ground[c] && around(c % cells) < 0.2) { things[c]! += ground[c]!; ground[c] = 0; }
    for (let c = 0; c < 2 * cells; c++) {
      const into = c < cells ? spots[k] : onFilm[k], cell = c % cells; if (into.length >= MOST_CELLS) { cut[k] = true; continue; }
      // Ground where the other video has none means that the other video shows a thing there.
      if (things[c]) into.push({ t: one.t, cell, n: things[c]!, kind: isRef ? 0 : 1, solid: true });
      if (ground[c]) into.push({ t: one.t, cell, n: ground[c]!, kind: isRef ? 1 : 0, solid: false });
    }
  };
  const inSpan = (t: number) => spans.some((s) => t >= s.startMs - EPS && t < s.endMs - EPS);
  try {
    for (;;) {
      const p = await a.head(), q = await b.head(); if (!p && !q) break;
      const first = !q || (p && p.t <= q.t), one = (first ? p : q)!, own = first ? a : b, other = first ? b : a;
      if (one.t > until + win) break;
      // What the reference first shows this close to its end may be due after it. What the render then shows instead is judged by its own frames.
      await other.upTo(one.t + win);
      if (inSpan(one.t) && !(own === a && one.t + win > ref.durationMs)) {
        mask(one.t);
        const isRef = first === true || !q;
        for (const k of [0, 1, 2] as const) judgePlane(k, one.planes[k], other.buf.map((o) => o.planes[k]), isRef);
      }
      own.next++; const keep = one.t - win; a.drop(keep); b.drop(keep);
    }
  } finally { await Promise.allSettled([a.close(), b.close()]); }
  const excluded = all ? hidden / all : 0;
  return [0, 1, 2].map((k) => ({ found: join(spots[k]!, cols, rows, w, h), film: join(onFilm[k]!, cols, rows, w, h), excluded, frames, cut: cut[k]! })) as [Compared, Compared, Compared];
}

interface Found extends Area { spots: Spot[] }
/** Spots that touch in place and follow each other in time are one area. */
function join(spots: Spot[], cols: number, rows: number, w: number, h: number): Found[] {
  spots.sort((x, y) => x.t - y.t);
  const up = Int32Array.from(spots, (_, i) => i), root = (i: number) => { while (up[i] !== i) { up[i] = up[up[i]!]!; i = up[i]!; } return i; }, last = [new Int32Array(cols * rows).fill(-1), new Int32Array(cols * rows).fill(-1)];
  spots.forEach((s, i) => { const x = s.cell % cols, y = (s.cell - x) / cols; for (let j = Math.max(0, y - 1); j <= Math.min(rows - 1, y + 1); j++) for (let k = Math.max(0, x - 1); k <= Math.min(cols - 1, x + 1); k++) { const o = last[s.kind]![j * cols + k]!; if (o >= 0 && s.t - spots[o]!.t <= LINK_MS) up[root(i)] = root(o); } last[s.kind]![s.cell] = i; });
  const groups = new Map<number, Spot[]>(); spots.forEach((s, i) => { const r = root(i), g = groups.get(r); if (g) g.push(s); else groups.set(r, [s]); });
  const out: Found[] = [];
  for (const g of groups.values()) {
    const by = new Map<number, number>(); let total = 0; for (const s of g) { const k = s.t * 2 + (s.solid ? 1 : 0); by.set(k, (by.get(k) ?? 0) + s.n); total += s.n; } let most = 0; for (const v of by.values()) most = Math.max(most, v);
    if ((most < LEAST || total < LEAST_ALL) && (most < LEAST_LASTING || total < LASTING)) continue;
    out.push({ kind: g[0]!.kind ? "extra" : "missing", fromMs: g[0]!.t, toMs: g.at(-1)!.t, box: boxOf(g, cols, w, h), size: most / (w * h), spots: g });
  }
  // Both videos show a thing in the same place at the same time, and not the same one.
  const things = (f: Found) => f.spots.reduce((s, x) => s + (x.solid ? x.n : 0), 0), solid = (f: Found) => things(f) > 0.5 * weight(f), alike = (a: number, b: number) => Math.min(a, b) > 0.25 * Math.max(a, b), dead = new Set<Found>();
  for (const m of out) if (m.kind === "missing" && solid(m)) for (const e of out) if (e.kind === "extra" && !dead.has(e) && solid(e) && alike(things(m), things(e)) && overlap(m, e) > 0.6) { m.kind = "different"; dead.add(e); take(m, e); break; }
  return out.filter((f) => !dead.has(f)).sort((x, y) => weight(y) - weight(x));
}
const weight = (f: Found) => f.spots.reduce((s, x) => s + x.n, 0);
function boxOf(g: readonly Spot[], cols: number, w: number, h: number) { let x0 = Infinity, y0 = Infinity, x1 = 0, y1 = 0; for (const s of g) { const x = s.cell % cols, y = (s.cell - x) / cols; x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); } x1 = Math.min(1, (x1 * CELL) / w); y1 = Math.min(1, (y1 * CELL) / h); x0 = (x0 * CELL) / w; y0 = (y0 * CELL) / h; return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }; }
function overlap(a: Area, b: Area): number {
  const t = Math.min(a.toMs, b.toMs) - Math.max(a.fromMs, b.fromMs), x = Math.min(a.box.x + a.box.w, b.box.x + b.box.w) - Math.max(a.box.x, b.box.x), y = Math.min(a.box.y + a.box.h, b.box.y + b.box.h) - Math.max(a.box.y, b.box.y);
  return t < 0 || x <= 0 || y <= 0 ? 0 : (x * y) / Math.min(a.box.w * a.box.h, b.box.w * b.box.h);
}
/** The smallest box around all of these. */
export const hull = (v: readonly Area["box"][]): Area["box"] => { const x = Math.min(...v.map((b) => b.x)), y = Math.min(...v.map((b) => b.y)); return { x, y, w: Math.max(...v.map((b) => b.x + b.w)) - x, h: Math.max(...v.map((b) => b.y + b.h)) - y }; };
function take(a: Found, b: Found) { a.box = hull([a.box, b.box]); a.fromMs = Math.min(a.fromMs, b.fromMs); a.toMs = Math.max(a.toMs, b.toMs); a.size = Math.max(a.size, b.size); a.spots = a.spots.concat(b.spots); }
/** The two sides of one shifted thing are one fault, and so are the small leftovers around a named one. */
function sameCause(areas: Found[]): Found[] {
  const out: Found[] = [], apart = (o: Found, f: Found) => Math.max(o.fromMs - f.toMs, f.fromMs - o.toMs), heavy = new Map(areas.map((f) => [f, weight(f)]));
  for (const f of [...areas].sort((x, y) => heavy.get(y)! - heavy.get(x)!)) {
    const twin = out.find((o) => (o.lateMs !== undefined && f.lateMs !== undefined && Math.abs(o.lateMs - f.lateMs) <= 50 && apart(o, f) <= LINK_MS)
      || (o.dx !== undefined && f.dx !== undefined && Math.abs(o.dx - f.dx) <= 0.015 && Math.abs(o.dy! - f.dy!) <= 0.015 && apart(o, f) <= 1000)
      // What a much larger fault leaves behind at its own edges.
      || (f.fromMs >= o.fromMs - LINK_MS && f.toMs <= o.toMs + LINK_MS && overlap(o, f) > 0.9 && heavy.get(f)! < 0.1 * heavy.get(o)!)
      || ((o.lateMs !== undefined || o.dx !== undefined) && apart(o, f) <= LINK_MS && overlap(o, f) > 0.5 && heavy.get(f)! < heavy.get(o)! * (f.lateMs === undefined && f.dx === undefined ? 1 : 0.5)));
    if (twin) take(twin, f); else out.push(f);
  }
  return out;
}

/** Looks for each area's content further away in the other video, first in time, then in place, so the fault has a name. */
async function nameCauses(areas: Found[], ref: VideoSource, got: VideoSource, fmt: { width: number; height: number; pix: "gray" }, opts: DecodeOptions) {
  const { width: w, height: h } = fmt, REACH = 400, cols = Math.ceil(w / CELL);
  const jobs = areas.map((f) => {
    const src = f.kind === "extra" ? 1 : 0, by = new Map<number, number>(); for (const s of f.spots) by.set(s.t, (by.get(s.t) ?? 0) + s.n);
    const ts = [...by.keys()].sort((x, y) => x - y), peak = ts.reduce((p, t) => (by.get(t)! > by.get(p)! ? t : p), ts[0]!), picks = [...new Set([peak, ts[ts.length >> 2]!, ts[(ts.length * 3) >> 2]!])];
    return { f, src, picks: picks.map((t) => { const b = boxOf(f.spots.filter((s) => s.t === t), cols, w, h), m = 0.04; return { t, x0: Math.max(0, Math.floor((b.x - m) * w)), y0: Math.max(0, Math.floor((b.y - m) * h)), x1: Math.min(w, Math.ceil((b.x + b.w + m) * w)), y1: Math.min(h, Math.ceil((b.y + b.h + m) * h)) }; }) };
  });
  const near = (times: readonly number[], t: number) => { let k = 0; for (let i = 1; i < times.length; i++) if (Math.abs(times[i]! - t) < Math.abs(times[k]! - t)) k = i; return k; };
  const want = [new Set<number>(), new Set<number>()], videos = [ref, got];
  // Content that is late is late as a whole, so the pictures before and after the fault must fit the same delay. A flash does not.
  const around = (j: (typeof jobs)[number]) => { const p = j.picks[0]!; return [...j.picks, ...[j.f.fromMs - 150, j.f.toMs + 150].filter((t) => t >= 0 && t <= videos[j.src]!.times.at(-1)!).map((t) => ({ ...p, t }))]; };
  for (const j of jobs) for (const p of around(j)) { want[j.src]!.add(near(videos[j.src]!.times, p.t)); videos[1 - j.src]!.times.forEach((t, i) => { if (Math.abs(t - p.t) <= REACH) want[1 - j.src]!.add(i); }); want[1 - j.src]!.add(near(videos[1 - j.src]!.times, p.t)); }
  const kept = [new Map<number, Uint8Array>(), new Map<number, Uint8Array>()];
  for (const k of [0, 1]) { const end = Math.max(...want[k]!); for await (const f of streamFrames(videos[k]!, fmt, opts)) { if (want[k]!.has(f.index)) kept[k]!.set(f.index, f.data); if (f.index >= end) break; } }
  for (const j of jobs) {
    const { f, src, picks } = j, wide = around(j);
    const own = videos[src]!, other = videos[1 - src]!, sign = src ? -1 : 1;
    const cost = (p: (typeof picks)[number], g: number, dx: number, dy: number, step: number, cap: number) => {
      const A = kept[src]!.get(near(own.times, p.t))!, B = kept[1 - src]!.get(g); if (!B) return Infinity; let s = 0, c = 0; const total = Math.ceil((p.y1 - p.y0) / step) * Math.ceil((p.x1 - p.x0) / step);
      for (let y = p.y0; y < p.y1; y += step) { const v = y + dy; if (v < 0 || v >= h) continue; for (let x = p.x0; x < p.x1; x += step) { const u = x + dx; if (u < 0 || u >= w) continue; s += Math.abs(A[y * w + x]! - B[v * w + u]!); c++; } if (s > cap * total) return Infinity; }
      return c < 0.6 * total ? Infinity : s / c;
    };
    const here = picks.map((p) => cost(p, near(other.times, p.t), 0, 0, 2, Infinity)), base = here.reduce((s, v) => s + v, 0); if (!(base > 0)) continue;
    let best = { dt: 0, sum: Infinity };
    for (let k = 1; k * other.frameMs <= REACH && other.frameMs > 0; k++) for (const dt of [k * other.frameMs, -k * other.frameMs]) { const sum = wide.reduce((s, p) => { const g = near(other.times, p.t + dt); return s + (cost(p, g, 0, 0, 2, Infinity)); }, 0); if (sum < best.sum - 0.2 * wide.length) best = { dt, sum }; }
    // Only something that changes can be late.
    const A0 = kept[src]!.get(near(own.times, picks[0]!.t))!, moved = Math.max(...wide.map((p) => { const B = kept[src]!.get(near(own.times, p.t))!; let s = 0, c = 0; for (let y = p.y0; y < p.y1; y += 2) for (let x = p.x0; x < p.x1; x += 2) { s += Math.abs(A0[y * w + x]! - B[y * w + x]!); c++; } return s / Math.max(1, c); }));
    if (moved > 0.3 * (base / picks.length) && best.sum <= 0.3 * base && best.sum <= 6 * wide.length && Math.abs(best.dt) > TOLERANCE_MS / 2) { f.lateMs = sign * best.dt; continue; }
    const p = picks[0]!, g = near(other.times, p.t), A = kept[src]!.get(near(own.times, p.t))!; let lo = 255, hi = 0; for (let y = p.y0; y < p.y1; y++) for (let x = p.x0; x < p.x1; x++) { const v = A[y * w + x]!; if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi - lo < 2 * NEAR) continue;
    let at = { dx: 0, dy: 0, v: Infinity }; const X = Math.round(w * 0.55), Y = Math.round(h * 0.55), far = (dx: number, dy: number) => 0.004 * Math.hypot(dx, dy);
    for (let dy = -Y; dy <= Y; dy += 2) for (let dx = -X; dx <= X; dx += 2) { const v = cost(p, g, dx, dy, 4, at.v) + far(dx, dy); if (v < at.v) at = { dx, dy, v }; }
    const mid = at; at = { ...mid, v: Infinity }; for (let dy = mid.dy - 3; dy <= mid.dy + 3; dy++) for (let dx = mid.dx - 3; dx <= mid.dx + 3; dx++) { const v = cost(p, g, dx, dy, 1, at.v) + far(dx, dy); if (v < at.v) at = { dx, dy, v }; }
    if (at.v <= 0.35 * here[0]! && at.v <= 8 && Math.max(Math.abs(at.dx) / w, Math.abs(at.dy) / h) > 0.02) { f.dx = (sign * at.dx) / w; f.dy = (sign * at.dy) / h; }
  }
}
