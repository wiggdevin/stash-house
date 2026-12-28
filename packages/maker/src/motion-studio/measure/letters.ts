import type { Series } from "./moves";

/** Column ink of one text line, straightened for slanted type at a few lean angles. */
export const LEANS = [-0.2, -0.1, 0, 0.1, 0.2, 0.3, 0.4] as const;
const BINS = 24, MOST_LETTERS = 40;
const LEVELS = [0.25, 0.45, 0.65, 0.85] as const;
/** One connected mark. s0 and s1 are its ends along each lean. */
interface Mark { x0: number; x1: number; y0: number; y1: number; s0: Int16Array; s1: Int16Array }
export interface LineFrame { /** Column ink, one profile per lean. */ ink: Uint16Array[]; /** Marks at rising ink levels: soft edges that touch come apart at a higher one. */ marks: Mark[][] }
export interface LineInk { y0: number; y1: number; first: number; frames: LineFrame[] }

/** Reads one line of type in one frame. */
export function lineFrame(px: Uint8Array, w: number, y0: number, y1: number, ground: readonly [number, number, number]): LineFrame {
  const H = y1 - y0, far = new Uint8Array(w * H), mid = H / 2, tally = new Uint32Array(256), off = Array.from({ length: H }, (_, y) => LEANS.map((l) => Math.round((y - mid) * l))), sums = LEANS.map(() => new Float64Array(w)); let on = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < w; x++) { const o = ((y + y0) * w + x) * 3, d = Math.max(Math.abs(px[o]! - ground[0]), Math.abs(px[o + 1]! - ground[1]), Math.abs(px[o + 2]! - ground[2])); if (d <= 20) continue; far[y * w + x] = d; tally[d]!++; on++; for (let k = 0; k < LEANS.length; k++) { const c = x + off[y]![k]!; if (c >= 0 && c < w) sums[k]![c]! += d; } }
  let full = 255, over = 0; while (full > 0 && (over += tally[full]!) < on * 0.3) full--;
  const marks = LEVELS.map((level, n) => {
    const cut = Math.max(20, full * level), low = Math.max(20, full * LEVELS[0]), lab = new Int32Array(w * H), found: { m: Mark; area: number }[] = [], stack: number[] = [];
    const grow = (m: Mark, p: number) => { const x = p % w, y = (p - x) / w; if (x < m.x0) m.x0 = x; if (x >= m.x1) m.x1 = x + 1; if (y + y0 < m.y0) m.y0 = y + y0; if (y + y0 >= m.y1) m.y1 = y + y0 + 1; for (let k = 0; k < LEANS.length; k++) { const c = x + off[y]![k]!; if (c < m.s0[k]!) m.s0[k] = c; if (c >= m.s1[k]!) m.s1[k] = c + 1; } };
    for (let s = 0; s < far.length; s++) {
      if (lab[s] || far[s]! <= cut) continue;
      const m: Mark = { x0: w, x1: 0, y0: y1, y1: y0, s0: new Int16Array(LEANS.length).fill(32_000), s1: new Int16Array(LEANS.length).fill(-32_000) }, id = found.length + 1; let area = 0; lab[s] = id; stack.push(s);
      while (stack.length) { const p = stack.pop()!, x = p % w, y = (p - x) / w; area++; grow(m, p); for (let ny = Math.max(0, y - 1); ny <= y + 1 && ny < H; ny++) for (let nx = Math.max(0, x - 1); nx <= x + 1 && nx < w; nx++) { const q = ny * w + nx; if (!lab[q] && far[q]! > cut) { lab[q] = id; stack.push(q); } } }
      found.push({ m, area });
    }
    // Quote every box at the lowest level: let each mark take back its own soft edge, a pixel at a time.
    if (n) { let front: number[] = []; for (let p = 0; p < lab.length; p++) if (lab[p]) front.push(p); for (let turn = 0; turn < 3 && front.length; turn++) { const next: number[] = []; for (const p of front) { const x = p % w; for (const q of [x + 1 < w ? p + 1 : -1, x ? p - 1 : -1, p + w, p - w]) if (q >= 0 && q < lab.length && !lab[q] && far[q]! > low) { lab[q] = lab[p]!; grow(found[lab[p]! - 1]!.m, q); next.push(q); } } front = next; } }
    return found.filter((f) => f.area > Math.max(8, H * H * 0.004)).map((f) => f.m);
  });
  return { ink: sums.map((v) => Uint16Array.from(v, (n) => Math.min(65_535, n))), marks };
}
/** A dot above a stem belongs to it: in order, one to one, by overlap along the lean. */
function joinDots(list: readonly Mark[], k: number, y0: number, y1: number): Mark[] {
  const mid = y0 + (y1 - y0) * 0.4, order = (a: Mark, b: Mark) => a.s0[k]! + a.s1[k]! - b.s0[k]! - b.s1[k]!, dots = list.filter((m) => m.y1 < mid).sort(order), rest = list.filter((m) => m.y1 >= mid).sort(order), out: Mark[] = rest.map((m) => ({ ...m, s0: m.s0.slice(), s1: m.s1.slice() })); let from = 0;
  for (const d of dots) { let best = -1, most = 0; for (let i = from; i < rest.length; i++) { const m = rest[i]!, over = Math.min(m.s1[k]!, d.s1[k]!) - Math.max(m.s0[k]!, d.s0[k]!); if (m.y0 >= d.y1 - 1 && over > most) { most = over; best = i; } } if (best < 0) { out.push(d); continue; } const o = out[best]!; o.x0 = Math.min(o.x0, d.x0); o.x1 = Math.max(o.x1, d.x1); o.y0 = Math.min(o.y0, d.y0); for (let q = 0; q < LEANS.length; q++) { o.s0[q] = Math.min(o.s0[q]!, d.s0[q]!); o.s1[q] = Math.max(o.s1[q]!, d.s1[q]!); } from = best + 1; }
  return out.sort(order);
}
const median = (a: readonly number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!;

export interface LetterLine {
  /** One series per letter, in order. */
  letters: Series[]; want: number; lean: number;
  /** Frames in which every letter stood alone, and frames where a cut was needed. */
  alone: number; cut: number;
  /** Frames that could not be split into the known letters. */
  failed: number[];
}
/**
 * Splits a line into its letters in every frame. Letters that stand alone are read directly. Where neighbours touch, each
 * letter's own column profile and its width in the nearest frames where it stood alone say where the line between them goes.
 */
export function splitLine(line: LineInk): LetterLine | null {
  const N = line.frames.length, H = line.y1 - line.y0;
  // The lean that puts the most space between neighbours is the type's own.
  let lean = 2, most = -Infinity, sets: Mark[][][] = []; LEANS.forEach((_, k) => { const all = line.frames.map((f) => f.marks.map((m) => joinDots(m, k, line.y0, line.y1))); let room = 0; for (const f of all) { const m = f.reduce((a, b) => (b.length > a.length ? b : a)); for (let i = 1; i < m.length; i++) room += Math.min(4, m[i]!.s0[k]! - m[i - 1]!.s1[k]!); } if (room > most + 1) { most = room; lean = k; sets = all; } });
  const tally = new Map<number, number>(); for (const f of sets) { const n = Math.max(...f.map((m) => m.length)); tally.set(n, (tally.get(n) ?? 0) + 1); }
  const want = Math.max(0, ...[...tally].filter(([, n]) => n >= Math.max(3, N * 0.015)).map(([k]) => k)); if (want < 3 || want > MOST_LETTERS) return null;
  // The lowest level that shows every letter, or else the one that shows the most.
  const seen = sets.map((f) => f.find((m) => m.length === want) ?? f.filter((m) => m.length < want).reduce<Mark[]>((a, b) => (b.length > a.length ? b : a), [])), runs = seen.map((m) => m.map((x): [number, number] => [x.s0[lean]!, x.s1[lean]!])), full = runs.map((r, f) => (r.length === want ? f : -1)).filter((f) => f >= 0); if (full.length < 3) return null;
  let held = -1, sums = new Float64Array(0); const cumulate = (f: number) => { if (held === f) return; held = f; const v = line.frames[f]!.ink[lean]!; sums = new Float64Array(v.length + 1); for (let x = 0; x < v.length; x++) sums[x + 1] = sums[x]! + v[x]!; };
  const upTo = (x: number) => { const c = Math.max(0, Math.min(sums.length - 1, x)), i = Math.floor(c); return sums[i]! + (i + 1 < sums.length ? (sums[i + 1]! - sums[i]!) * (c - i) : 0); }, at = (f: number, a: number, b: number) => { cumulate(f); const out = new Float64Array(BINS), step = (b - a) / BINS; let last = upTo(a); for (let k = 0; k < BINS; k++) { const next = upTo(a + (k + 1) * step); out[k] = (next - last) / step; last = next; } return out; };
  // Stretching a letter sideways leaves its column sums alone, so one profile per letter serves every width.
  const own = Array.from({ length: want }, (_, i) => { const some = full.filter((_, k) => k % Math.max(1, Math.floor(full.length / 40)) === 0).map((f) => at(f, ...runs[f]![i]!)); return Float64Array.from({ length: BINS }, (_, k) => median(some.map((s) => s[k]!))); }), weight = own.map((o) => Math.max(1, o.reduce((s, x) => s + x, 0) / BINS)), widths = own.map((_, i) => [...new Set(full.map((f) => runs[f]![i]![1] - runs[f]![i]![0]))]);
  // How the upright box sits against the straightened one, and the letter's height, from frames where both are certain.
  const off = own.map((_, i) => { const take = (g: (m: Mark) => number) => median(full.map((f) => g(seen[f]![i]!))); return { l: take((m) => m.x0 - m.s0[lean]!), r: take((m) => m.x1 - m.s1[lean]!), y0: take((m) => m.y0), y1: take((m) => m.y1) }; });
  const solved: ([number, number][] | null)[] = runs.map((r) => (r.length === want ? r : null)), touched = runs.map(() => new Uint8Array(want));
  /** How badly a stretch of the line fits letter i: its look, and a width it was never near when it stood alone or a frame ago. */
  const misfit = (f: number, i: number, a: number, b: number, near: [number, number][] | null) => { const got = at(f, a, b), o = own[i]!, W = b - a; let d = 0; for (let z = 0; z < BINS; z++) d += Math.abs(got[z]! - o[z]!); let off = near ? Math.abs(W - near[i]![1] + near[i]![0]) / Math.max(W, near[i]![1] - near[i]![0]) : 1; for (const v of widths[i]!) off = Math.min(off, Math.abs(W - v) / Math.max(W, v)); return d / BINS / weight[i]! + 0.5 * off + (near ? 0.1 * Math.min(1, Math.abs(a + b - near[i]![0] - near[i]![1]) / 2 / H) : 0); };
  const split = (f: number, near: [number, number][] | null) => {
    const r = runs[f]!, m = r.length, most = want - m + 1; if (!m || m >= want) return null;
    const memo = new Map<number, { cost: number; at: number[] }>(), piece = (j: number, s: number, e: number) => {
      const key = j * 10_000 + s * 100 + e, have = memo.get(key); if (have) return have; const [x0, x1] = r[j]!, L = x1 - x0, k = e - s; let out: { cost: number; at: number[] };
      if (k === 1) out = { cost: misfit(f, s, x0, x1, near), at: [x0, x1] }; else {
        // Coarse first, then each cut is moved a pixel at a time to its best place.
        const step = Math.max(1, Math.round(L / 90)), n = Math.floor(L / step), best = Array.from({ length: k + 1 }, () => new Float64Array(n + 1).fill(Infinity)), from = Array.from({ length: k + 1 }, () => new Int32Array(n + 1)), least = Math.max(1, Math.ceil(4 / step)), x = (c: number) => (c === n ? x1 : x0 + c * step); best[0]![0] = 0;
        for (let i = 1; i <= k; i++) for (let b = i === k ? n : i * least; b <= (i === k ? n : n - (k - i) * least); b++) for (let a = i === 1 ? 0 : (i - 1) * least; a <= (i === 1 ? 0 : b - least); a++) { const prior = best[i - 1]![a]!; if (prior >= best[i]![b]!) continue; const c = prior + misfit(f, s + i - 1, x(a), x(b), near); if (c < best[i]![b]!) { best[i]![b] = c; from[i]![b] = a; } }
        const cuts = [x1]; for (let i = k, b = n; i > 0; i--) { b = from[i]![b]!; cuts.unshift(x(b)); }
        const whole = () => { let c = 0; for (let i = 0; i < k; i++) c += misfit(f, s + i, cuts[i]!, cuts[i + 1]!, near); return c; }; let cost = Number.isFinite(best[k]![n]!) ? whole() : Infinity;
        if (Number.isFinite(cost)) for (let turn = 0; turn < 2; turn++) for (let i = 1; i < k; i++) { const home = cuts[i]!; let top = home; for (let c = home - step; c <= home + step; c++) { if (c - cuts[i - 1]! < 4 || cuts[i + 1]! - c < 4) continue; cuts[i] = c; const now = whole(); if (now < cost - 1e-9) { cost = now; top = c; } } cuts[i] = top; }
        out = { cost, at: cuts };
      }
      memo.set(key, out); return out;
    };
    const cost = Array.from({ length: m + 1 }, () => new Float64Array(want + 1).fill(Infinity)), back = Array.from({ length: m + 1 }, () => new Int32Array(want + 1)); cost[0]![0] = 0;
    for (let j = 1; j <= m; j++) for (let e = j; e <= want - (m - j); e++) for (let s = Math.max(j - 1, e - most); s < e; s++) { if (!Number.isFinite(cost[j - 1]![s]!)) continue; const c = cost[j - 1]![s]! + piece(j - 1, s, e).cost; if (c < cost[j]![e]!) { cost[j]![e] = c; back[j]![e] = s; } }
    if (!Number.isFinite(cost[m]![want]!)) return null;
    const got = new Array<[number, number]>(want), touch = new Uint8Array(want); for (let j = m, e = want; j > 0; j--) { const s = back[j]![e]!, { at } = piece(j - 1, s, e); for (let i = s; i < e; i++) { got[i] = [at[i - s]!, at[i - s + 1]!]; if (e - s > 1) touch[i] = 1; } e = s; }
    return { got, touch, cost: cost[m]![want]! };
  };
  // Work outward from the frames where every letter stands alone, so each cut has a solved neighbour in time.
  const reach = runs.map((_, f) => Math.min(...full.map((k) => Math.abs(k - f)))), failed: number[] = []; let cut = 0;
  for (const f of runs.map((_, f) => f).filter((f) => !solved[f]).sort((a, b) => reach[a]! - reach[b]! || a - b)) { const near = solved[f - 1] ?? solved[f + 1] ?? null, got = split(f, near); if (!got || got.cost > want * 0.6) { failed.push(line.first + f); continue; } solved[f] = got.got; touched[f] = got.touch; cut++; }
  failed.sort((a, b) => a - b);
  const letters: Series[] = own.map(() => ({ frames: [], x0: [], x1: [], y0: [], y1: [], opacity: [], how: [] }));
  for (let f = 0; f < N; f++) {
    const got = solved[f]; if (!got) continue;
    const direct = runs[f]!.length === want ? seen[f]! : null, touching = touched[f]!;
    got.forEach(([a, b], i) => { const s = letters[i]!, d = direct?.[i]; s.frames.push(line.first + f); s.x0.push(d ? d.x0 : a + off[i]!.l); s.x1.push(d ? d.x1 : b + off[i]!.r); s.y0.push(d ? d.y0 : off[i]!.y0); s.y1.push(d ? d.y1 : off[i]!.y1); s.opacity.push(1); s.how!.push(touching[i] ? "cut" : undefined); });
  }
  if (failed.length > N * 0.25 || H < 6) return null;
  return { letters, want, lean: LEANS[lean]!, alone: full.length, cut, failed };
}
