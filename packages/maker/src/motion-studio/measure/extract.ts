type Rgb = readonly [number, number, number];
export interface PxBox { x0: number; y0: number; x1: number; y1: number }
/** One connected patch of a frame that is not the colour behind it. Boxes are in working pixels, right and bottom exclusive. */
export interface Blob extends PxBox {
  area: number; color: [number, number, number];
  /** How far it stands out from what is behind it, 0 to 255. Falls while a part fades. */
  strength: number;
  /** Index in the same frame's list of the surface it lies on, or -1 for the ground. */
  parent: number;
  /** A filled area that can carry other parts. */
  surface: boolean;
  /** Coverage on a 4x4 grid stretched over its box, 0 to 255. The same for a letter at any width or height. */
  shape: Uint8Array;
  /** Share of its box with no slope at all. Photos and film are low. Only worked out for large patches, otherwise 1. */
  flat: number;
  /** Mean length of its horizontal runs: how thick a letter's strokes are, even where several have run together. */
  stroke: number;
  /** Weak, and mostly without an edge: a shadow or a glow rather than a thing. */
  soft?: boolean;
}
/** A pixel further than this from the colour behind it, in any channel, may belong to a part. Clears H.264 noise on flat colour. */
export const STANDS_OUT = 14;
/** A flat, hard-edged area may stand out less than that, such as a white card on an off-white ground, and still be a panel. */
export const FAINT = 6;
const LEAST_PX = 6, INSET = 3, MAX_BLOBS = 600, MAX_DEPTH = 3;

export interface Picture { px: Uint8Array; w: number; h: number }
const gapTo = (px: Uint8Array, o: number, c: Rgb) => Math.max(Math.abs(px[o]! - c[0]), Math.abs(px[o + 1]! - c[1]), Math.abs(px[o + 2]! - c[2]));

const flatIn = (px: Uint8Array, w: number, b: PxBox) => { let flat = 0, n = 0; for (let y = b.y0 + 2; y < b.y1 - 2; y += 2) for (let x = b.x0 + 2; x < b.x1 - 2; x += 2) { const o = (y * w + x) * 3; n++; if (Math.abs(px[o + 1]! - px[o - 2]!) <= 1 && Math.abs(px[o + 1]! - px[o + 4]!) <= 1 && Math.abs(px[o + 1]! - px[o + 1 - w * 3]!) <= 1 && Math.abs(px[o + 1]! - px[o + 1 + w * 3]!) <= 1) flat++; } return n ? flat / n : 1; };

/** Marks how far each pixel inside an outline is from its fill. */
function inside(out: Uint8Array, px: Uint8Array, w: number, b: PxBox, L: Int32Array, R: Int32Array, fill: Rgb) {
  for (let y = b.y0 + INSET; y < b.y1 - INSET; y++) {
    // Stay inside the outline of the rows above and below as well, so a rounded corner is not read as content.
    const i = y - b.y0; let l = 0, r = w; for (let k = -INSET; k <= INSET; k++) { l = Math.max(l, L[i + k]!); r = Math.min(r, L[i + k]! < 0 ? 0 : R[i + k]!); }
    for (let x = l + INSET; x < r - INSET; x++) out[y * w + x] = gapTo(px, (y * w + x) * 3, fill);
  }
}
/** True when over a third of a patch's outline fades out instead of ending. */
function isSoft(px: Uint8Array, w: number, h: number, labels: Int32Array, id: number, b: PxBox, strength: number): boolean {
  let soft = 0, n = 0; const step = (x: number, y: number, dx: number, dy: number) => { const X = x + dx * 2, Y = y + dy * 2, u = x - dx, v = y - dy; if (X < 0 || Y < 0 || X >= w || Y >= h || u < 0 || v < 0 || u >= w || v >= h) return; n++; const o = (Y * w + X) * 3; if (gapTo(px, (v * w + u) * 3, [px[o]!, px[o + 1]!, px[o + 2]!]) < strength * 0.4) soft++; };
  for (let y = b.y0; y < b.y1; y++) { let l = -1, r = -1; for (let x = b.x0; x < b.x1; x++) if (labels[y * w + x] === id) { if (l < 0) l = x; r = x; } if (l >= 0) { step(l, y, -1, 0); step(r, y, 1, 0); } }
  for (let x = b.x0; x < b.x1; x++) { let t = -1, e = -1; for (let y = b.y0; y < b.y1; y++) if (labels[y * w + x] === id) { if (t < 0) t = y; e = y; } if (t >= 0) { step(x, t, 0, -1); step(x, e, 0, 1); } }
  return n > 0 && soft > n * 0.35;
}

