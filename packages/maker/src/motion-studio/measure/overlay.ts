import { extractBlobs, groupUnits, type PxBox } from "./extract";
import { inside } from "./track";

const WINDOW = 8, STEADY = 30, MOST = 40_000;
export interface Title extends PxBox { marks: number; color: [number, number, number]; /** Pixels of the letters, sparse. */ at: Uint32Array; first: number; last: number }

/** Finds type that stays put while filmed pictures change behind it: pixels steady at near white or near black, with a hard edge, in a row of marks. */
export class TitleFinder {
  private lo: Uint8Array; private hi: Uint8Array; private sum: Float32Array; private n = 0; private start = 0; private found: Title[] = [];
  constructor(private w: number, private h: number) { this.lo = new Uint8Array(w * h).fill(255); this.hi = new Uint8Array(w * h); this.sum = new Float32Array(w * h * 3); }
  read(f: number, px: Uint8Array) {
    if (!this.n) this.start = f;
    for (let p = 0, o = 0; p < this.lo.length; p++, o += 3) { const l = (px[o]! * 54 + px[o + 1]! * 183 + px[o + 2]! * 19) >> 8; if (l < this.lo[p]!) this.lo[p] = l; if (l > this.hi[p]!) this.hi[p] = l; this.sum[o]! += px[o]!; this.sum[o + 1]! += px[o + 1]!; this.sum[o + 2]! += px[o + 2]!; }
    if (++this.n === WINDOW) this.close(f);
  }
  private close(f: number) {
    const { w, h, lo, hi, sum, n } = this;
    if (n >= 3) // Strict first: a pale wall behind pale type joins its letters together at the looser level.
    for (const [light, level] of [[true, 225], [true, 195], [false, 45]] as const) {
      const mask = new Uint8Array(w * h * 3); let on = 0;
      for (let y = 3; y < h - 3; y++) for (let x = 3; x < w - 3; x++) {
        const p = y * w + x; if (hi[p]! - lo[p]! > STEADY || (light ? lo[p]! < level : hi[p]! > level)) continue;
        // A letter's stroke is narrow: the picture must differ close by.
        const far = (q: number) => (light ? lo[p]! - lo[q]! : hi[q]! - hi[p]!) > 35; let edge = false; for (let k = 3; k <= 9 && !edge; k += 3) edge = (x >= k && far(p - k)) || (x + k < w && far(p + k)); if (!edge) continue;
        mask.fill(255, p * 3, p * 3 + 3); on++;
      }
      if (!on || on > w * h * 0.25) continue;
      const { blobs } = extractBlobs({ px: mask, w, h }, [0, 0, 0]), { units } = groupUnits(blobs.map((b) => ({ ...b, surface: false, parent: -1 })), w);
      for (const u of units) {
        const tall = u.y1 - u.y0, wide = u.x1 - u.x0, marks = u.blobs.filter((i) => blobs[i]!.y1 - blobs[i]!.y0 > tall * 0.4), rows = marks.map((i) => blobs[i]!.y1); if (marks.length < 3 || tall < h * 0.018 || tall > h * 0.35 || wide < w * 0.04 || wide < tall * 1.3 || u.x0 < w * 0.01 || u.x1 > w * 0.99) continue;
        // Letters share a baseline; bright spots in a picture do not.
        const base = [...rows].sort((a, b) => a - b)[rows.length >> 1]!; if (rows.filter((y) => Math.abs(y - base) <= Math.max(2, tall * 0.12)).length < marks.length * 0.65) continue;
        // Take in marks set apart on the same line, such as a logo letter before a name.
        const box = { x0: u.x0, y0: u.y0, x1: u.x1, y1: u.y1 }, loose = blobs.filter((b, i) => !u.blobs.includes(i) && b.y1 - b.y0 > tall * 0.6 && b.y1 - b.y0 < tall * 1.4 && Math.abs(b.y1 - base) <= Math.max(2, tall * 0.15)); let count = marks.length;
        for (let go = true; go;) { go = false; loose.forEach((b, i) => { if (!b || b.x0 - box.x1 > tall * 1.8 || box.x0 - b.x1 > tall * 1.8) return; box.x0 = Math.min(box.x0, b.x0); box.x1 = Math.max(box.x1, b.x1); box.y0 = Math.min(box.y0, b.y0); box.y1 = Math.max(box.y1, b.y1); delete loose[i]; count++; go = true; }); }
        const at: number[] = [], c = [0, 0, 0]; for (let y = box.y0; y < box.y1; y++) for (let x = box.x0; x < box.x1; x++) { const p = y * w + x; if (mask[p * 3] && at.length < MOST) { at.push(p); for (let k = 0; k < 3; k++) c[k]! += sum[p * 3 + k]! / n; } }
        const t: Title = { ...box, marks: count, color: c.map((v) => Math.round(v / Math.max(1, at.length))) as Title["color"], at: Uint32Array.from(at), first: this.start, last: f };
        if (this.found.some((o) => o.last === f && (inside(t, o) > 0.7 || inside(o, t) > 0.7))) continue;
        const same = this.found.find((o) => o.last === this.start - 1 && Math.max(inside(o, t), inside(t, o)) > 0.8 && Math.min(inside(o, t), inside(t, o)) > 0.4 && Math.abs(o.y0 - t.y0) < h * 0.02 && Math.abs(o.y1 - t.y1) < h * 0.02 && shared(o.at, t.at) > 0.5);
        if (same) { same.last = f; same.x0 = Math.min(same.x0, t.x0); same.x1 = Math.max(same.x1, t.x1); if (t.at.length > same.at.length) same.at = t.at; same.marks = Math.max(same.marks, t.marks); } else this.found.push(t);
      }
    }
    lo.fill(255); hi.fill(0); sum.fill(0); this.n = 0;
  }
  /** Titles seen for at least two windows, or for the whole of a short shot. */
  done(f: number, frames: number): Title[] { if (this.n >= 3) this.close(f); return this.found.filter((t) => t.last - t.first + 1 >= Math.min(frames * 0.6, WINDOW * 2)); }
}

/** Share of the smaller mark's pixels that the other has too. Both are in rising order. A new caption in the old one's place shares few. */
function shared(a: Uint32Array, b: Uint32Array): number { let i = 0, j = 0, n = 0; while (i < a.length && j < b.length) { if (a[i] === b[j]) { n++; i++; j++; } else if (a[i]! < b[j]!) i++; else j++; } return n / Math.max(1, Math.min(a.length, b.length)); }

/** How much of a title's own pixels show its colour in this frame, 0 to 1. */
export function titleShown(t: Title, px: Uint8Array): number { let on = 0; for (const p of t.at) { const o = p * 3; if (Math.max(Math.abs(px[o]! - t.color[0]), Math.abs(px[o + 1]! - t.color[1]), Math.abs(px[o + 2]! - t.color[2])) < 45) on++; } return on / Math.max(1, t.at.length); }
