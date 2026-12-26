import { CAPTURE_LIMITS, CaptureError, capturePartBoxes, frameCount, frameTimes, withMotionPage, type CaptureOptions, type CapturedBox, type PageSource } from "../frames";
import { boxAt, pathOf, travel } from "./boxes";
import { inPlace, inTime, TOLERANCE_MS, type Edges } from "./energy";
import { AMOUNT } from "./guided";
import { burstsOf, fades, opacityAt, type Trace } from "./traces";

/**
 * Whether one motion survived a change of content or brand: our own render held against our own render. It says nothing
 * about the reference video, because the words, sizes and colours differ on purpose. For that, use scoreVideos.
 */
export interface Anchor { x?: "left" | "center" | "right"; y?: "top" | "middle" | "bottom" }
export interface KeptPart {
  part: string; status: "kept" | "changed" | "never_shown";
  /** The point whose travel was compared. The size of a part may change with its content; its travel may not. */
  anchor: Required<Anchor>; sizeChanged: boolean;
  /** Start and end of each move or fade, and how far off they are in the new version. Null when it is not there. */
  moves: { what: "moves" | "fades"; startMs: number; endMs: number; startOffMs: number | null; endOffMs: number | null }[];
  /** Largest difference in travel from the part's own resting place, in shares of the frame, and in opacity. */
  worst: { t: number; dx: number; dy: number; dw: number; dh: number } | null; opacity: { t: number; off: number } | null;
}
export interface MotionKept { version: 1; compared: "render to render, never the reference"; kept: boolean; parts: KeptPart[]; instructions: string[] }

/** Opacity is read from how strongly a part shows, so a tenth is as fine as it can be told. */
const OPACITY = 0.1, SAME_SIZE = 0.01;
type Boxes = readonly CapturedBox[];
type Place = { x: number; y: number; w: number; h: number };
const point = (b: Place, a: Required<Anchor>) => ({ x: b.x + (a.x === "left" ? 0 : a.x === "right" ? b.w : b.w / 2), y: b.y + (a.y === "top" ? 0 : a.y === "bottom" ? b.h : b.h / 2) });
/** Where a part rests: the middle of its longest quiet stretch while fully shown. */
function restOf(b: Boxes): CapturedBox {
  const c = travel(b).change; let best = [0, -1], a = -1;
  for (let i = 0; i <= b.length; i++) { const quiet = i < b.length && b[i]!.opacity >= 0.95 && (a < 0 || c[i] === 0); if (quiet) { if (a < 0) a = i; continue; } if (a >= 0 && i - 1 - a > best[1]! - best[0]!) best = [a, i - 1]; a = i < b.length && b[i]!.opacity >= 0.95 ? i : -1; }
  return b[(best[0]! + best[1]!) >> 1] ?? b.at(-1)!;
}

/** Moments within the time limit, also between two frames: something fast goes far from one frame to the next. What comes a little late may not be there yet when the clip ends, so there the new version is also held against the old one a little earlier. */
const STEPS = Array.from({ length: 17 }, (_, i) => ((i - 8) / 8) * TOLERANCE_MS);
/** How much changes during one span, a frame on either side counted in. */
const amount = (v: Trace, e: Edges, frameMs: number) => v.times.reduce((n, t, i) => (t >= e.start - frameMs && t <= e.end + frameMs ? n + v.change[i]! : n), 0);

