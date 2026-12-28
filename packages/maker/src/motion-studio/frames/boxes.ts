import type { BoxSample } from "../score/manifest";
import { CaptureError, withMotionPages, type CaptureOptions, type OpenMotion, type PageSource } from "./page";
import { readPng, type Pixels } from "./png";

interface Box { x0: number; y0: number; x1: number; y1: number }
interface Patch extends Box { /** Its strongest difference from the empty page, summed over R, G and B. */ peak: number }
/** A pixel belongs to a part when its R, G and B together differ from the empty page by more than this. */
export const INK = 36;
/** Room around a part's last box in which it is looked for next: a little more than it last moved, up to this share of the frame. */
const MARGIN = 0.04, LEAST_PAD = 3;
/** Boxes are read from pictures at most this wide or high; an edge is then known to a thousandth of the frame. */
const LOOK_SIDE = 960;
/** Behind parts that lie on another part, when more of them shows on it than on the page's own background. */
const CONTRAST = "#ff00c8";
/** Pages worked on side by side. */
const LANES = 4;

/** 8-connected patches of ink. */
function patches(shot: Pixels, empty: Pixels): Patch[] {
  const { width: w, height: h, rgb: a } = shot, b = empty.rgb, ink = new Uint16Array(w * h), out: Patch[] = [], stack: number[] = [];
  for (let p = 0, o = 0; p < w * h; p++, o += 3) { const d = Math.abs(a[o]! - b[o]!) + Math.abs(a[o + 1]! - b[o + 1]!) + Math.abs(a[o + 2]! - b[o + 2]!); if (d > INK) ink[p] = d; }
  for (let s = 0; s < w * h; s++) {
    if (!ink[s]) continue;
    const box = { x0: w, y0: h, x1: 0, y1: 0, peak: ink[s]! }; stack.push(s); ink[s] = 0;
    while (stack.length) {
      const p = stack.pop()!, x = p % w, y = (p - x) / w;
      if (x < box.x0) box.x0 = x; if (x + 1 > box.x1) box.x1 = x + 1; if (y < box.y0) box.y0 = y; if (y + 1 > box.y1) box.y1 = y + 1;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++) for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) { const q = ny * w + nx; if (ink[q]) { if (ink[q]! > box.peak) box.peak = ink[q]!; ink[q] = 0; stack.push(q); } }
    }
    out.push(box);
  }
  return out;
}
const union = (v: readonly Patch[]): Patch | null => (v.length ? v.reduce((a, b) => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), peak: Math.max(a.peak, b.peak) })) : null);
const meet = (a: Box, b: Box) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0, holds = (a: Box, b: Box) => a.x0 <= b.x0 && a.x1 >= b.x1 && a.y0 <= b.y0 && a.y1 >= b.y1, same = (a: Box, b: Box) => holds(a, b) && holds(b, a);

/** A box and how strongly the part shows, 1 at its strongest in this capture. */
export interface CapturedBox extends BoxSample { opacity: number }
export interface PartBoxes { boxes: Record<string, CapturedBox[]>; /** Parts that never showed. */ unseen: string[]; shots: number; blocked: string[] }

/**
 * Exact boxes of our own render. Parts whose last boxes are well apart share pictures, but never by place alone: each
 * part of a group has its own number, and picture k shows the parts whose number has bit k. Ink found where a part was
 * must come and go with that number, so two parts that trade places are noticed. Where anything does not add up, the
 * parts are shown one at a time.
 */
export async function partBoxesOn(pages: readonly OpenMotion[], parts: readonly string[], times: readonly number[], scale = 1, ground?: string): Promise<PartBoxes> {
  if (ground !== undefined && times.length) {
    const lost = await lostOn(pages[0]!, parts, times, scale, ground), paint = (color: string) => Promise.all(pages.map((m) => m.bare(color))); await paint(ground);
    const plain = await partBoxesOn(pages, parts.filter((p) => !lost.has(p)), times, scale); if (!lost.size) return plain;
    await paint(CONTRAST); const rest = await partBoxesOn(pages, [...lost], times, scale); await paint(ground);
    return { boxes: { ...plain.boxes, ...rest.boxes }, unseen: [...plain.unseen, ...rest.unseen], shots: plain.shots + rest.shots, blocked: plain.blocked };
  }
  // Each page takes a stretch of time, not every nth frame: a part's last box is what makes the next look cheap.
  const each = Math.ceil(times.length / pages.length), runs = await Promise.all(pages.map((m, i) => stretch(m, parts, times.slice(i * each, (i + 1) * each), scale)));
  const boxes = Object.fromEntries(parts.map((p) => [p, runs.flatMap((r) => r.boxes[p]!)]));
  for (const p of parts) { const top = boxes[p]!.reduce((n, b) => Math.max(n, b.opacity), 1); for (const b of boxes[p]!) b.opacity /= top; }
  return { boxes, unseen: parts.filter((p) => !boxes[p]!.length), shots: runs.reduce((n, r) => n + r.shots, 0), blocked: pages[0]?.blocked ?? [] };
}
/**
 * A part is looked at without what lies behind it. White words on a dark button would then be lost on a white page, so
 * this finds the parts that lie on another one and of which the page's own background hides something.
 */
