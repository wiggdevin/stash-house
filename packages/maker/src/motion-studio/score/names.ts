import type { MotionStudioSpec } from "@stash/schema";
import { moversOf, membersIn } from "../compile";
import type { MotionMarkup } from "../markup";
import { boxAt, gap, pathOf, type Path } from "./boxes";
import type { BoxSample } from "./manifest";

/** Where the page lays out each of its parts, frame by frame. This only gives names: nothing is ever scored by it. */
export type Layout = Record<string, { own: BoxSample[]; content: BoxSample[]; /** Times at which it is in place but fully see-through. */ hidden: Set<number> }>;
export interface Named {
  /** The spec's part that draws this, or null when none can be told. */
  part: string | null;
  /** Others that lie there just as well. */
  also: string[];
  /** Set without a part: the smallest visible one that it lies on. */
  on: string | null;
}
export interface SpecTree { /** Every part that holds the given one, nearest first. */ holders(part: string): string[]; /** Moved by a track of its own, or of its group. */ moves(part: string): boolean; /** Has something to see besides what is in it. */ drawn(part: string): boolean; text(part: string): boolean; /** The group one track moves it with, or null. */ group(part: string): string | null; parts: string[] }

/** Kinds of measured parts that are writing, whole or a piece of it. */
export const isWriting = (kind: string | undefined) => kind === "text" || kind === "letter" || kind === "title";
const LOOKS = 16, wrap = (p: string) => p.replace(/\.\d+$/, "");
/** The part of the spec behind one letter or word of a split. */
export const wholeOf = wrap;
export function treeOf(spec: MotionStudioSpec, markup: MotionMarkup): SpecTree {
  // What an interaction owns moves only for a visitor, so no video is expected to show it moving.
  const members = membersIn(spec, markup), own = new Set(spec.interactions.flatMap((i) => i.owns ?? [])), movers = new Set(spec.tracks.flatMap((t) => moversOf(t, members).flatMap((m) => (own.has(m.part) || own.has(wrap(m.part)) ? [] : [m.part, wrap(m.part)]))));
  const drawn = (part: string) => { const id = wrap(part), s = spec.styles[id], el = markup.parts.get(id); return !!el?.text || el?.el.slot !== undefined || (!!s && [s.background, s.borderWidth, s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth, s.shadows?.length].some((v) => v !== undefined && v !== 0 && v !== "transparent")) || spec.tracks.some((t) => t.prop === "background" && ("part" in t.target ? t.target.part : t.target.group) === id); };
  const grouped = new Map<string, string>(); for (const t of spec.tracks) if ("group" in t.target) for (const m of moversOf(t, members)) if (!grouped.has(m.part)) grouped.set(m.part, t.target.group);
  return {
    group: (p) => grouped.get(p) ?? null, parts: [...markup.parts.keys()], moves: (p) => movers.has(p), drawn, text: (p) => { const el = markup.parts.get(wrap(p)); return !!el && (el.text || spec.fit[wrap(p)] !== undefined); },
    holders: (part) => { const out: string[] = part.includes(".") ? [wrap(part)] : []; for (let p = markup.parts.get(wrap(part))?.parent ?? null; p; p = markup.parts.get(p)?.parent ?? null) out.push(p); return out; },
  };
}

const area = (b: Omit<BoxSample, "t">) => b.w * b.h, both = (a: Omit<BoxSample, "t">, b: Omit<BoxSample, "t">) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
interface Laid { id: string; own: Path; content: Path; hidden: Set<number> }
/** Gives measured boxes the name of the part that draws them. With `hidden` it also looks among those that are in place and cannot be seen. */
export function namer(layout: Layout, tree: SpecTree, frameMs: number) {
  const laid: Laid[] = Object.entries(layout).map(([id, v]) => ({ id, own: pathOf(v.own, frameMs), content: pathOf(v.content, frameMs), hidden: v.hidden }));
  const nearest = (s: ReadonlySet<number>, t: number) => s.has(t) || (s.size > 0 && [...s].some((u) => Math.abs(u - t) <= frameMs * 0.6));
  return (boxes: readonly BoxSample[], kind: string | undefined, hidden = false): Named => {
    const step = Math.max(1, Math.ceil(boxes.length / LOOKS)), at = boxes.filter((_, i) => i % step === 0), none: Named = { part: null, also: [], on: null }; if (!at.length) return none;
    const letters = isWriting(kind);
    const fits = laid.flatMap((l) => {
      let like = 0, held = 0, size = 0, off = 0, n = 0; for (const b of at) {
        const o = boxAt(l.own, b.t); if (!o || (!hidden && nearest(l.hidden, b.t))) continue; n++; const c = tree.text(l.id) ? boxAt(l.content, b.t) : null, a = area(b) || 1e-9;
        const one = (r: BoxSample | null) => (r ? both(b, r) / (a + area(r) - both(b, r) || 1e-9) : 0), near = one(c) > one(o) ? c! : o; like += one(near); held += both(b, near) / a; size += area(near); off += gap(b, near);
      }
      if (!n) return []; const share = n / at.length, text = tree.text(l.id);
      return [{ id: l.id, like: (like / at.length) * (tree.drawn(l.id) ? 1 : 0.5) * (letters === text ? 1.3 : 1), held: held / at.length, size: size / n, off: off / n + (1 - share) * 0.3, text, drawn: tree.drawn(l.id) }];
    });
    if (!fits.length) return none; const best = fits.reduce((a, b) => (b.like > a.like + 1e-9 ? b : a)), kin = (a: string, b: string) => tree.holders(a).includes(b) || tree.holders(b).includes(a) || wrap(a) === wrap(b);
    const on = fits.filter((f) => f.drawn && f.held > 0.8 && f.size < 0.9).sort((a, b) => a.size - b.size)[0]?.id ?? null;
    // A letter is a small piece of its line, so for writing it is enough to lie in it.
    const ok = (f: typeof best) => f.like >= 0.3 || (letters && f.text && f.held > 0.8), pick = ok(best) ? best : letters ? fits.filter((f) => f.text && f.held > 0.8).sort((a, b) => a.size - b.size)[0] : undefined;
    if (pick) return { part: pick.id, also: fits.filter((f) => f !== pick && f.like > pick.like - 0.01 && f.like >= 0.3 && f.drawn && !kin(f.id, pick.id)).map((f) => f.id), on };
    return { ...none, on };
  };
}
/** The one of these parts whose layout is nearest to the boxes, for something that is not where it should be. */
export function nearestPart(layout: Layout, ids: readonly string[], boxes: readonly BoxSample[], frameMs: number, most: number): string | null {
  const step = Math.max(1, Math.ceil(boxes.length / LOOKS)), at = boxes.filter((_, i) => i % step === 0); let best: string | null = null, least = most;
  for (const id of ids) { const l = layout[id]; if (!l || !at.length) continue; for (const v of [l.own, l.content]) { const p = pathOf(v, frameMs); let s = 0; for (const b of at) { const o = boxAt(p, b.t); s += o ? Math.min(0.3, gap(b, o)) : 0.3; } if (s / at.length < least) { least = s / at.length; best = id; } } }
  return best;
}