/** Two captures of one motion, part by part, taken at the same times. With `alike` both are given at one size, so sizes are compared as they are and not as shares of the resting size. */
export function compareMotion(before: Record<string, Boxes>, after: Record<string, Boxes>, times: readonly number[], frameMs: number, anchors: Record<string, Anchor> = {}, alike = false): MotionKept {
  const last = times.at(-1) ?? 0, ends = (t: number) => inTime(last - t), parts: KeptPart[] = [], instructions: string[] = [], ms = (n: number) => Math.round(n), late = (n: number) => `${Math.abs(ms(n))} ms ${n > 0 ? "late" : "early"}`;
  for (const part of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const A = before[part] ?? [], B = after[part] ?? [], anchor: Required<Anchor> = { x: anchors[part]?.x ?? "center", y: anchors[part]?.y ?? "middle" }, row: KeptPart = { part, status: "kept", anchor, sizeChanged: false, moves: [], worst: null, opacity: null }, faults: string[] = [];
    parts.push(row);
    if (!A.length && !B.length) { row.status = "never_shown"; instructions.push(`${part}: never shows in either render, so nothing about it was compared.`); continue; }
    if (!A.length || !B.length) { row.status = "changed"; instructions.push(`${part}: ${B.length ? "shows only in the new version" : "never shows in the new version"}.`); continue; }
    const pa = pathOf(A, frameMs), pb = pathOf(B, frameMs), ra = restOf(A), rb = boxAt(pb, ra.t) ?? restOf(B), oa = point(ra, anchor), ob = point(rb, anchor);
    row.sizeChanged = Math.abs(ra.w - rb.w) > SAME_SIZE || Math.abs(ra.h - rb.h) > SAME_SIZE;
    // Travel is held against each version's own resting place, and size as a share of its own resting size.
    const off = (a: Place, b: Place) => { const p = point(a, anchor), q = point(b, anchor); return { dx: q.x - ob.x - (p.x - oa.x), dy: q.y - ob.y - (p.y - oa.y), dw: b.w - (alike ? a.w : (a.w / ra.w) * rb.w), dh: b.h - (alike ? a.h : (a.h / ra.h) * rb.h) }; };
    const size = (d: ReturnType<typeof off>) => Math.max(Math.abs(d.dx), Math.abs(d.dy), Math.abs(d.dw), Math.abs(d.dh));
    for (const a of A) {
      const now = boxAt(pb, a.t); if (!now) continue; let d = off(a, now);
      if (!inPlace(size(d))) for (const b of B) if (inTime(b.t - a.t)) { const e = off(a, b); if (size(e) < size(d)) d = e; }
      if (alike && !inPlace(size(d))) for (const s of STEPS) for (const e of [boxAt(pb, a.t + s)].flatMap((b) => (b ? [off(a, b)] : [])).concat(ends(a.t) ? [boxAt(pa, a.t + s)].flatMap((b) => (b ? [off(b, now)] : [])) : [])) if (size(e) < size(d)) d = e;
      if (!row.worst || size(d) > size(row.worst)) row.worst = { t: a.t, ...d };
    }
    for (const t of times) {
      const v = opacityAt(A, pa, t); let least = opacityAt(B, pb, t) - v;
      if (Math.abs(least) > OPACITY) for (const u of [...times.filter((x) => inTime(x - t)), t - TOLERANCE_MS, t + TOLERANCE_MS]) { const e = opacityAt(B, pb, u) - v; if (Math.abs(e) < Math.abs(least)) least = e; }
      if (alike && Math.abs(least) > OPACITY) for (const s of STEPS) for (const e of [opacityAt(B, pb, t + s) - v, ...(ends(t) ? [opacityAt(B, pb, t) - opacityAt(A, pa, t + s)] : [])]) if (Math.abs(e) < Math.abs(least)) least = e;
      if (!row.opacity || Math.abs(least) > Math.abs(row.opacity.off)) row.opacity = { t, off: least };
    }
    for (const [what, ta, tb] of [["moves", travel(A), travel(B)], ["fades", fades(A, pa, times), fades(B, pb, times)]] as const) {
      const eb = burstsOf(tb), free = new Set(eb.keys());
      for (const e of burstsOf(ta)) {
        const k = [...free].filter((i) => Math.min(eb[i]!.end, e.end) - Math.max(eb[i]!.start, e.start) > -500).sort((i, j) => Math.abs(eb[i]!.start - e.start) - Math.abs(eb[j]!.start - e.start))[0];
        if (k === undefined) { row.moves.push({ what, startMs: ms(e.start), endMs: ms(e.end), startOffMs: null, endOffMs: null }); faults.push(`no longer ${what} from ${ms(e.start)} to ${ms(e.end)} ms`); continue; }
        free.delete(k); const s = eb[k]!.start - e.start, z = eb[k]!.end - e.end; row.moves.push({ what, startMs: ms(e.start), endMs: ms(e.end), startOffMs: ms(s), endOffMs: ms(z) });
        if (!inTime(s)) faults.push(`${what} from ${ms(e.start)} ms, but now starts ${late(s)}`); if (!inTime(z)) faults.push(`${what} until ${ms(e.end)} ms, but now ends ${late(z)}`);
        // A short way can lose half of itself and still be in place by the frame. At one size, how far it goes can be told by itself.
        const far = amount(tb, eb[k]!, frameMs) / amount(ta, e, frameMs); if (alike && what === "moves" && inTime(s) && inTime(z) && (far < AMOUNT || far > 1 / AMOUNT)) faults.push(`moves ${Math.round(far * 100)}% as far as before from ${ms(e.start)} to ${ms(e.end)} ms`);
      }
      for (const k of free) faults.push(`now also ${what} from ${ms(eb[k]!.start)} to ${ms(eb[k]!.end)} ms`);
    }
    if (row.worst && !inPlace(size(row.worst))) {
      const w = row.worst, [n, plus, minus] = ([[w.dx, "further right", "further left"], [w.dy, "lower", "higher"], [w.dw, "wider", "narrower"], [w.dh, "taller", "shorter"]] as [number, string, string][]).sort((x, y) => Math.abs(y[0]) - Math.abs(x[0]))[0]!;
      faults.push(`at ${ms(w.t)} ms it is ${(Math.abs(n) * 100).toFixed(1)}% of the frame ${n > 0 ? plus : minus} than before, counted from its resting place`);
    }
    if (row.opacity && Math.abs(row.opacity.off) > OPACITY) faults.push(`at ${ms(row.opacity.t)} ms it shows ${Math.round(Math.abs(row.opacity.off) * 100)}% ${row.opacity.off > 0 ? "more" : "less"} strongly than before`);
    if (faults.length) { row.status = "changed"; instructions.push(`${part}: ${faults.join("; ")}.`); }
  }
  // A part that never shows proves nothing, so it cannot count as kept.
  return { version: 1, compared: "render to render, never the reference", kept: parts.length > 0 && parts.every((p) => p.status === "kept"), parts, instructions };
}

