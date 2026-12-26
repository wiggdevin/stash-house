import { boxAt, gap, pathOf, withinLimits, type Path } from "./boxes";
import { inPlace } from "./energy";
import type { BoxLimits, BoxSample, Roi } from "./manifest";

/**
 * Finds which part of our page is which measured part, from their boxes over time alone. It is far more forgiving than the
 * score: a part 10% off or 300 ms late still pairs, so that the score can say so. It never decides whether a part is right.
 */
/** Mean distance over which two paths are not the same part. Five times what the score allows. */
export const FAR = 0.15;
/** Two parts whose fit is this close cannot be told apart by it. */
const CLOSE = 0.005;
/** What a time costs at which only one of the two shows. */
const ABSENT = 0.3;
const SHIFTS = [0, 100, -100, 200, -200, 300, -300, 500, -500];

export interface Wanted { key: string; boxes: readonly BoxSample[]; limits?: BoxLimits }
export interface Fit { key: string; id: string | null; /** Mean distance between the two paths, as a share of the frame. */ cost: number; /** Other parts that fit as well. */ also: string[] }

interface Ready { all: readonly BoxSample[]; at: readonly BoxSample[]; path: Path; limits: BoxLimits }
const ready = (w: Wanted, frameMs: number): Ready => { const all = withinLimits(w.boxes, w.limits), step = Math.max(1, Math.ceil(all.length / 40)); return { all, at: all.filter((_, i) => i % step === 0 || i === all.length - 1), path: pathOf(all, frameMs), limits: w.limits ?? {} }; };
const clip = (b: BoxSample, w?: Roi) => (w ? withinLimits([b], { window: w })[0] ?? null : b);
/** How badly a part of the render fits one of the reference: 0 is the same path, over \`FAR\` is another part. */
function fit(r: Ready, got: readonly BoxSample[], frameMs: number): number {
  if (!r.at.length || !got.length) return 1; const path = pathOf(got, frameMs); let best = 1;
  for (const shift of SHIFTS) {
    let sum = 0; for (const b of r.at) { const g = boxAt(path, b.t + shift), c = g && clip(g, r.limits.window); sum += c ? Math.min(ABSENT, gap(b, c)) : ABSENT; }
    // A part that also shows when the measured one is known to be gone fits less well than one that does not.
    let more = 0; const step = Math.max(1, Math.ceil(got.length / 40)); for (let i = 0; i < got.length; i += step) { const g = got[i]!, t = g.t - shift; if (!boxAt(r.path, t) && !r.limits.unread?.some((u) => t >= u.startMs && t <= u.endMs) && clip(g, r.limits.window)) more += ABSENT / 2; }
    best = Math.min(best, (sum + more) / r.at.length + (Math.abs(shift) / 100) * 0.01); if (best < 0.02) break;
  }
  return best;
}

/** Cheapest one to one choice: each row gets a column, and no column is used twice. Needs at least as many columns as rows. */
function cheapest(cost: readonly (readonly number[])[]): number[] {
  const n = cost.length, m = cost[0]?.length ?? 0, u = new Float64Array(n + 1), v = new Float64Array(m + 1), row = new Int32Array(m + 1), way = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    row[0] = i; let j0 = 0; const least = new Float64Array(m + 1).fill(Infinity), used = new Uint8Array(m + 1);
    do {
      used[j0] = 1; const i0 = row[j0]!; let step = Infinity, j1 = 0;
      for (let j = 1; j <= m; j++) if (!used[j]) { const c = cost[i0 - 1]![j - 1]! - u[i0]! - v[j]!; if (c < least[j]!) { least[j] = c; way[j] = j0; } if (least[j]! < step) { step = least[j]!; j1 = j; } }
      for (let j = 0; j <= m; j++) if (used[j]) { u[row[j]!]! += step; v[j]! -= step; } else least[j]! -= step;
      j0 = j1;
    } while (row[j0]);
    do { const j1 = way[j0]!; row[j0] = row[j1]!; j0 = j1; } while (j0);
  }
  const out = new Array<number>(n).fill(-1); for (let j = 1; j <= m; j++) if (row[j]) out[row[j]! - 1] = j - 1; return out;
}

/** How a part made of several of the page's parts is called. */
export const TOGETHER = " + ";
/**
 * A measured part may be drawn by several parts of the page, as a line by its words. For each measured part that no single one
 * follows this puts together those that stay inside it. If one of them is missing or strays, the box they make is wrong, and
 * the score says so.
 */
