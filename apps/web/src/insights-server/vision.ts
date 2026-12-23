/**
 * Pure colour and image math for insights. No I/O: input is a small raw RGB frame (rgb24, row-major).
 * Colour distances are measured in OKLab, where Euclidean distance tracks perceived difference.
 */

export const FRAME_SIDE = 64;
export const PALETTE_MAX = 6;
export const VISUAL_DESCRIPTOR_LENGTH = 56;

export type Lab = [number, number, number];

const lin = (c: number) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const LIN = Array.from({ length: 256 }, (_, i) => lin(i));
const gamma = (v: number) => { const c = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055; return Math.round(Math.min(1, Math.max(0, c)) * 255); };

export function rgbToOklab(r: number, g: number, b: number): Lab {
  const R = LIN[r]!, G = LIN[g]!, B = LIN[b]!;
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

export function oklabToHex([L, a, b]: Lab): string {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const r = gamma(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), g = gamma(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), bl = gamma(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s);
  return [r, g, bl].map((v) => v.toString(16).padStart(2, "0")).join("");
}

export function hexToOklab(hex: string): Lab {
  const h = hex.replace(/^#/, "");
  return rgbToOklab(parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16));
}

export const labDistance = (x: Lab, y: Lab) => Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
export const hexDistance = (x: string, y: string) => labDistance(hexToOklab(x), hexToOklab(y));

function labsOf(frame: Uint8Array): Lab[] {
  const out: Lab[] = [];
  for (let i = 0; i + 2 < frame.length; i += 3) out.push(rgbToOklab(frame[i]!, frame[i + 1]!, frame[i + 2]!));
  return out;
}

/** Deterministic k-means in OKLab: farthest-point seeding, fixed iterations, near clusters merged, slivers dropped. */
export function kmeansPalette(frame: Uint8Array, k = PALETTE_MAX): Array<{ hex: string; weight: number }> {
  const px = labsOf(frame);
  if (!px.length) return [];
  const mean = (pts: Lab[]): Lab => { const s: Lab = [0, 0, 0]; for (const p of pts) { s[0] += p[0]; s[1] += p[1]; s[2] += p[2]; } return [s[0] / pts.length, s[1] / pts.length, s[2] / pts.length]; };
  const centers: Lab[] = [mean(px)];
  while (centers.length < k) {
    let best = -1, far = 0;
    for (let i = 0; i < px.length; i++) { const d = Math.min(...centers.map((c) => labDistance(c, px[i]!))); if (d > far) { far = d; best = i; } }
    if (best < 0 || far < 0.02) break;
    centers.push(px[best]!);
  }
  let assign = new Array<number>(px.length).fill(0);
  for (let iter = 0; iter < 12; iter++) {
    assign = px.map((p) => { let bi = 0, bd = Infinity; centers.forEach((c, i) => { const d = labDistance(c, p); if (d < bd) { bd = d; bi = i; } }); return bi; });
    for (let c = 0; c < centers.length; c++) { const pts = px.filter((_, i) => assign[i] === c); if (pts.length) centers[c] = mean(pts); }
  }
  let clusters = centers.map((c, i) => ({ lab: c, n: assign.filter((a) => a === i).length })).filter((c) => c.n > 0);
  // Merge clusters a viewer would not tell apart.
  for (let merged = true; merged;) {
    merged = false;
    outer: for (let i = 0; i < clusters.length; i++) for (let j = i + 1; j < clusters.length; j++) {
      const a = clusters[i]!, b = clusters[j]!;
      if (labDistance(a.lab, b.lab) < 0.05) {
        const n = a.n + b.n;
        clusters[i] = { lab: [0, 1, 2].map((d) => (a.lab[d]! * a.n + b.lab[d]! * b.n) / n) as Lab, n };
        clusters.splice(j, 1); merged = true; break outer;
      }
    }
  }
  clusters = clusters.filter((c) => c.n / px.length >= 0.03).sort((a, b) => b.n - a.n);
  const total = clusters.reduce((s, c) => s + c.n, 0) || 1;
  return clusters.map((c) => ({ hex: oklabToHex(c.lab), weight: Math.round((c.n / total) * 1000) / 1000 }));
}

/** 4x4 grid of mean OKLab plus an 8-bin lightness histogram: 56 numbers describing layout of light and colour. */
export function visualDescriptor(frame: Uint8Array, side = FRAME_SIDE): number[] {
  const px = labsOf(frame), cell = side / 4, grid = new Array<number>(48).fill(0), counts = new Array<number>(16).fill(0), hist = new Array<number>(8).fill(0);
  px.forEach((p, i) => {
    const x = i % side, y = Math.floor(i / side), g = Math.min(3, Math.floor(y / cell)) * 4 + Math.min(3, Math.floor(x / cell));
    grid[g * 3]! += p[0]; grid[g * 3 + 1]! += p[1]; grid[g * 3 + 2]! += p[2]; counts[g]!++;
    hist[Math.min(7, Math.max(0, Math.floor(p[0] * 8)))]!++;
  });
  for (let g = 0; g < 16; g++) for (let d = 0; d < 3; d++) grid[g * 3 + d] = round4(grid[g * 3 + d]! / (counts[g] || 1));
  return [...grid, ...hist.map((h) => round4(h / (px.length || 1)))];
}
const round4 = (v: number) => Math.round(v * 10000) / 10000;

/** 64-bit difference hash (9x8 luminance grid, left-right gradient), as 16 hex characters. */
export function dhash(frame: Uint8Array, side = FRAME_SIDE): string {
  const cols = 9, rows = 8, sums = new Array<number>(cols * rows).fill(0), n = new Array<number>(cols * rows).fill(0);
  for (let i = 0; i * 3 + 2 < frame.length; i++) {
    const x = i % side, y = Math.floor(i / side), c = Math.min(cols - 1, Math.floor((x * cols) / side)), r = Math.min(rows - 1, Math.floor((y * rows) / side));
    sums[r * cols + c]! += 0.299 * frame[i * 3]! + 0.587 * frame[i * 3 + 1]! + 0.114 * frame[i * 3 + 2]!; n[r * cols + c]!++;
  }
  const v = sums.map((s, i) => s / (n[i] || 1));
  let hex = "";
  for (let r = 0; r < rows; r++) {
    let byte = 0;
    for (let c = 0; c < 8; c++) byte = (byte << 1) | (v[r * cols + c]! > v[r * cols + c + 1]! ? 1 : 0);
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

export function hamming(a: string, b: string): number {
  let d = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 2) { let x = parseInt(a.slice(i, i + 2), 16) ^ parseInt(b.slice(i, i + 2), 16); while (x) { d += x & 1; x >>= 1; } }
  return d;
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Descriptor similarity in [0,1]: 1 - normalised Euclidean distance. */
export function descriptorSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i]! - b[i]!) ** 2;
  return Math.max(0, 1 - Math.sqrt(s / a.length) / 0.35);
}

