import type { PxBox } from "./extract";

export interface Item extends PxBox { color: readonly [number, number, number]; strength: number; area: number; kind: string; marks: number; shape?: Uint8Array; /** The marks of a word in order, each as its own shape. */ letters?: readonly Uint8Array[]; /** Many like marks taken as one. */ field?: boolean; /** No edge of its own, as a shadow. */ soft?: boolean; /** Index into the same frame's items. */ parent: number }
export interface Track { frames: number[]; items: Item[]; at: number[]; endsBy: "disappears" | "merges" | "end"; startsBy: "appears" | "splits" | "start"; mergedInto?: Track }

const mid = (b: PxBox) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2] as const, wide = (b: PxBox) => Math.max(1, b.x1 - b.x0), tall = (b: PxBox) => Math.max(1, b.y1 - b.y0);
export const inside = (a: PxBox, b: PxBox) => (Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0))) / (wide(a) * tall(a));
const shapeGap = (a: Uint8Array, b: Uint8Array) => { let s = 0; for (let k = 0; k < 16; k++) s += Math.abs(a[k]! - b[k]!); return s / 255 / 16; };
/** How unlike two words are, mark by mark, with marks that came or went counted as half unlike. */
export function spelling(a: readonly Uint8Array[], b: readonly Uint8Array[]): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j * 0.5);
  for (let i = 1; i <= a.length; i++) { const next = [i * 0.5]; for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j - 1]! + shapeGap(a[i - 1]!, b[j - 1]!), row[j]! + 0.5, next[j - 1]! + 0.5)); row = next; }
  return row[b.length]! / Math.max(1, a.length, b.length);
}
/** How unlike two looks are, whatever their size: 0 for the same, about 1 for unrelated. */
export function unlike(a: Item, b: Item): number {
  const color = Math.max(...a.color.map((c, k) => Math.abs(c - b.color[k]!))) / 255; let shape = 0.15;
  if (a.shape && b.shape) shape = shapeGap(a.shape, b.shape); else if (a.letters && b.letters) shape = spelling(a.letters, b.letters);
  return color * 1.1 + shape * 1.4 + (a.kind === b.kind ? 0 : 0.15) + Math.min(0.5, Math.abs(a.marks - b.marks) / Math.max(a.marks, b.marks) / 2);
}

