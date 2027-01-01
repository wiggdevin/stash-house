import type { MotionStudioSpec } from "@stash/schema";
import { compileMotion, coveredParts, memberCounts, membersIn, moversOf } from "../compile";
import type { MotionAssetFiles } from "../export";
import { CAPTURE_LIMITS, CaptureError, frameCount, frameTimes, type CaptureOptions, type CapturedBox } from "../frames";
import { withMotionPage, type Pose } from "../frames/page";
import { partsWithin, readMotionMarkup, type MotionMarkup } from "../markup";
import { motionAt, planMotion, staggerDelay, type MotionDoc, type MotionPlan, type MotionState } from "../runtime";
import { together } from "../together";
import { inTime, TOLERANCE_POSITION } from "./energy";
import { compareMotion, enough, type KeptPart, type MotionKept } from "./kept";
import { wholeOf } from "./names";
import { partnersOf, type FoundBy } from "./partners";
import { checked, specPage } from "./spec";

export interface SpecKeptInput {
  before: MotionStudioSpec; after: MotionStudioSpec; files?: { before?: MotionAssetFiles; after?: MotionAssetFiles }; fps?: number;
  /** New names by old name, where they are known. Without them a renamed part is found by the rename a rebrand does, or by its place. */
  names?: Readonly<Record<string, string>>;
}
export interface SpecKept extends MotionKept {
  /** Which parts were held against each other, and how they were found. */
  paired: { before: string; after: string; by: FoundBy }[];
  /** What was not judged, or only in part. Never a fault, and never a reason to say that the motion was not kept. */
  notes: string[];
}

interface Side { spec: MotionStudioSpec; markup: MotionMarkup; doc: MotionDoc; plan: MotionPlan; counts: Record<string, number>; /** Parts moved by a track or shown by a scene. */ movers: Set<string>; /** Those that take along or hide what lies in them. */ carriers: Set<string>; /** Parts that a picture out of the old video stands for. The page hides them. */ covered: Set<string> }
const COLOURS: Record<string, string> = { color: "colour", background: "background", borderColor: "border colour" };
/** What a box and its opacity do not show, or show badly. Held against each other as numbers. */
const NUMBERS: Record<string, string> = { rotate: "turns", rotateX: "tilts", rotateY: "tilts sideways", skewX: "slants", skewY: "slants upwards", z: "comes nearer", perspective: "changes its depth", transformPerspective: "changes its depth", blur: "blurs", radius: "rounds its corners", clipTop: "clips from the top", clipRight: "clips from the right", clipBottom: "clips from the bottom", clipLeft: "clips from the left" };
/** A clock keeps its parts at rest on the page, so for those these are held against each other as numbers too. */
const OWNED: Record<string, string> = { x: "moves across", y: "moves up or down", scale: "changes its size", scaleX: "changes its width", scaleY: "changes its height", width: "changes its width", height: "changes its height", opacity: "fades" };
const owned = (s: Side, id: string) => !!s.doc.clocks?.some((c) => c.owns.includes(id) || c.owns.includes(wholeOf(id)));
const SWAPS: Record<string, string> = { ...COLOURS, text: "words", order: "place in the stack" };

function sideOf(spec: MotionStudioSpec): Side {
  const { markup } = readMotionMarkup(spec.html), counts = memberCounts(spec, markup), doc = compileMotion(spec, markup), members = membersIn(spec, markup), plan = planMotion(doc, counts), shown = (spec.scenes ?? []).flatMap((s) => s.parts);
  const takes = Object.entries(plan).flatMap(([part, props]) => (Object.entries(props).some(([prop, lists]) => !(prop in SWAPS) && prop !== "radius" && new Set(lists.flatMap((l) => l.keys.map((k) => k.v))).size > 1) ? [part] : []));
  return { spec, markup, counts, doc, plan, movers: new Set([...spec.tracks.flatMap((t) => moversOf(t, members).map((m) => m.part)), ...shown]), carriers: new Set([...takes, ...shown]), covered: new Set(Object.values(coveredParts(spec, markup)).flat().flatMap((p) => [p, ...(markup.parts.has(p) ? partsWithin(markup.parts.get(p)!.el) : [])])) };
}