async function lostOn(m: OpenMotion, parts: readonly string[], times: readonly number[], scale: number, ground: string): Promise<Set<string>> {
  const out = new Set<string>(), looks = [0.1, 0.3, 0.5, 0.7, 0.9].map((f) => times[Math.floor(f * times.length)]!);
  for (const t of new Set(looks)) {
    await m.only(null); await m.seek(t); const rects = Object.entries(await m.rects()).filter(([, r]) => r.shown), on = parts.filter((p) => { const own = rects.find(([id]) => id === p)?.[1], r = own && (own.content[2] > 0 && own.content[3] > 0 ? own.content : own.own); return !out.has(p) && r && rects.some(([id, { own: o }]) => id !== p && !p.startsWith(`${id}.`) && o[0] <= r[0] + 2 && o[1] <= r[1] + 2 && o[0] + o[2] >= r[0] + r[2] - 2 && o[1] + o[3] >= r[1] + r[3] - 2); }); if (!on.length) continue;
    const seen: Record<string, Patch | null>[] = [];
    for (const color of [ground, CONTRAST]) { await m.bare(color); const look = async (ids: string[]) => { await m.only(ids); return readPng(await m.shot(scale)); }, empty = await look([]), now: Record<string, Patch | null> = {}; for (const p of on) now[p] = union(patches(await look([p]), empty)); seen.push(now); }
    for (const p of on) { const a = seen[0]![p], b = seen[1]![p]; if (b && (!a || a.x0 - b.x0 > 2 || a.y0 - b.y0 > 2 || b.x1 - a.x1 > 2 || b.y1 - a.y1 > 2)) out.add(p); }
  }
  await m.only(null); return out;
}
async function stretch(m: OpenMotion, parts: readonly string[], times: readonly number[], scale: number): Promise<Pick<PartBoxes, "boxes" | "shots">> {
  const boxes: Record<string, CapturedBox[]> = Object.fromEntries(parts.map((p) => [p, []])), last = new Map<string, Box | null>(), moved = new Map<string, number>(); let shots = 0;
  for (const t of times) {
    await m.seek(t);
    const look = async (ids: string[]) => { await m.only(ids); shots++; return readPng(await m.shot(scale)); };
    const empty = await look([]), { width: w, height: h } = empty, most = Math.round(MARGIN * Math.max(w, h)), now = new Map<string, Patch | null>();
    const alone = async (id: string) => { now.set(id, union(patches(await look([id]), empty))); };
    const near = (id: string): Box => { const b = last.get(id)!, pad = Math.min(most, LEAST_PAD + 2 * (moved.get(id) ?? most)); return { x0: Math.max(0, b.x0 - pad), y0: Math.max(0, b.y0 - pad), x1: Math.min(w, b.x1 + pad), y1: Math.min(h, b.y1 + pad) }; };
    const hidden = parts.filter((p) => last.get(p) === null), turns: string[][] = [];
    for (const p of parts) {
      if (!last.has(p)) await alone(p);
      else if (last.get(p)) { const turn = turns.find((g) => g.every((q) => !meet(near(p), near(q)))); if (turn) turn.push(p); else turns.push([p]); }
    }
    if (hidden.length) { if (patches(await look(hidden), empty).length) for (const p of hidden) await alone(p); else for (const p of hidden) now.set(p, null); }
    for (const turn of turns) {
      // One or two parts take as many pictures alone as together.
      if (turn.length < 3) { for (const p of turn) await alone(p); continue; }
      const seen = turn.map(() => [] as Patch[]); let clear = true;
      for (let bit = 0; 1 << bit <= turn.length && clear; bit++) {
        const found = patches(await look(turn.filter((_, i) => ((i + 1) >> bit) & 1)), empty), own = turn.map(() => [] as Patch[]);
        for (const b of found) { const by = turn.flatMap((p, i) => (holds(near(p), b) ? [i] : [])); if (by.length === 1) own[by[0]!]!.push(b); else clear = false; }
        turn.forEach((_, i) => { const on = (((i + 1) >> bit) & 1) === 1, u = union(own[i]!); if (on !== !!u) clear = false; if (u) seen[i]!.push(u); });
      }
      if (clear && seen.every((v) => v.length && v.every((b) => same(b, v[0]!)))) turn.forEach((p, i) => now.set(p, seen[i]![0]!)); else for (const p of turn) await alone(p);
    }
    for (const p of parts) { const b = now.get(p) ?? null, was = last.get(p); if (b && was) moved.set(p, Math.max(Math.abs(b.x0 - was.x0), Math.abs(b.y0 - was.y0), Math.abs(b.x1 - was.x1), Math.abs(b.y1 - was.y1))); else moved.delete(p); last.set(p, b); if (b) boxes[p]!.push({ t, x: b.x0 / w, y: b.y0 / h, w: (b.x1 - b.x0) / w, h: (b.y1 - b.y0) / h, opacity: b.peak }); }
  }
  await m.only(null);
  return { boxes, shots };
}

export async function capturePartBoxes(source: PageSource, input: { width: number; height: number; parts: readonly string[]; times: readonly number[] }, opts: CaptureOptions = {}): Promise<PartBoxes> {
  if (new Set(input.parts).size !== input.parts.length) throw new CaptureError("a part is listed twice", "bad_input");
  return withMotionPages(source, input, lanesFor(input.times.length), opts, (all) => partBoxesOn(all, input.parts, input.times, lookScale(input), source.ground));
}
export const lanesFor = (times: number) => Math.max(1, Math.min(LANES, Math.floor(times / 12))), lookScale = (size: { width: number; height: number }) => Math.min(1, LOOK_SIDE / Math.max(size.width, size.height));