/** 8-connected patches among the pixels `far` marks. `far` holds each pixel's distance from what is behind it, 0 for none. */
function patches(far: Uint8Array, w: number, h: number, within: PxBox, labels: Int32Array, from: number): { box: PxBox; id: number; area: number; peak: number }[] {
  const out: { box: PxBox; id: number; area: number; peak: number }[] = [], stack: number[] = [];
  for (let sy = within.y0; sy < within.y1; sy++) for (let s = sy * w + within.x0, end = sy * w + within.x1; s < end; s++) {
    if (far[s]! <= STANDS_OUT || labels[s]) continue;
    const id = from + out.length, box = { x0: w, y0: h, x1: 0, y1: 0 }, tally = new Uint32Array(256); let area = 0; labels[s] = id; stack.push(s);
    while (stack.length) {
      const p = stack.pop()!, x = p % w, y = (p - x) / w; area++; tally[far[p]!]!++;
      if (x < box.x0) box.x0 = x; if (x >= box.x1) box.x1 = x + 1; if (y < box.y0) box.y0 = y; if (y >= box.y1) box.y1 = y + 1;
      for (let ny = Math.max(within.y0, y - 1); ny <= y + 1 && ny < within.y1; ny++) for (let nx = Math.max(within.x0, x - 1); nx <= x + 1 && nx < within.x1; nx++) { const q = ny * w + nx; if (!labels[q] && far[q]! > STANDS_OUT) { labels[q] = id; stack.push(q); } }
    }
    // The middle pixel's distance, not the brightest: a dark surface with bright text on it must keep its own outline.
    let peak = 255, over = 0; while (peak > 0 && (over += tally[peak]!) < area * 0.5) peak--;
    out.push({ box, id, area, peak });
  }
  return out;
}