/**
 * Whether a spec with new copy, colours, fonts or pictures still moves as the old one did.
 *
 * Colours are never looked at, so they cannot be taken for motion. Each part's own transform and opacity are read from the
 * page while it plays, without what it takes over from the part it lies in, as that is held on its own. Its size is that of
 * the old version, unless the spec moves the width or height itself. So a longer text changes nothing, and it also hides
 * something: that a longer line grows by more pixels, runs over its neighbour or is cut off, that it rests somewhere else,
 * and that it is pushed along by a neighbour whose size follows its text.
 */
export async function specMotionKept({ before, after, files, names, fps = 30 }: SpecKeptInput, options: CaptureOptions = {}): Promise<SpecKept> {
  enough(fps); const a = sideOf(checked(before)), b = sideOf(checked(after));
  if (a.spec.width !== b.spec.width || a.spec.height !== b.spec.height) throw new Error("the two specs have another size, so their motion cannot be compared");
  if (!a.movers.size) throw new Error("the first spec moves nothing");
  const { of, lost, added, unsure } = partnersOf(a, b, names), told: string[] = [], notes: string[] = [], movesA = (p: string) => [...a.movers].some((m) => wholeOf(m) === p), movesB = (p: string) => [...b.movers].some((m) => wholeOf(m) === p);
  for (const p of lost.filter(movesA)) told.push(`${p}: no longer moves in the new version, or has another name.`);
  for (const p of added.filter(movesB)) told.push(`${p}: moves only in the new version.`);
  for (const u of unsure) { const was = u.before.filter(movesA), is = u.after.filter(movesB); if (was.length || is.length) told.push(`Cannot tell which parts of the new version ${list(was.length ? was : u.before)} became: ${list(u.after)} ${u.after.length === 1 ? "has" : "have"} other names, and their number or order in the markup is another. They were not compared, so this does not count as kept.`); }

  // Each thing that moves, under the name it is told by.
  const pairs: { label: string; whole: string; from: string; to: string }[] = [];
  for (const [p, { to }] of of) {
    const label = p === to ? p : `${to} (was ${p})`, up = [carriersOf(a, p).map((x) => of.get(x)?.to ?? x), carriersOf(b, to)] as const, from = a.markup.parts.get(p)?.parent, into = b.markup.parts.get(to)?.parent;
    // Its own motion can be the same and what carries it another. Told of the outermost part that went.
    if (up[0].join() !== up[1].join() && !(from && into && of.get(from)?.to === into)) told.push(`${label}: is ${up[1].length ? `moved along by ${list(up[1])}` : "no longer moved along by another part"}, before it was ${up[0].length ? `by ${list(up[0])}` : "not"}.`);
    if (b.covered.has(to)) { if (a.covered.has(p)) notes.push(`${label}: a picture stands for it in both versions, so its motion does not show and was not compared.`); else if (movesA(p) || carriersOf(a, p).length) told.push(`${label}: is hidden in the new version, as a picture out of the old video stands for it.`); continue; }
    const own = a.movers.has(p) || b.movers.has(to); if (own) pairs.push({ label, whole: label, from: p, to });
    const pieces = (s: Side, id: string) => [...s.movers].some((m) => m !== id && wholeOf(m) === id); if (!pieces(a, p) && !pieces(b, to)) continue;
    const n = a.counts[p] ?? 0, m = b.counts[to] ?? 0, by = a.spec.splits?.[p]?.by ?? b.spec.splits?.[to]?.by, one = by === "characters" ? "letter" : "word";
    if (!n || !m) { told.push(`${label}: ${m ? "moves" : "no longer moves"} ${one} by ${one} in the new version.`); continue; }
    // New copy has another number of pieces. The one that starts as many steps after the first is held against it.
    const flow = staggerOf(a, p), rank = (i: number, of_: number) => staggerDelay(i, of_, 1, flow?.from), old = Array.from({ length: n }, (_, i) => rank(i, n)), free = new Set(old.keys()), alone = (s: Side, id: string) => s.spec.tracks.some((t) => "part" in t.target && t.target.part === id) || !!s.spec.scenes?.some((x) => x.parts.includes(id)); let spare = 0;
    const unheld = (s: Side, id: string, i: number, of_: number, was: string) => { if (alone(s, id)) told.push(`${label}, ${one} ${i + 1} of ${of_}: ${was} moves by itself, and there is none to compare it with.`); else if (s.spec.tracks.some((t) => "group" in t.target && t.target.group === wholeOf(id) && !(t.prop in COLOURS) && t.target.except?.includes(id))) told.push(`${label}, ${one} ${i + 1} of ${of_}: ${was} is left out of what moves the others, and there is none to compare it with.`); };
    for (let i = 0; i < m; i++) { const k = n === m ? i : [...free].find((j) => old[j] === rank(i, m)) ?? -1; free.delete(k); if (k < 0) { spare++; unheld(b, `${to}.${i}`, i, m, "it"); } else pairs.push({ label: `${label}, ${one} ${i + 1} of ${m}`, whole: label, from: `${p}.${k}`, to: `${to}.${i}` }); }
    for (const k of free) unheld(a, `${p}.${k}`, k, n, "in the old version it");
    if (n !== m) {
      const now = staggerOf(b, to), was = flow?.eachMs ?? 0, is = now?.eachMs ?? 0; if (!inTime((is - was) * (m - 1))) told.push(`${label}: its ${one}s start ${is} ms after each other, before it was ${was} ms.`);
      notes.push(`${label}: has ${m} ${one}s and had ${n}, so ${spare ? `${spare} of them ${spare === 1 ? "has" : "have"} none to be compared with; ${spare === 1 ? "it follows" : "they follow"} the same steps` : "the last ones of the old version were not compared"}.`);
    }
  }

  const shorter = Math.min(a.spec.durationMs, b.spec.durationMs), off = b.spec.durationMs - a.spec.durationMs; if (!inTime(off)) told.unshift(`The new version is ${Math.abs(Math.round(off))} ms ${off > 0 ? "longer" : "shorter"}.`);
  if (!(frameCount(shorter, fps) <= CAPTURE_LIMITS.maxFrames)) throw new CaptureError(`the specs are over the ${CAPTURE_LIMITS.maxFrames} frame limit`, "bad_input"); const times = frameTimes(shorter, fps);
  let parts: KeptPart[] = [], lines: string[] = [];
  if (pairs.length) {
    const until = Date.now() + (options.timeoutMs ?? 600_000), left = () => ({ ...options, timeoutMs: Math.max(1, until - Date.now()) }), read = async (s: Side, signal: AbortSignal, own?: MotionAssetFiles) => withMotionPage(specPage(s.spec, own), { width: s.spec.width, height: s.spec.height }, { ...left(), signal }, async (m) => { const out: Record<string, Pose>[] = []; for (const t of times) { await m.seek(t); out.push(await m.poses()); } return out; });
    const [pa, pb] = await together(options.signal, (signal) => [read(a, signal, files?.before), read(b, signal, files?.after)]), va = times.map((t) => motionAt(a.doc, a.plan, t, a.doc.clocks?.map(() => t))), vb = times.map((t) => motionAt(b.doc, b.plan, t, b.doc.clocks?.map(() => t)));
    const boxesA: Record<string, CapturedBox[]> = {}, boxesB: Record<string, CapturedBox[]> = {};
    for (const p of pairs) {
      const sized = (prop: "width" | "height") => !!(a.plan[p.from]?.[prop] ?? b.plan[p.to]?.[prop]), first = pa.find((x) => x[p.from]?.placed)?.[p.from] ?? pa[0]?.[p.from], use = { w: sized("width") ? null : (first?.w ?? 0), h: sized("height") ? null : (first?.h ?? 0) };
      boxesA[p.label] = pathIn(a, p.from, times, pa, va, use); boxesB[p.label] = pathIn(b, p.to, times, pb, vb, use);
    }
    // What shows only in a state of its own shows on no frame. Its values are compared all the same.
    const unseen = new Set(pairs.filter((p) => (owned(a, p.from) || owned(b, p.to)) && !boxesA[p.label]!.length && !boxesB[p.label]!.length).map((p) => p.label));
    if (unseen.size) notes.push(`${list([...unseen])}: shows in no render, as a part with states of its own is drawn at rest. Only the values of its states were compared.`);
    const seen = compareMotion(boxesA, boxesB, times, 1000 / fps, {}, true), said = new Map(seen.instructions.map((l): [string, string] => { const label = pairs.map((p) => p.label).filter((x) => l.startsWith(`${x}: `)).sort((x, y) => y.length - x.length)[0]!; return [label, l.slice(label.length + 2).replace(/\.$/, "")]; }).filter(([label]) => !unseen.has(label)));
    parts = seen.parts.map((row): KeptPart => {
      const p = pairs.find((x) => x.label === row.part)!, more = [...numbers(a, b, p, times, va, vb, owned(a, p.from) || owned(b, p.to) ? { ...NUMBERS, ...OWNED } : NUMBERS), ...swaps(a, b, p, notes)]; if (more.length) said.set(p.label, [...(said.has(p.label) ? [said.get(p.label)!] : []), ...more].join("; "));
      return { ...row, part: p.to, status: more.length ? "changed" : row.status };
    });
    // The pieces of one line mostly share one fault, so the line is told once.
    for (const whole of new Set(pairs.map((p) => p.whole))) { const bad = pairs.filter((p) => p.whole === whole && said.has(p.label)), own = bad[0]; if (own) lines.push(`${own.label}: ${said.get(own.label)}${bad.length > 1 ? ` (and ${bad.length - 1} more of it ${bad.length > 2 ? "are" : "is"} off)` : ""}.`); }
  }
  const instructions = [...told, ...lines];
  return { version: 1, compared: "render to render, never the reference", kept: parts.length > 0 && !instructions.length && parts.every((p) => p.status !== "changed"), parts, instructions, paired: [...of].map(([from, { to, by }]) => ({ before: from, after: to, by })), notes };
}

