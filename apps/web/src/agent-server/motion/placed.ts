/** Where the parts of a spec are at a time, worked out from its numbers alone, with no browser. */
import { memberCounts, motionAt, planMotion, readMotionMarkup, renderMotion, type MotionNode } from "@stash/maker/motion-studio";
import type { MotionStudioRegion, MotionStudioSpec } from "@stash/schema";

export interface Placed {
  part: string;
  /** As shares of the piece. */
  box: MotionStudioRegion;
  /** False when the page lays the part out, as in a row: `box` is then the closest part around it whose place is known. */
  exact: boolean;
  /** Set when the page lays out a part around this one, but the numbers say where this one is inside it: `from` is that part, and `box` is in its pixels. */
  inside?: { from: string; box: MotionStudioRegion };
  /** 0 to 1, with that of the parts around it. */
  opacity: number;
  /** It says words of its own. */
  words: boolean;
  slot?: string;
  /** It is itself turned, tilted or moved in depth now, so its `box` is not where its edges are. */
  turned?: true;
  /** The parts around it, the closest last. */
  within: readonly string[];
}
/** A part counts as seen above this opacity. */
export const SEEN = 0.2;
/** `from` is the part its numbers count from, or null for the piece itself. */
interface Frame { x: number; y: number; w: number; h: number; sx: number; sy: number; from: string | null }

const TURNS = ["rotate", "rotateX", "rotateY", "skewX", "skewY", "z"] as const;
const num = (v: unknown, or: number) => (typeof v === "number" ? v : or);
/** A length in pixels. A percentage is of the box around it. */
const length = (v: unknown, of: number | undefined): number | undefined => (typeof v === "number" ? v : typeof v === "string" && v.endsWith("%") && of !== undefined ? (parseFloat(v) / 100) * of : undefined);

const edges = (f: Frame, w = 1, h = 1): MotionStudioRegion => ({ x: Math.min(f.x, f.x + f.w * f.sx) / w, y: Math.min(f.y, f.y + f.h * f.sy) / h, width: Math.abs(f.w * f.sx) / w, height: Math.abs(f.h * f.sy) / h });

/** Gives the parts that show at a time, in the order of the markup. Turned and tilted parts count as if they were straight. */
export function placer(spec: MotionStudioSpec): (ms: number) => Placed[] {
  const { markup } = readMotionMarkup(spec.html), { doc } = renderMotion(spec, {}, { sound: false }), plan = planMotion(doc, memberCounts(spec, markup)), says = new Set(spec.slots.flatMap((s) => (s.kind === "text" && s.value.trim() ? [s.id] : [])));
  return (ms) => {
    const state = motionAt(doc, plan, ms), out: Placed[] = [], hidden = new Set((spec.scenes ?? []).flatMap((s) => (ms >= s.startMs && (ms < s.endMs || (ms === s.endMs && s.endMs >= spec.durationMs)) ? [] : s.parts)));
    // `around` is the closest box whose place in the piece is known; `box` is the one the parts are in, when its size is known.
    const walk = (nodes: readonly MotionNode[], around: Frame, seen: number, within: readonly string[], box: Frame | null) => {
      const parent = spec.styles[within.at(-1) ?? ""] ?? {}, flows = nodes.filter((n) => (typeof n === "string" ? n.trim() !== "" : n.part === undefined || (spec.styles[n.part]?.position !== "absolute" && spec.fit[n.part]?.mode !== "stretch")));
      // Alone in the flow of a box with no room kept free, nothing but its own size says where a part ends.
      const alone = flows.length === 1 && !Object.entries(parent).some(([k, v]) => k.startsWith("padding") && v !== 0);
      for (const el of nodes) {
        if (typeof el === "string") continue;
        if (el.part === undefined) { walk(el.children, around, seen, within, null); continue; }
        if (hidden.has(el.part)) continue;
        const style = spec.styles[el.part] ?? {}, now = state[el.part] ?? {}, moved = spec.offsets[el.part] ?? { x: 0, y: 0 }, at = (k: "x" | "y" | "width" | "height" | "scale" | "scaleX" | "scaleY" | "opacity") => now[k] ?? style[k];
        const stretch = spec.fit[el.part]?.mode === "stretch", loose = !stretch && style.position !== "absolute";
        // Pinned to both sides it is as large as they leave it. A button never is.
        const pinned = !loose && !stretch && style.aspectRatio === undefined && el.tag !== "button";
        const size = (v: unknown, a: unknown, b: unknown, of: number | undefined) => { const from = length(a, of), to = length(b, of); return length(v, of) ?? (v === undefined && pinned && of !== undefined && from !== undefined && to !== undefined ? Math.max(0, of - from - to) : undefined); };
        const w = size(at("width"), style.left, style.right, box?.w), h = size(at("height"), style.top, style.bottom, box?.h), sized = w !== undefined && h !== undefined;
        const side = (a: unknown, b: unknown, size: number | undefined, of: number | undefined) => { const from = length(a, of), to = length(b, of); return from ?? (to !== undefined && size !== undefined && of !== undefined ? of - to - size : undefined); };
        // A part in the flow that is as large as the box around it can only be in one place.
        const fills = loose && alone && w === box?.w && h === box?.h, left = stretch || fills ? 0 : loose ? undefined : side(style.left, style.right, w, box?.w), top = stretch || fills ? 0 : loose ? undefined : side(style.top, style.bottom, h, box?.h);
        const opacity = seen * num(at("opacity"), 1);
        const sx = num(at("scale"), 1) * num(at("scaleX"), 1), sy = num(at("scale"), 1) * num(at("scaleY"), 1), ox = num(style.originX, 50) / 100, oy = num(style.originY, 50) / 100;
        // In a row the page may make a part smaller or larger than it says.
        const firm = sized && (!loose || (style.display !== "inline" && (!/flex/.test(parent.display ?? "") || (style.flexShrink === 0 && !style.flexGrow) || (alone && !style.flexGrow && !!box && w <= box.w && h <= box.h))));
        const frame: Frame | null = box && sized && left !== undefined && top !== undefined ? { x: box.x + (left + moved.x + num(at("x"), 0) + w * ox * (1 - sx)) * box.sx, y: box.y + (top + moved.y + num(at("y"), 0) + h * oy * (1 - sy)) * box.sy, w, h, sx: box.sx * sx, sy: box.sy * sy, from: box.from }
          : firm ? { x: 0, y: 0, w, h, sx: 1, sy: 1, from: el.part } : null;
        const exact = frame !== null && frame.from === null, known = exact ? frame : around;
        out.push({
          part: el.part, exact, ...(frame && frame.from !== null && { inside: { from: frame.from, box: edges(frame) } }), opacity, within, ...(el.slot === undefined ? {} : { slot: el.slot }), ...(TURNS.some((k) => num(now[k] ?? style[k], 0) !== 0) && { turned: true as const }), words: el.slot === undefined ? el.children.some((c) => typeof c === "string" && c.trim() !== "") : says.has(el.slot),
          box: edges(known, spec.width, spec.height),
        });
        walk(el.children, known, opacity, [...within, el.part], frame);
      }
    };
    const piece: Frame = { x: 0, y: 0, w: spec.width, h: spec.height, sx: 1, sy: 1, from: null };
    walk(markup.nodes, piece, 1, [], piece);
    return out;
  };
}