interface Panel { box: PxBox; L: Int32Array; R: Int32Array; fill: [number, number, number]; hull: number }
/** Large areas of one flat colour close to the ground's, with a hard edge most of the way round. A shadow or a shaded ground has no such edge. */
function faintPanels(px: Uint8Array, w: number, h: number, far: Uint8Array, ground: Rgb): Panel[] {
  const least = Math.round(w * h * 0.004), bins = new Map<number, number>(), out: Panel[] = []; let n = 0;
  for (let p = 0, o = 0; p < far.length; p++, o += 3) { const d = far[p]!; if (d <= FAINT || d > STANDS_OUT * 2) continue; n++; const k = (px[o]! >> 2) * 4096 + (px[o + 1]! >> 2) * 64 + (px[o + 2]! >> 2); bins.set(k, (bins.get(k) ?? 0) + 1); }
  if (n < least) return out;
  for (const [key] of [...bins].filter(([, c]) => c >= least * 0.3).sort((a, b) => b[1] - a[1]).slice(0, 4)) {
    const mid: Rgb = [(key >> 12) * 4 + 2, ((key >> 6) & 63) * 4 + 2, (key & 63) * 4 + 2], mask = new Uint8Array(w * h), labels = new Int32Array(w * h);
    for (let p = 0, o = 0; p < mask.length; p++, o += 3) if (far[p]! > FAINT && gapTo(px, o, mid) <= 5) mask[p] = 255;
    for (const f of patches(mask, w, h, { x0: 0, y0: 0, x1: w, y1: h }, labels, 1)) {
      const { box: b } = f, bw = b.x1 - b.x0, bh = b.y1 - b.y0; if (f.area < least * 0.3 || bw * bh < least || Math.min(bw, bh) < 12 || out.some((o) => b.x0 < o.box.x1 && b.x1 > o.box.x0 && b.y0 < o.box.y1 && b.y1 > o.box.y0)) continue;
      const L = new Int32Array(bh).fill(-1), R = new Int32Array(bh).fill(-1), T = new Int32Array(bw).fill(-1), B = new Int32Array(bw).fill(-1), sum = [0, 0, 0]; let hull = 0;
      for (let y = b.y0; y < b.y1; y++) { for (let x = b.x0; x < b.x1; x++) if (labels[y * w + x] === f.id) { if (L[y - b.y0]! < 0) L[y - b.y0] = x; R[y - b.y0] = x + 1; if (T[x - b.x0]! < 0) T[x - b.x0] = y; B[x - b.x0] = y + 1; for (let c = 0; c < 3; c++) sum[c]! += px[(y * w + x) * 3 + c]!; } if (L[y - b.y0]! >= 0) hull += R[y - b.y0]! - L[y - b.y0]!; }
      if (f.area < hull * 0.3 || hull < bw * bh * 0.55) continue;
      const fill = sum.map((s) => s / f.area) as [number, number, number]; let hard = 0, seen = 0, open = 0;
      // Three pixels past its edge the colour must have changed at once, and to something like the ground: a flat patch inside a photo is not a panel.
      const look = (x: number, y: number) => { if (x < 0 || y < 0 || x >= w || y >= h) return; const o = (y * w + x) * 3; seen++; if (gapTo(px, o, fill) >= FAINT) hard++; if (gapTo(px, o, ground) <= STANDS_OUT * 3) open++; };
      for (let i = 0; i < bh; i++) if (L[i]! >= 0) { look(L[i]! - 3, b.y0 + i); look(R[i]! + 2, b.y0 + i); } for (let i = 0; i < bw; i++) if (T[i]! >= 0) { look(b.x0 + i, T[i]! - 3); look(b.x0 + i, B[i]! + 2); }
      if (seen < bw + bh || hard < seen * 0.8 || open < seen * 0.6) continue;
      out.push({ box: b, L, R, fill, hull });
    }
  }
  return out;
}