/** Joins boxes over time, one to one, by place, size and look. A part may go missing for up to `gap` frames. */
export function track(frames: readonly (readonly Item[])[], first: number, gap = 2, far = 2.1): Track[] {
  const done: Track[] = []; let live: Track[] = [];
  frames.forEach((items, i) => {
    const f = first + i, taken = new Array<Track | undefined>(items.length), pairs: { t: Track; k: number; cost: number }[] = [];
    for (const t of live) {
      const L = t.items.at(-1)!, P = t.items.at(-2), dt = f - t.frames.at(-1)!, step = P ? dt / (t.frames.at(-1)! - t.frames.at(-2)!) : 0, go = (k: keyof PxBox) => L[k] + (P ? (L[k] - P[k]) * step * 0.8 : 0), [px, py] = [(go("x0") + go("x1")) / 2, (go("y0") + go("y1")) / 2], [lx, ly] = mid(L);
      items.forEach((it, k) => {
        const [x, y] = mid(it), reach = 6 + 0.5 * (Math.min(wide(L), wide(it)) + Math.min(tall(L), tall(it))), d = Math.min(Math.hypot(x - px, y - py), Math.hypot(x - lx, y - ly)) / reach;
        // An edge that stays put counts as staying: a bar that grows to one side is still the same bar.
        const edge = Math.min(Math.abs(it.x0 - L.x0), Math.abs(it.x1 - L.x1)) + Math.min(Math.abs(it.y0 - L.y0), Math.abs(it.y1 - L.y1)), size = Math.abs(Math.log(wide(it) / wide(L))) + Math.abs(Math.log(tall(it) / tall(L)));
        const cost = Math.min(d, 0.25 + edge / 8) * 0.5 + size * 0.55 + unlike(L, it) + (dt - 1) * 0.1;
        if (cost < far) pairs.push({ t, k, cost });
      });
    }
    pairs.sort((a, b) => a.cost - b.cost); const used = new Set<Track>();
    for (const p of pairs) if (!taken[p.k] && !used.has(p.t)) { taken[p.k] = p.t; used.add(p.t); }
    // Words that push each other can trade sizes within a frame. In a row or a column they keep their order, so that decides who is who.
    const words = live.filter((t) => t.frames.at(-1) === f - 1 && t.items.at(-1)!.kind === "text").map((t) => ({ t, b: t.items.at(-1)! })), now = items.flatMap((b, k) => (b.kind === "text" ? [{ k, b }] : []));
    for (const [lo, hi, from, to] of [["x0", "x1", "y0", "y1"], ["y0", "y1", "x0", "x1"]] as const) {
      const pair = <T extends { b: PxBox }>(all: T[]) => { if (all.length !== 2) return; const [p, q] = [...all].sort((m, n) => m.b[lo] - n.b[lo]) as [T, T], over = Math.min(p.b[to], q.b[to]) - Math.max(p.b[from], q.b[from]); return p.b[hi] <= q.b[lo] + 2 && over > 0.8 * Math.max(p.b[to] - p.b[from], q.b[to] - q.b[from]) ? ([p, q] as const) : undefined; };
      const was = pair(words), is = pair(now); if (!was || !is) continue;
      const crossed = taken[is[0].k] === was[1].t || taken[is[1].k] === was[0].t; if (!crossed) continue;
      // Unless the words themselves say they changed places.
      if (unlike(was[0].b, is[1].b) + unlike(was[1].b, is[0].b) + 0.15 < unlike(was[0].b, is[0].b) + unlike(was[1].b, is[1].b)) continue;
      for (const n of [0, 1] as const) { const old = taken[is[n].k]; if (old) used.delete(old); }
      for (const n of [0, 1] as const) { taken.forEach((t, k) => { if (t === was[n].t) taken[k] = undefined; }); taken[is[n].k] = was[n].t; used.add(was[n].t); }
    }
    const next: Track[] = [];
    for (const t of live) if (used.has(t)) next.push(t); else if (f - t.frames.at(-1)! > gap) done.push(t); else next.push(t);
    items.forEach((it, k) => {
      let t = taken[k];
      if (!t) { const from = i ? live.find((o) => o.frames.at(-1)! < f && f - o.frames.at(-1)! <= gap + 1 && o.items.at(-1)!.kind !== "surface" && inside(it, o.items.at(-1)!) > 0.7) ?? next.find((o) => o.items.at(-1)!.kind !== "surface" && o.frames.at(-1) === f - 1 && inside(it, o.items.at(-1)!) > 0.7) : undefined; t = { frames: [], items: [], at: [], endsBy: "end", startsBy: i ? (from ? "splits" : "appears") : "start" }; next.push(t); }
      t.frames.push(f); t.items.push(it); t.at.push(k);
    });
    live = next;
  });
  const last = first + frames.length - 1, all = [...done, ...live];
  for (const t of all) { const f = t.frames.at(-1)!; if (f >= last) continue; t.endsBy = "disappears"; const box = t.items.at(-1)!, into = all.find((o) => { if (o === t || o.items[0]!.kind === "surface") return false; const k = o.frames.indexOf(f + 1); return k >= 0 && inside(box, o.items[k]!) > 0.8 && o.items[k]!.area > box.area * 1.1 && unlike(o.items[k]!, box) < 0.8; }); if (into) { t.endsBy = "merges"; t.mergedInto = into; } }
  return all.sort((a, b) => a.frames[0]! - b.frames[0]! || a.items[0]!.y0 - b.items[0]!.y0 || a.items[0]!.x0 - b.items[0]!.x0);
}
