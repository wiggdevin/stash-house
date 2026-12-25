import type { Survey } from "./survey";
import type { Unmeasured } from "./types";

/** What a listed part does, in shares of the frame: where it is in each frame, and whether it moves, comes or goes there. */
export interface Explainer { id: string; first: number; boxes: readonly (readonly [number, number, number, number] | null)[]; active: Uint8Array; /** Everything inside it may change at any time: a field of dots, a moving picture. */ alive: boolean }
/** Change in one 8 px block, summed over its pixels, that counts. Above what re-encoding a still picture leaves. */
const BLOCK = 100, PEAK = 250, TOTAL = 600, MOST = 12;

interface Group { part: string; from: number; to: number; x0: number; y0: number; x1: number; y1: number; last: [number, number, number, number]; peak: number; total: number }
const touch = (a: readonly [number, number, number, number], b: readonly [number, number, number, number], by: number) => a[0] - by < b[2] && a[2] + by > b[0] && a[1] - by < b[3] && a[3] + by > b[1];

/**
 * Change in the picture that nothing in the measurement accounts for: not a part that moves, comes or goes, not a moving
 * picture, not a move of the whole view. Said out loud, with its time and place, instead of being left for the maker to miss.
 */
export function unexplained(s: Survey, span: { first: number; last: number }, frameMs: number, parts: readonly Explainer[], free: (f: number) => boolean, t: (f: number) => number): Unmeasured[] {
  const { cols, rows } = s, gap = Math.max(1, Math.round(150 / Math.max(1, frameMs))), groups: Group[] = [];
  const cover = (a: number, b: number) => {
    // 0 not covered, -1 accounted for, otherwise the number of the smallest resting part there.
    const on = new Int32Array(cols * rows), size = new Float64Array(cols * rows).fill(Infinity);
    parts.forEach((p, n) => {
      for (let f = a - 1; f <= b + 1; f++) {
        const box = p.boxes[f - p.first]; if (!box) continue; let busy = p.alive; for (let k = Math.max(a, f - 1); !busy && k <= Math.min(b, f + 1); k++) busy = !!p.active[k - p.first]; const area = (box[2] - box[0]) * (box[3] - box[1]);
        const x0 = Math.max(0, Math.floor(box[0] * cols - 1)), x1 = Math.min(cols, Math.ceil(box[2] * cols + 1)), y0 = Math.max(0, Math.floor(box[1] * rows - 1)), y1 = Math.min(rows, Math.ceil(box[3] * rows + 1));
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const q = y * cols + x; if (busy) on[q] = -1; else if (on[q] !== -1 && area < size[q]!) { on[q] = n + 1; size[q] = area; } }
      }
    });
    return on;
  };
  // Inside a listed part that rests, an edge may still creep by less than a pixel. Only what such a creep cannot make counts there.
  const read = (all: Uint16Array, fresh: Uint16Array, a: number, b: number, into: Group[]) => {
    let any = false; for (const v of all) if (v >= BLOCK) { any = true; break; } if (!any) return;
    const on = cover(a, b), map = all.map((v, q) => (on[q]! > 0 ? fresh[q]! : v)), seen = new Uint8Array(map.length);
    for (let start = 0; start < map.length; start++) {
      if (seen[start] || map[start]! < BLOCK || on[start] === -1) continue; const who = on[start]!, stack = [start]; seen[start] = 1; let x0 = cols, y0 = rows, x1 = 0, y1 = 0, sum = 0;
      while (stack.length) { const q = stack.pop()!, x = q % cols, y = (q - x) / cols; x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); sum += map[q]!; for (let v = Math.max(0, y - 2); v <= Math.min(rows - 1, y + 2); v++) for (let u = Math.max(0, x - 2); u <= Math.min(cols - 1, x + 2); u++) { const r = v * cols + u; if (!seen[r] && map[r]! >= BLOCK && on[r] === who) { seen[r] = 1; stack.push(r); } } }
      const box: [number, number, number, number] = [x0, y0, x1, y1], part = who ? parts[who - 1]!.id : "", old = into.find((g) => g.part === part && a - g.to <= gap && (part || touch(g.last, box, 2)));
      if (old) { old.to = b; old.last = box; old.x0 = Math.min(old.x0, x0); old.y0 = Math.min(old.y0, y0); old.x1 = Math.max(old.x1, x1); old.y1 = Math.max(old.y1, y1); old.peak = Math.max(old.peak, sum); old.total += sum; } else into.push({ part, from: a, to: b, x0, y0, x1, y1, last: box, peak: sum, total: sum });
    }
  };
  for (let f = span.first + 1; f <= span.last; f++) if (!free(f)) read(s.change[f]!, s.fresh[f]!, f, f, groups);
  // The two edges of one moving thing change apart from each other. The same time and nearly the same place is one thing.
  const join = (all: Group[]) => { for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) { const a = all[i]!, b = all[j]!, both = Math.min(a.to, b.to) - Math.max(a.from, b.from) + 1; if (a.part !== b.part || both < Math.min(a.to - a.from + 1, b.to - b.from + 1) * 0.5 || !touch([a.x0, a.y0, a.x1, a.y1], [b.x0, b.y0, b.x1, b.y1], cols * 0.05)) continue; a.from = Math.min(a.from, b.from); a.to = Math.max(a.to, b.to); a.x0 = Math.min(a.x0, b.x0); a.y0 = Math.min(a.y0, b.y0); a.x1 = Math.max(a.x1, b.x1); a.y1 = Math.max(a.y1, b.y1); a.peak = Math.max(a.peak, b.peak); a.total += b.total; all.splice(j, 1); i = -1; break; } return all; };
  const fast = join(groups).filter((g) => g.peak >= PEAK && g.total >= TOTAL), slow: Group[] = [];
  // A slow fade never changes enough from one frame to the next. Frames a quarter of a second apart show it.
  for (const m of s.slow) { if (m.from < span.first || m.to > span.last) continue; let skip = false; for (let f = m.from + 1; f <= m.to; f++) skip ||= free(f); if (!skip) read(m.map, m.fresh, m.from + 1, m.to, slow); }
  const late = join(slow).filter((g) => g.peak >= PEAK * 2 && !fast.some((q) => q.from - gap <= g.to && q.to + gap >= g.from && touch([q.x0, q.y0, q.x1, q.y1], [g.x0, g.y0, g.x1, g.y1], 2)));
  const all = [...fast, ...late].sort((a, b) => b.total - a.total), share = (g: Pick<Group, "x0" | "y0" | "x1" | "y1">) => { const r = (n: number) => Math.round(Math.min(1, n) * 1e4) / 1e4; return { x: r(g.x0 / cols), y: r(g.y0 / rows), w: r((g.x1 - g.x0) / cols), h: r((g.y1 - g.y0) / rows) }; };
  const out = all.slice(0, MOST).map((g): Unmeasured => ({ what: g.part ? `a change inside ${g.part} while its box rests` : "a change that no listed part explains", reason: g.part ? "its colour, or what is on it, changes; only boxes and opacity are followed" : "something moves, comes or goes here that was not followed; look at these frames", startMs: t(g.from - 1), endMs: t(g.to), box: share(g) }));
  const rest = all.slice(MOST); if (rest.length) out.push({ what: `${rest.length} smaller changes that no listed part explains`, reason: `only the ${MOST} largest are listed one by one`, startMs: t(Math.min(...rest.map((g) => g.from)) - 1), endMs: t(Math.max(...rest.map((g) => g.to))), box: share({ x0: Math.min(...rest.map((g) => g.x0)), y0: Math.min(...rest.map((g) => g.y0)), x1: Math.max(...rest.map((g) => g.x1)), y1: Math.max(...rest.map((g) => g.y1)) }) });
  return out;
}