/** Every patch on the ground, and inside each filled surface the patches that lie on it. Nothing is widened to join neighbours. */
export function extractBlobs(pic: Picture, ground: Rgb): { blobs: Blob[]; dropped: number } {
  const { px, w, h } = pic, blobs: Blob[] = []; let dropped = 0;
  const far = new Uint8Array(w * h); for (let p = 0, o = 0; p < far.length; p++, o += 3) far[p] = gapTo(px, o, ground);
  const read = (far: Uint8Array, within: PxBox, parent: number, depth: number, labels: Int32Array) => {
    const found = patches(far, w, h, within, labels, 1).filter((f) => f.area >= LEAST_PX).sort((a, b) => b.area - a.area);
    for (const f of found) {
      if (blobs.length >= MAX_BLOBS) { dropped++; continue; }
      // The box is quoted where the patch reaches a quarter of its own strength, so a fade does not shrink it.
      const cut = Math.max(STANDS_OUT, f.peak * 0.25), b: PxBox = { x0: f.box.x1, y0: f.box.y1, x1: f.box.x0, y1: f.box.y0 }, sum = [0, 0, 0]; let area = 0, strong = 0, stand = 0;
      for (let y = f.box.y0; y < f.box.y1; y++) for (let x = f.box.x0; x < f.box.x1; x++) { const p = y * w + x; if (labels[p] !== f.id || far[p]! <= cut) continue; area++; if (x < b.x0) b.x0 = x; if (x >= b.x1) b.x1 = x + 1; if (y < b.y0) b.y0 = y; if (y >= b.y1) b.y1 = y + 1; if (far[p]! >= f.peak * 0.7) { strong++; stand += far[p]!; for (let c = 0; c < 3; c++) sum[c]! += px[p * 3 + c]!; } }
      if (area < LEAST_PX) continue;
      const bw = b.x1 - b.x0, bh = b.y1 - b.y0, shape = new Uint8Array(16), hit = new Float64Array(16), all = new Float64Array(16);
      let runs = 0; for (let y = b.y0; y < b.y1; y++) for (let x = b.x0, was = false; x < b.x1; x++) { const k = Math.floor(((y - b.y0) * 4) / bh) * 4 + Math.floor(((x - b.x0) * 4) / bw), is = labels[y * w + x] === f.id && far[y * w + x]! > cut; all[k]!++; if (is) { hit[k]!++; if (!was) runs++; } was = is; }
      for (let k = 0; k < 16; k++) shape[k] = all[k] ? Math.round((255 * hit[k]!) / all[k]!) : 128;
      const blob: Blob = { ...b, area, color: sum.map((s) => Math.round(s / Math.max(1, strong))) as Blob["color"], strength: Math.round(stand / Math.max(1, strong)), parent, surface: false, shape, flat: bw * bh < w * h * 0.015 ? 1 : flatIn(px, w, b), stroke: area / Math.max(1, runs) }, index = blobs.push(blob) - 1;
      if (depth === 0 && blob.strength <= 60 && !blob.surface) blob.soft = isSoft(px, w, h, labels, f.id, b, blob.strength);
      if (depth >= MAX_DEPTH || bw * bh < w * h * 0.002 || Math.min(bw, bh) < 12) continue;
      // Its outline: from the first to the last of its pixels in each row. Solid enough, and one colour leads: a surface.
      const L = new Int32Array(bh).fill(-1), R = new Int32Array(bh).fill(-1); let hull = 0;
      for (let y = b.y0; y < b.y1; y++) { for (let x = b.x0; x < b.x1; x++) if (labels[y * w + x] === f.id && far[y * w + x]! > cut) { if (L[y - b.y0]! < 0) L[y - b.y0] = x; R[y - b.y0] = x + 1; } if (L[y - b.y0]! >= 0) hull += R[y - b.y0]! - L[y - b.y0]!; }
      // What lies behind shows through a letter's counters and notches, but hardly through a panel or a button.
      if (area < hull * 0.84 || hull < bw * bh * 0.55) continue;
      const bins = new Map<number, number>(); let top = 0, key = 0;
      for (let y = b.y0; y < b.y1; y++) for (let x = L[y - b.y0]!; x < R[y - b.y0]!; x++) { const o = (y * w + x) * 3, k = (px[o]! >> 4) * 256 + (px[o + 1]! >> 4) * 16 + (px[o + 2]! >> 4), n = (bins.get(k) ?? 0) + 1; bins.set(k, n); if (n > top) { top = n; key = k; } }
      if (top < hull * 0.3) continue;
      const mid: Rgb = [(key >> 8) * 16 + 8, ((key >> 4) & 15) * 16 + 8, (key & 15) * 16 + 8], fillSum = [0, 0, 0]; let fillN = 0;
      for (let y = b.y0; y < b.y1; y++) for (let x = L[y - b.y0]!; x < R[y - b.y0]!; x++) { const o = (y * w + x) * 3; if (gapTo(px, o, mid) <= 12) { fillN++; for (let c = 0; c < 3; c++) fillSum[c]! += px[o + c]!; } }
      const fill = fillSum.map((s) => s / Math.max(1, fillN)) as unknown as Rgb; blob.surface = true; blob.color = fill.map(Math.round) as Blob["color"];
      const inner = new Uint8Array(w * h); inside(inner, px, w, b, L, R, fill);
      read(inner, b, index, depth + 1, new Int32Array(w * h));
    }
  };
  const panels = faintPanels(px, w, h, far, ground), on: number[] = [];
  for (const { box: b, L, R, fill, hull } of panels) {
    const shape = new Uint8Array(16).fill(255), color = fill.map(Math.round) as Blob["color"]; on.push(blobs.push({ ...b, area: hull, color, strength: Math.round(Math.max(...fill.map((c, k) => Math.abs(c - ground[k]!)))), parent: -1, surface: true, shape, flat: 1, stroke: hull / (b.y1 - b.y0) }) - 1);
    // What lies on it is read against its own colour, so it no longer counts as lying on the ground.
    for (let y = b.y0; y < b.y1; y++) { const i = y - b.y0; if (L[i]! >= 0) far.fill(0, y * w + Math.max(0, L[i]! - 2), y * w + Math.min(w, R[i]! + 2)); } for (const y of [b.y0 - 2, b.y0 - 1, b.y1, b.y1 + 1]) if (y >= 0 && y < h) far.fill(0, y * w + b.x0, y * w + b.x1);
  }
  read(far, { x0: 0, y0: 0, x1: w, y1: h }, -1, 0, new Int32Array(w * h));
  panels.forEach(({ box: b, L, R, fill }, n) => { const inner = new Uint8Array(w * h); inside(inner, px, w, b, L, R, fill); read(inner, b, on[n]!, 1, new Int32Array(w * h)); });
  return { blobs, dropped };
}