const area = (b: MotionStudioRegion) => b.width * b.height;
const shared = (a: MotionStudioRegion, b: MotionStudioRegion) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
/** The share of a box that lies in another one. */
export const covered = (box: MotionStudioRegion, by: MotionStudioRegion): number => (area(box) > 0 ? shared(box, by) / area(box) : 0);
/** How much two boxes are the same one: 0 when they do not meet, 1 when they are equal. */
export const alike = (a: MotionStudioRegion, b: MotionStudioRegion): number => { const both = shared(a, b); return both > 0 ? both / (area(a) + area(b) - both) : 0; };

const LOOKS = 60, OUT = 0.01;
/** The share of a part that lies outside another one. Both must be counted from the same place. */
const outside = (p: Placed, by: Placed): number => 1 - covered(p.inside?.box ?? p.box, by.inside?.box ?? by.box);
/** Whether the numbers alone say how a part lies in one around it. `line` goes from that one to the part. */
const told = (spec: MotionStudioSpec, line: readonly Placed[]): boolean => line.every((p, i) => (p.exact || p.inside !== undefined) && p.inside?.from === line[0]!.inside?.from && !(i > 0 && p.turned) && !Object.entries(spec.styles[p.part] ?? {}).some(([k, v]) => v !== 0 && (
  /^(?:min|max)[WH]/.test(k) || (i > 0 && k.startsWith("margin")) || (i > 0 && i < line.length - 1 && /^border\w*Width$/.test(k)))));
/**
 * What to tell a person who moved parts past the edge of a part around them that cuts them off. Only what the move itself
 * hides counts: a part that comes in from outside, or a picture larger than its frame, is meant to be cut. Where the
 * numbers do not say how the parts lie, it says nothing.
 */
export function cutOffNotes(before: MotionStudioSpec, spec: MotionStudioSpec): string[] {
  const moved = Object.keys(spec.offsets).filter((p) => spec.offsets[p]!.x !== before.offsets[p]?.x || spec.offsets[p]!.y !== before.offsets[p]?.y);
  if (!moved.length || !Object.values(spec.styles).some((s) => s.overflow === "hidden")) return [];
  const unmoved = placer({ ...spec, offsets: Object.fromEntries(Object.entries(spec.offsets).filter(([p]) => !moved.includes(p))) }), placed = placer(spec), found = new Map<string, { by: string; most: number; ms: number; shows: boolean }[]>();
  for (let i = 0; i < LOOKS; i++) {
    const ms = Math.round((i * spec.durationMs) / (LOOKS - 1)), now = new Map(placed(ms).map((p) => [p.part, p])), was = new Map(unmoved(ms).map((p) => [p.part, p]));
    for (const id of moved) {
      const part = now.get(id), old = was.get(id);
      if (!part || !old || part.opacity <= SEEN || area(part.inside?.box ?? part.box) === 0) continue;
      const around = part.within.map((p) => now.get(p)!);
      around.forEach((by, n) => {
        if (spec.styles[by.part]?.overflow !== "hidden") return;
        const list = found.get(id) ?? [], one = list.find((f) => f.by === by.part) ?? { by: by.part, most: 0, ms, shows: false };
        if (!list.includes(one)) found.set(id, [...list, one]);
        // At a time that cannot be told it may well show.
        if (!told(spec, [...around.slice(n), part])) { one.shows = true; return; }
        const out = outside(part, by), had = outside(old, was.get(by.part)!);
        if (out - had > OUT && out > one.most + 1e-6) { one.most = out; one.ms = ms; }
        if (out < 1 - OUT) one.shows = true;
      });
    }
  }
  return [...found].flatMap(([id, list]) => {
    // The one that hides most of it; of equals, the closest.
    const worst = list.reduce((a, b) => (b.most >= a.most ? b : a));
    if (!worst.most) return [];
    return [worst.shows ? `"${id}" now reaches past the edge of "${worst.by}", which cuts it off there: about ${Math.max(1, Math.round(worst.most * 100))}% of its box is hidden at ${worst.ms} ms.` : `"${id}" is now wholly outside "${worst.by}", which cuts it off, so it does not show. Move it back to see it.`];
  });
}