export interface PanSpan { from: number; to: number; dx: number; dy: number; zoom: number }
/** Moves of the whole view, read from the parts: nearly all of them, spread over the frame, share one shift or zoom. One thing that moves alone is never a camera. */
export function panOf(parts: readonly { first: number; boxes: readonly (readonly [number, number, number, number] | null)[] }[], span: { first: number; last: number }, frameMs: number): PanSpan[] {
  const step = Math.max(2, Math.round(250 / Math.max(1, frameMs))), out: PanSpan[] = [], mid = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1]!, clear = (b: readonly [number, number, number, number]) => b[0] > 0.004 && b[1] > 0.004 && b[2] < 0.996 && b[3] < 0.996;
  for (let a = span.first; a + step <= span.last; a += step) {
    const b = a + step, both = parts.flatMap((p) => { const A = p.boxes[a - p.first], B = p.boxes[b - p.first]; return A && B && clear(A) && clear(B) ? [{ A, B }] : []; }); if (both.length < 3) continue;
    const c = (q: readonly [number, number, number, number]) => [(q[0] + q[2]) / 2 - 0.5, (q[1] + q[3]) / 2 - 0.5] as const, grow = mid(both.map(({ A, B }) => (B[2] - B[0] + B[3] - B[1]) / Math.max(1e-6, A[2] - A[0] + A[3] - A[1]))), W = Math.max(...both.map(({ A }) => A[2])) - Math.min(...both.map(({ A }) => A[0])), H = Math.max(...both.map(({ A }) => A[3])) - Math.min(...both.map(({ A }) => A[1])); if (W < 0.4 || H < 0.3) continue;
    const fits = (Math.abs(grow - 1) > 0.004 ? [1, grow] : [1]).map((zoom) => { const d = both.map(({ A, B }) => { const p = c(A), q = c(B); return [q[0] - p[0] * zoom, q[1] - p[1] * zoom] as const; }), dx = mid(d.map((v) => v[0])), dy = mid(d.map((v) => v[1])); return { dx, dy, zoom, held: d.filter((v) => Math.hypot(v[0] - dx, v[1] - dy) < 0.004).length }; }).sort((x, y) => y.held - x.held)[0]!;
    if (fits.held < 3 || fits.held < both.length * 0.85 || Math.max(Math.hypot(fits.dx, fits.dy), Math.abs(fits.zoom - 1) * 0.3) < 0.003) continue;
    out.push({ from: a, to: b, dx: fits.dx, dy: fits.dy, zoom: fits.zoom });
  }
  // One window alone is as likely a few parts that happen to move together.
  return out.filter((s) => out.some((o) => o.to === s.from || o.from === s.to));
}