export function gather(wanted: readonly Wanted[], got: Readonly<Record<string, readonly BoxSample[]>>, frameMs: number): Record<string, BoxSample[]> {
  const out: Record<string, BoxSample[]> = {}, paths = Object.entries(got).filter(([, v]) => v.length).map(([id, v]) => ({ id, v, path: pathOf(v, frameMs) }));
  for (const w of wanted) {
    const r = ready(w, frameMs); if (!r.at.length) continue; const single = Math.min(1, ...paths.map((p) => fit(r, p.v, frameMs))); if (inPlace(single)) continue;
    const parts = paths.filter(({ path }) => { let on = 0, inside = 0; for (const b of r.at) { const g = boxAt(path, b.t); if (!g) continue; on++; if (g.x >= b.x - 0.02 && g.y >= b.y - 0.02 && g.x + g.w <= b.x + b.w + 0.02 && g.y + g.h <= b.y + b.h + 0.02) inside++; } return on > 0 && inside >= on * 0.8; }); if (parts.length < 2 || parts.length > 40) continue;
    parts.sort((a, b) => a.v[0]!.y + a.v[0]!.h / 2 - b.v[0]!.y - b.v[0]!.h / 2 > 0.02 ? 1 : b.v[0]!.y + b.v[0]!.h / 2 - a.v[0]!.y - a.v[0]!.h / 2 > 0.02 ? -1 : a.v[0]!.x - b.v[0]!.x);
    const by = new Map<number, BoxSample>(); for (const { v } of parts) for (const b of v) { const h = by.get(b.t); if (!h) { by.set(b.t, { ...b }); continue; } const x = Math.min(h.x, b.x), y = Math.min(h.y, b.y); by.set(b.t, { t: b.t, x, y, w: Math.max(h.x + h.w, b.x + b.w) - x, h: Math.max(h.y + h.h, b.y + b.h) - y, opacity: Math.max(h.opacity ?? 1, b.opacity ?? 1) }); }
    const all = [...by.values()].sort((a, b) => a.t - b.t); if (fit(r, all, frameMs) < 0.5 * single) out[parts.map((p) => p.id).join(TOGETHER)] = all;
  }
  return out;
}

export interface PairInput { wanted: readonly Wanted[]; got: Readonly<Record<string, readonly BoxSample[]>>; frameMs: number }
/** One part of the page for each measured part, or none. */
export function pairParts({ wanted, got, frameMs }: PairInput): Fit[] {
  const ids = Object.keys(got).filter((id) => got[id]!.length); if (!wanted.length) return [];
  const all = wanted.map((w) => ready(w, frameMs)), raw = all.map((r) => ids.map((id) => fit(r, got[id]!, frameMs)));
  type Costs = readonly (readonly number[])[]; const cost: Costs = raw.map((r) => [...r.map((c) => (c > FAR ? 10 : c)), ...wanted.map(() => FAR + 0.01)]);
  // A group and one of its members are the same marks, and they can only stand for one measured part. Whichever of the two costs less to do without goes.
  const members = (j: number) => ids[j]!.split(TOGETHER), without = (from: Costs, gone: readonly number[]) => { const left = from.map((r) => r.map((c, j) => (gone.includes(j) ? 10 : c))), choice = cheapest(left); return { left, choice, sum: choice.reduce((n, j, i) => n + left[i]![j]!, 0) }; };
  let now = without(cost, []);
  for (;;) {
    const on = now.choice.filter((j) => j < ids.length), j = on.find((x) => members(x).length > 1 && on.some((o) => o !== x && members(o).some((m) => members(x).includes(m)))); if (j === undefined) break;
    const group = without(now.left, [j]), rest = without(now.left, on.filter((o) => o !== j && members(o).some((m) => members(j).includes(m)))); now = rest.sum < group.sum ? rest : group;
  }
  const pick = now.choice;
  const owner = new Map(pick.map((j, i) => [j, i]));
  return wanted.map((w, i) => {
    const j = pick[i]!; if (j >= ids.length) return { key: w.key, id: null, cost: Math.min(1, ...raw[i]!), also: [] };
    const also = ids.filter((id, k) => {
      if (k === j || raw[i]![k]! > raw[i]![j]! + CLOSE || !inPlace(raw[i]![k]!)) return false;
      // Taken by another measured part: only a doubt when the two could be swapped at no cost.
      const o = owner.get(k); return o === undefined || raw[o]![j]! + raw[i]![k]! <= raw[o]![k]! + raw[i]![j]! + CLOSE;
    });
    return { key: w.key, id: ids[j]!, cost: raw[i]![j]!, also };
  });
}