const list = (all: readonly string[]) => (all.length > 6 ? `${all.slice(0, 6).join(", ")} and ${all.length - 6} more` : all.join(", "));
/** What moves and holds this part, nearest first. */
const carriersOf = (s: Side, part: string) => { const out: string[] = []; for (let p = s.markup.parts.get(part)?.parent; p; p = s.markup.parts.get(p)?.parent) if (s.carriers.has(p)) out.push(p); return out; };
/** The stagger that the pieces of a split part, or the first of its tracks that has one, start by. */
const staggerOf = (s: Side, part: string) => s.spec.tracks.find((t) => "group" in t.target && t.target.group === part && t.stagger)?.stagger;

/** Where a part's own motion puts it, as shares of the frame, at the times it shows. */
function pathIn(s: Side, id: string, times: readonly number[], poses: readonly Record<string, Pose>[], values: readonly MotionState[], use: { w: number | null; h: number | null }): CapturedBox[] {
  const { width: W, height: H } = s.spec, stretched = s.doc.fit[id]?.mode === "stretch", shows = s.covered;
  if (!poses.some((p) => p[id] && (p[id].seen || shows.has(id)))) return [];
  return times.flatMap((t, i) => {
    const p = poses[i]![id]; if (!p || p.opacity <= 0.01 || (!p.placed && !shows.has(id))) return [];
    // A text drawn to fill its box is laid out in its own way; the box it fills is what moves.
    if (stretched) { const v = values[i]![id] ?? {}, n = (k: string) => Number(v[k] ?? 0); return n("width") > 0 && n("height") > 0 && p.matrix[0] !== 0 ? [{ t, x: n("x") / W, y: n("y") / H, w: n("width") / W, h: n("height") / H, opacity: p.opacity }] : []; }
    const w = use.w ?? p.w, h = use.h ?? p.h, [m0, m1, m2, m3, e, f] = p.matrix, ox = p.originX * w, oy = p.originY * h, cx = w / 2 - ox, cy = h / 2 - oy, across = Math.abs(m0) * w + Math.abs(m2) * h, down = Math.abs(m1) * w + Math.abs(m3) * h;
    return [{ t, x: (ox + e + m0 * cx + m2 * cy - across / 2) / W, y: (oy + f + m1 * cx + m3 * cy - down / 2) / H, w: across / W, h: down / H, opacity: p.opacity }];
  });
}

