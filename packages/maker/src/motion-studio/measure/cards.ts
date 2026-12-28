export interface Outline { top: Int16Array; bottom: Int16Array; /** Share of the area between the two edges that is not ground. */ solid: number }
/** Top and bottom edge of whatever stands on the ground, per column, or -1. */
export function outlineOf(px: Uint8Array, w: number, y0: number, y1: number, ground: readonly [number, number, number], least: number): Outline {
  const top = new Int16Array(w).fill(-1), bottom = new Int16Array(w).fill(-1), on = (x: number, y: number) => { const o = (y * w + x) * 3; return Math.max(Math.abs(px[o]! - ground[0]), Math.abs(px[o + 1]! - ground[1]), Math.abs(px[o + 2]! - ground[2])) > 24; };
  let filled = 0, whole = 0; for (let x = 0; x < w; x++) { let a = y0; while (a < y1 && !on(x, a)) a++; let b = y1 - 1; while (b > a && !on(x, b)) b--; if (b - a + 1 >= least) { top[x] = a; bottom[x] = b + 1; for (let y = a; y <= b; y++) if (on(x, y)) filled++; whole += b - a + 1; } }
  return { top, bottom, solid: whole ? filled / whole : 0 };
}
const med = (a: readonly number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!;
export interface CardRun { x0: number; x1: number; y0: number; y1: number; id: number }
export interface RowModel { height: number; aspect: number; x: number; y: number; spacing: number; depth: number }
export interface CardRow { runs: CardRun[][]; ids: number[]; model: RowModel | null; error: number; offset: number[]; window: [number, number]; reason?: string }

/** Splits an outline where top and bottom step together: one card in front of another. A cursor or a picture detail moves only one edge. */
function stepsIn(o: { top: Int16Array; bottom: Int16Array }, step: number): Omit<CardRun, "id">[] {
  const w = o.top.length, smooth = (v: Int16Array) => Int16Array.from(v, (q, x) => { if (q < 0) return -1; const near: number[] = []; for (let k = Math.max(0, x - 4); k <= Math.min(w - 1, x + 4); k++) if (v[k]! >= 0) near.push(v[k]!); return med(near); }), T = smooth(o.top), B = smooth(o.bottom), jump = (v: Int16Array, x: number) => x > 0 && x < w && v[x]! >= 0 && v[x - 1]! >= 0 && Math.abs(v[x]! - v[x - 1]!) > step, out: Omit<CardRun, "id">[] = []; let s = -1;
  for (let x = 0; x <= w; x++) {
    const stop = x === w || T[x]! < 0 || (s >= 0 && x > s && jump(T, x) && [-2, -1, 0, 1, 2].some((d) => jump(B, x + d)));
    if (stop && s >= 0) { if (x - s >= 5) out.push({ x0: s, x1: x, y0: med(Array.from(o.top.slice(s, x)).filter((v) => v >= 0)), y1: med(Array.from(o.bottom.slice(s, x)).filter((v) => v >= 0)) }); s = -1; }
    if (x < w && T[x]! >= 0 && s < 0) s = x;
  }
  return out;
}

const boxAt = (u: number, m: RowModel) => { const s = 1 / (1 + m.depth * Math.abs(u)), w = m.height * m.aspect * s, c = m.x + m.spacing * u * s; return { l: c - w / 2, r: c + w / 2, h: m.height * s }; };
export function cardBox(id: number, offset: number, m: RowModel) { const b = boxAt(id - offset, m); return { x0: b.l, x1: b.r, y0: m.y - b.h / 2, y1: m.y + b.h / 2 }; }
function seenIn(offset: number, m: RowModel, win: readonly [number, number]) {
  const all: { k: number; u: number; l: number; r: number; h: number }[] = []; for (let k = Math.floor(offset) - 3; k <= Math.ceil(offset) + 3; k++) all.push({ k, u: k - offset, ...boxAt(k - offset, m) });
  all.sort((a, b) => Math.abs(a.u) - Math.abs(b.u)); const out = new Map<number, { l: number; r: number; h: number }>(); let L = Infinity, R = -Infinity;
  for (const b of all) { let l = Math.max(b.l, win[0]), r = Math.min(b.r, win[1]); if (L < Infinity) { if (b.u > 0) l = Math.max(l, R); else r = Math.min(r, L); } if (r - l > 0) out.set(b.k, { l, r, h: b.h }); L = Math.min(L, b.l); R = Math.max(R, b.r); }
  return out;
}

/** Cards the model shows in a frame, with how much of each can be seen. */
export const cardsShown = (offset: number, m: RowModel, win: readonly [number, number]) => [...seenIn(offset, m, win)].map(([id, b]) => ({ id, seen: b.r - b.l }));

/** Reads a row of overlapping cards. Null when the outline is not one: fewer than two steps, or cards not level with each other. */
export function readCards(outlines: readonly Outline[], w: number, h: number): CardRow | null {
  // Cards are solid from their top edge to their bottom edge. Large letters show the ground through them, so a row of those is type.
  const solid = outlines.map((o) => o.solid).filter((n) => n > 0);
  if (!solid.length || med(solid) < 0.985) return null;
  const raw = outlines.map((o) => stepsIn(o, Math.max(4, h * 0.012))), counts = raw.map((r) => r.length); if (raw.length < 4 || counts.filter((n) => n >= 2 && n <= 9).length < raw.length * 0.8 || med(counts) < 3) return null;
  // Shapes that all stay where they are may stand in a row, but nothing shows that one covers another.
  if (raw.every((r) => r.length === raw[0]!.length && r.every((x, i) => Math.abs(x.x0 - raw[0]![i]!.x0) <= 2 && Math.abs(x.x1 - raw[0]![i]!.x1) <= 2))) return null;
  const levels = raw.flat().filter((r) => r.x1 - r.x0 > w * 0.02).map((r) => (r.y0 + r.y1) / 2), y = med(levels); if (levels.filter((l) => Math.abs(l - y) < h * 0.015).length < levels.length * 0.85) return null;
  // In a row seen from the front, cards get smaller to either side of the nearest one. Words side by side do not.
  const falls = raw.filter((r) => { const t = r.map((x) => x.y1 - x.y0), top = t.indexOf(Math.max(...t)); return t.every((v, i) => i === top || (i < top ? v <= t[i + 1]! + 3 : v <= t[i - 1]! + 3)); }); if (falls.length < raw.length * 0.85) return null;
  // Same card from frame to frame: the pieces overlap. A new one takes the number next to its neighbour, as the row keeps its order.
  const runs: CardRun[][] = []; let prev: CardRun[] = [];
  for (const r of raw) {
    // A frame with no card in it says nothing. The numbering goes on from the last frame that had some.
    if (!r.length) { runs.push([]); continue; }
    const now = r.map((x) => ({ ...x, id: NaN })), used = new Set<number>(), pairs = now.flatMap((a, i) => prev.map((b) => ({ i, id: b.id, s: (Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) / (Math.max(a.x1, b.x1) - Math.min(a.x0, b.x0)) }))).filter((c) => c.s > 0.2).sort((a, b) => b.s - a.s);
    for (const c of pairs) if (Number.isNaN(now[c.i]!.id) && !used.has(c.id)) { now[c.i]!.id = c.id; used.add(c.id); }
    if (now.every((x) => Number.isNaN(x.id))) now.forEach((x, i) => (x.id = i));
    for (let i = 1; i < now.length; i++) if (Number.isNaN(now[i]!.id)) now[i]!.id = now[i - 1]!.id + 1;
    for (let i = now.length - 2; i >= 0; i--) if (Number.isNaN(now[i]!.id)) now[i]!.id = now[i + 1]!.id - 1;
    runs.push(now); prev = now;
  }
  const ids = [...new Set(runs.flat().map((r) => r.id))].sort((a, b) => a - b), win: [number, number] = [Math.min(...runs.flat().map((r) => r.x0)), Math.max(...runs.flat().map((r) => r.x1))], none = (reason: string): CardRow => ({ runs, ids, model: null, error: Infinity, offset: [], window: win, reason });
  // Starting values from the frame at rest whose tallest card is tallest: its own size and place, then its neighbours'.
  let height = 0; for (const r of runs.flat()) height = Math.max(height, r.y1 - r.y0);
  const calm = runs.flatMap((r) => (r.length ? [r] : [])).map((r) => ({ r, tall: r.reduce((a, b) => (b.y1 - b.y0 > a.y1 - a.y0 ? b : a)) })).filter(({ tall }) => tall.y1 - tall.y0 >= height - 2).sort((a, b) => (b.tall.x1 - b.tall.x0) - (a.tall.x1 - a.tall.x0)), seat = calm[Math.floor(calm.length / 2)]; if (!seat) return none("no frame shows a card whole");
  const T = seat.tall, i = seat.r.indexOf(T), side = [seat.r[i - 1], seat.r[i + 1]].filter((r): r is CardRun => !!r); if (!side.length) return none("no neighbour is seen beside the front card");
  const H0 = T.y1 - T.y0, aspect = (T.x1 - T.x0) / H0, x = (T.x0 + T.x1) / 2, depth = Math.max(0.01, med(side.map((r) => H0 / (r.y1 - r.y0) - 1))), spacing = med(side.map((r) => { const wide = aspect * (r.y1 - r.y0), c = r.x0 > T.x0 ? Math.min(win[1], r.x1) - wide / 2 : Math.max(win[0], r.x0) + wide / 2; return Math.abs(c - x) * (1 + depth); }));
  let m: RowModel = { height: H0, aspect, x, y, spacing, depth };
  // One missed step must not outweigh the rest of its frame.
  const most = (w * 0.05) ** 2, miss = (f: number, u: number, m: RowModel) => { const v = seenIn(u, m, win); let e = 0, n = 0; for (const r of runs[f]!) { const s = v.get(r.id); n += 3; if (!s) { e += 3 * most; continue; } e += Math.min(most, (s.l - r.x0) ** 2) + Math.min(most, (s.r - r.x1) ** 2) + Math.min(most, (s.h - (r.y1 - r.y0)) ** 2); } return e / Math.max(1, n); };
  const solve = (m: RowModel, near?: number[]) => runs.map((_, f) => { let best = Infinity, at = 0; const lo = near ? near[f]! - 0.05 : ids[0]! - 0.5, hi = near ? near[f]! + 0.05 : ids.at(-1)! + 0.5, st = near ? 0.002 : 0.01; for (let u = lo; u <= hi; u += st) { const e = miss(f, u, m); if (e < best) { best = e; at = u; } } return at; }).map((u, f, all) => { if (runs[f]!.length) return u; const near = [...runs.keys()].filter((k) => runs[k]!.length).sort((a, b) => Math.abs(a - f) - Math.abs(b - f))[0]; return near === undefined ? u : all[near]!; });
  let U = solve(m); const total = (m: RowModel) => U.reduce((s, u, f) => s + miss(f, u, m), 0) / U.length;
  for (let it = 0; it < 4; it++) { U = solve(m, U); let now = total(m); for (const size of [1, 0.3, 0.1]) for (const [k, d] of [["height", 1], ["aspect", 0.004], ["x", 1], ["spacing", 2], ["depth", 0.004]] as const) for (const g of [1, -1]) for (let n = 0; n < 200; n++) { const q = { ...m, [k]: m[k] + g * d * size }, e = total(q); if (e < now - 1e-6) { m = q; now = e; } else break; } }
  U = solve(m, U); const error = Math.sqrt(total(m)) / w; if (error > 0.04) return null;
  return { runs, ids, model: error <= 0.01 ? m : null, error, offset: U, window: win, ...(error <= 0.01 ? {} : { reason: `one moving offset misses by ${(error * 100).toFixed(1)}% of the frame` }) };
}