export interface KeptInput { before: PageSource; after: PageSource; width: number; height: number; fps: number; parts: readonly string[]; /** Which point of a part stays put when its size changes with the content, as its alignment has it. Centre when left out. */ anchors?: Record<string, Anchor> }
/** Frames further apart than the time tolerance would let anything happen between them. */
export const enough = (fps: number): void => { if (!(1000 / fps <= TOLERANCE_MS && fps > 0)) throw new CaptureError(`${fps} frames a second are too few to tell motion by`, "bad_input"); };
/** Captures both versions of a page and compares their motion. */
export async function checkMotionKept({ before, after, width, height, fps, parts, anchors }: KeptInput, options: CaptureOptions = {}): Promise<MotionKept> {
  enough(fps); const until = Date.now() + (options.timeoutMs ?? 600_000), left = () => ({ ...options, timeoutMs: Math.max(1, until - Date.now()) }), size = { width, height };
  const length = (page: PageSource) => withMotionPage(page, size, left(), async (m) => m.durationMs), was = await length(before), is = await length(after);
  if (!(frameCount(Math.min(was, is), fps) <= CAPTURE_LIMITS.maxFrames)) throw new CaptureError(`the pages are over the ${CAPTURE_LIMITS.maxFrames} frame limit`, "bad_input"); const times = frameTimes(Math.min(was, is), fps);
  const a = await capturePartBoxes(before, { ...size, parts, times }, left()), b = await capturePartBoxes(after, { ...size, parts, times }, left()), out = compareMotion(a.boxes, b.boxes, times, 1000 / fps, anchors), off = is - was;
  return inTime(off) ? out : { ...out, kept: false, instructions: [`The new version is ${Math.abs(Math.round(off))} ms ${off > 0 ? "longer" : "shorter"}.`, ...out.instructions] };
}