/** Turns, blur and the like: the largest difference that no moment within the time limit explains, as a share of how far the number goes. */
function numbers(a: Side, b: Side, p: { from: string; to: string }, times: readonly number[], va: readonly MotionState[], vb: readonly MotionState[], held: Record<string, string>): string[] {
  return Object.entries(held).flatMap(([prop, does]) => {
    if (!a.plan[p.from]?.[prop] && !b.plan[p.to]?.[prop]) return [];
    const A = va.map((v) => Number(v[p.from]?.[prop] ?? 0)), B = vb.map((v) => Number(v[p.to]?.[prop] ?? 0)), span = (v: number[]) => Math.max(...v) - Math.min(...v), range = Math.max(span(A), span(B)); if (!range) return [];
    if (!span(B)) return [`no longer ${does}`]; if (!span(A)) return [`now also ${does}`];
    let worst = 0, at = 0; for (const [x, y] of [[A, B], [B, A]] as const) x.forEach((v, i) => { const away = (n: number, from: readonly number[]) => { const near = from.filter((_, k) => inTime(times[k]! - times[i]!)); return Math.max(Math.min(...near) - n, n - Math.max(...near), 0) / range; }, late = inTime(times.at(-1)! - times[i]!), off = late ? Math.min(away(v, y), away(y[i]!, x)) : away(v, y); if (off > worst) { worst = off; at = times[i]!; } });
    return worst > TOLERANCE_POSITION ? [`${does} in another way: at ${at} ms it is ${Math.round(worst * 100)}% of the whole change off`] : [];
  });
}