export interface Unit extends PxBox { kind: "surface" | "shape" | "text"; color: Blob["color"]; strength: number; area: number; parent: number; /** Indexes of its patches, left to right. */ blobs: number[]; flat: number; /** Many like marks spread out evenly, such as a grid of dots. */ field?: boolean }
/** So many small solid marks, each with clear space around it, are a field of dots, not letters. */
function dotsIn(blobs: readonly Blob[], w: number): number[] {
  const ids = blobs.flatMap((b, i) => { const bw = b.x1 - b.x0, bh = b.y1 - b.y0; return b.parent < 0 && Math.max(bw, bh) <= w * 0.02 && bw < bh * 2 && bh < bw * 2 && b.area >= bw * bh * 0.6 ? [i] : []; }); if (ids.length < 40) return [];
  const size = ids.map((i) => blobs[i]!.x1 - blobs[i]!.x0).sort((a, b) => a - b)[ids.length >> 1]!, sorted = [...ids].sort((a, b) => blobs[a]!.x0 - blobs[b]!.x0), clear = sorted.filter((i, k) => { const a = blobs[i]!; for (const way of [-1, 1]) for (let j = k + way; j >= 0 && j < sorted.length; j += way) { const b = blobs[sorted[j]!]!; if (Math.abs(b.x0 - a.x0) > size * 3) break; if (Math.max(b.x0 - a.x1, a.x0 - b.x1, b.y0 - a.y1, a.y0 - b.y1) < size * 0.7) return false; } return true; });
  return clear.length >= 40 && clear.length >= ids.length * 0.5 ? ids : [];
}
/** A small label beside large figures is two texts, not one: cut a line where the type changes size across a gap. */
function bySize(ids: number[], blobs: readonly Blob[]): number[][] {
  let end = -Infinity, at = 0, widest = 0; const tall = (part: number[]) => { const h = part.map((i) => blobs[i]!.y1 - blobs[i]!.y0).sort((a, b) => a - b); return h[Math.floor(h.length * 0.8)]!; };
  ids.forEach((id, k) => { const b = blobs[id]!, gap = b.x0 - end; if (k >= 2 && ids.length - k >= 2 && gap > widest) { const l = tall(ids.slice(0, k)), r = tall(ids.slice(k)); if (Math.min(l, r) < 0.72 * Math.max(l, r) && gap > 0.12 * Math.max(l, r)) { widest = gap; at = k; } } end = Math.max(end, b.x1); });
  if (at) return [ids.slice(0, at), ids.slice(at)];
  // One word squeezing another aside keeps the same height, but its strokes grow thicker as the other's grow thin.
  const mid = (part: number[]) => { const v = part.map((i) => blobs[i]!.stroke).sort((a, b) => a - b); return v[v.length >> 1]!; }; let most = 2.2;
  if (ids.length >= 4) for (let k = 1; k < ids.length; k++) { const l = mid(ids.slice(0, k)), q = mid(ids.slice(k)), thick = Math.max(l, q), ratio = thick / Math.max(1, Math.min(l, q)), thin = l < q ? ids.slice(0, k) : ids.slice(k); if (ratio > most && thick >= 8 && thin.every((i) => blobs[i]!.stroke < thick * 0.6 && blobs[i]!.y1 - blobs[i]!.y0 > tall(ids) * 0.7)) { most = ratio; at = k; } }
  return at ? [ids.slice(0, at), ids.slice(at)] : [ids];
}
/** Puts the letters of a line together: neighbours on one surface, of like height, level with each other and close for their size. */
export function groupUnits(blobs: readonly Blob[], w: number, ground: readonly number[] = [0, 0, 0]): { units: Unit[]; unitOf: number[] } {
  const units: Unit[] = [], unitOf = new Array<number>(blobs.length).fill(-1), carries = new Set(blobs.map((b) => b.parent)), root = blobs.map((_, i) => i), find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i]!)));
  // A letter's counter shows what is behind it. Only a run of three or more such marks is taken for letters; one alone may be a button.
  const letterLike = (i: number) => { const kids = blobs.filter((k) => k.parent === i), base = blobs[i]!.parent < 0 ? ground : blobs[blobs[i]!.parent]!.color; const off = (c: readonly number[]) => Math.max(...c.map((v, n) => Math.abs(v - base[n]!)));
    // A counter only a few pixels thin is blurred with the letter around it, so it may be further from what lies behind.
    return kids.length <= 2 && kids.every((k) => { const thin = Math.min(k.x1 - k.x0, k.y1 - k.y0); return thin <= 2 || off(k.color) < (thin <= w * 0.014 ? Math.max(26, off(blobs[i]!.color) * 0.5) : 26); }); };
  const dots = dotsIn(blobs, w), dotted = new Set(dots), small = blobs.map((b, i) => ({ b, i })).filter(({ b, i }) => !dotted.has(i) && (!(b.surface && carries.has(i)) || letterLike(i)) && b.x1 - b.x0 < w * 0.5).sort((p, q) => p.b.x0 - q.b.x0);
  const level = (a: PxBox, b: PxBox) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  // Three or more flat marks side by side are a squashed line of their own, not the dots or accents of a taller one.
  const rowed = new Set<number>(); { const run = blobs.map((b, i) => ({ b, i })).filter(({ b, i }) => !dotted.has(i) && b.x1 - b.x0 < w * 0.5 && blobs.filter((k) => k.parent === i).length <= 2), next = (a: PxBox & { parent: number }) => run.filter(({ b }) => b.x0 > a.x0 && a.x1 - b.x0 < 0.3 * Math.min(a.x1 - a.x0, b.x1 - b.x0) && b.parent === a.parent && Math.min(b.y1 - b.y0, a.y1 - a.y0) > 0.5 * Math.max(b.y1 - b.y0, a.y1 - a.y0) && level(a, b) >= 0.5 * Math.min(a.y1 - a.y0, b.y1 - b.y0) && b.x0 - a.x1 <= Math.max(0.7 * (a.y1 - a.y0), 0.5 * Math.min(a.x1 - a.x0, b.x1 - b.x0))).sort((p, q) => p.b.x0 - q.b.x0)[0];
    for (const a of run) { const b = next(a.b), c = b && next(b.b); if (b && c) for (const m of [a, b, c]) rowed.add(m.i); } }
  // Beside a squashed line, a mark no taller than the line belongs to it, even when it also lies under a large letter.
  const inRow = (i: number, tall: number) => rowed.has(i) || [...rowed].some((r) => { const a = blobs[i]!, b = blobs[r]!; return r !== i && b.parent === a.parent && b.y1 - b.y0 < 0.4 * tall && level(a, b) >= 0.8 * (a.y1 - a.y0) && Math.max(a.x0 - b.x1, b.x0 - a.x1) <= 0.5 * Math.max(a.x1 - a.x0, b.x1 - b.x0); });
  for (let i = 0; i < small.length; i++) for (let j = i + 1; j < small.length; j++) {
    const a = small[i]!.b, b = small[j]!.b, ha = a.y1 - a.y0, hb = b.y1 - b.y0, tall = Math.max(ha, hb), gap = b.x0 - a.x1, room = Math.max(0.7 * tall, rowed.has(small[i]!.i) && rowed.has(small[j]!.i) ? 0.3 * Math.min(a.x1 - a.x0, b.x1 - b.x0) : 0); if (a.parent !== b.parent || gap > Math.max(tall, room)) continue;
    const alike = Math.max(...a.color.map((c, k) => Math.abs(c - b.color[k]!))) < 90, stacked = gap < 0 && Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) >= 0.5 * Math.min(a.x1 - a.x0, b.x1 - b.x0);
    // A dot or an accent sits over its own letter; everything else must share most of its height with its neighbour.
    if (alike && (stacked ? Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1) < 0.35 * tall && Math.min(ha, hb) < 0.4 * tall && !inRow(ha < hb ? small[i]!.i : small[j]!.i, tall) : gap <= room && level(a, b) >= 0.5 * Math.min(ha, hb) && Math.min(ha, hb) > 0.12 * tall)) root[find(small[j]!.i)] = find(small[i]!.i);
  }
  for (const i of dots) root[i] = find(dots[0]!);
  const groups = new Map<number, number[]>(); blobs.forEach((_, i) => { const r = find(i); groups.set(r, [...(groups.get(r) ?? []), i]); });
  for (const [r, ids] of [...groups]) if (ids.length === 2 && ids.some((i) => blobs[i]!.surface && carries.has(i))) { groups.delete(r); ids.forEach((i, n) => groups.set(-1 - r * 2 - n, [i])); }
  const lettered = new Set([...groups.values()].filter((ids) => ids.length > 2).flat());
  for (const all of groups.values()) for (const ids of dotted.has(all[0]!) ? [all] : bySize(all.sort((a, b) => blobs[a]!.x0 - blobs[b]!.x0), blobs)) {
    if (lettered.has(blobs[ids[0]!]!.parent)) continue;
    const v = ids.map((i) => blobs[i]!), area = v.reduce((s, b) => s + b.area, 0), one = v.length === 1 ? v[0]! : null, k = units.length;
    for (const i of ids) unitOf[i] = k;
    units.push({ ...(dotted.has(ids[0]!) ? { field: true } : {}), kind: dotted.has(ids[0]!) ? "shape" : one ? (one.surface ? "surface" : "shape") : "text", x0: Math.min(...v.map((b) => b.x0)), y0: Math.min(...v.map((b) => b.y0)), x1: Math.max(...v.map((b) => b.x1)), y1: Math.max(...v.map((b) => b.y1)), color: [0, 1, 2].map((c) => Math.round(v.reduce((s, b) => s + b.color[c]! * b.area, 0) / area)) as Unit["color"], strength: Math.round(v.reduce((s, b) => s + b.strength * b.area, 0) / area), area, parent: v[0]!.parent, blobs: ids, flat: v.reduce((s, b) => s + b.flat * b.area, 0) / area });
  }
  for (const u of units) u.parent = u.parent < 0 ? -1 : unitOf[u.parent]!;
  return { units, unitOf };
}