/**
 * Weighted palette closeness in [0,1]: for each colour of `a`, its nearest in `b`, weighted. 1 means same colours.
 * A distance of PALETTE_FAR (OKLab) or more counts as unrelated.
 */
export const PALETTE_FAR = 0.25;
export function paletteSimilarity(a: ReadonlyArray<{ hex: string; weight: number }>, b: ReadonlyArray<{ hex: string; weight: number }>): number {
  return labPaletteSimilarity(labPalette(a), labPalette(b));
}
/** The same closeness for palettes already converted, for comparing many pictures with many. */
export type LabPalette = readonly { lab: Lab; weight: number }[];
export const labPalette = (p: ReadonlyArray<{ hex: string; weight: number }>): LabPalette => p.map(({ hex, weight }) => ({ lab: hexToOklab(hex), weight }));
export function labPaletteSimilarity(a: LabPalette, b: LabPalette): number {
  if (!a.length || !b.length) return 0;
  const wsum = a.reduce((s, p) => s + p.weight, 0) || 1;
  let s = 0;
  for (const p of a) {
    const [L, A, B] = p.lab;
    let d = Infinity; // squared until the nearest is known: labDistance here is four times slower
    for (const { lab: q } of b) d = Math.min(d, (L - q[0]) ** 2 + (A - q[1]) ** 2 + (B - q[2]) ** 2);
    s += p.weight * Math.max(0, 1 - Math.sqrt(d) / PALETTE_FAR);
  }
  return s / wsum;
}

/**
 * How close a palette comes to one target colour: the nearest swatch's OKLab distance, eased by its weight so a
 * dominant near match beats a sliver of the exact colour. Lower is closer; Infinity when nothing is near.
 */
export const NEAR_COLOR_MAX = 0.12;
export function nearColorDistance(target: string, palette: ReadonlyArray<{ hex: string; weight: number }>): number {
  const t = hexToOklab(target);
  let best = Infinity;
  for (const p of palette) {
    const d = labDistance(t, hexToOklab(p.hex));
    if (d > NEAR_COLOR_MAX) continue;
    best = Math.min(best, d + 0.04 * (1 - Math.min(1, p.weight * 2)));
  }
  return best;
}