/** What jumps from one thing to the next. The new colours and words may be any; when they come may not change. */
function swaps(a: Side, b: Side, p: { label: string; from: string; to: string }, notes: string[]): string[] {
  // A key that repeats the value before it changes nothing. A colour goes over from one to the next, so it has a start too.
  const at = (s: Side, id: string, prop: string) => (s.plan[id]?.[prop] ?? []).flatMap((l) => l.keys.map((k) => ({ ...k, t: k.t + l.delay }))).sort((x, y) => x.t - y.t).flatMap((k, i, all) => { const was = all[i - 1]; return !was || was.v === k.v ? [] : [{ from: prop in COLOURS && k.ease !== "hold" ? was.t : k.t, to: k.t }]; });
  return Object.entries(SWAPS).flatMap(([prop, what]) => {
    const A = at(a, p.from, prop), B = at(b, p.to, prop); if (!A.length && !B.length) return [];
    if (!A.length || !B.length) { const line = `${!B.length ? "no longer changes" : "now also changes"} its ${what}`; if (!(prop in COLOURS)) return [line]; notes.push(`${p.label}: ${line}. New colours may ask for that, so it was not judged.`); return []; }
    if (A.length !== B.length && !(prop in COLOURS)) return [`changes its ${what} ${B.length} times, before it was ${A.length}`];
    const same = A.length === B.length, ends = (v: typeof A) => (same ? v : [v[0]!, v.at(-1)!]).flatMap((c) => [c.from, c.to]), x = ends(A), y = ends(B), k = x.findIndex((t, i) => !inTime(y[i]! - t));
    if (k >= 0) return [`changes its ${what} at ${Math.round(x[k]!)} ms, but now ${Math.abs(Math.round(y[k]! - x[k]!))} ms ${y[k]! > x[k]! ? "late" : "early"}`];
    if (!same) notes.push(`${p.label}: changes its ${what} ${B.length} times and did ${A.length} times. Only the first and the last were compared.`);
    return [];
  });
}
