/**
 * Edits of a spec. Each one is pure, touches nothing it was not asked to, and returns the exact way back: the inverse
 * is taken from the two documents themselves, so undoing always gives the same bytes.
 */
import type { MotionStudioEdit, MotionStudioKey, MotionStudioMediaSwap, MotionStudioScopedPatch, MotionStudioSlot, MotionStudioSpec, MotionStudioTrack, MotionStudioUndo } from "@stash/schema";
import { MOTION_STUDIO_LIMITS, isMotionStudioColorProp } from "@stash/schema";
import { forgetWords, nameBrand, reportBefore } from "./brand";
import { brandText, colorOf, copyOf, coveredParts, memberCounts, membersIn, motionLandings, moversOf, type MotionMembers } from "./compile";
import { isMediaTag, partsWithin, readMotionMarkup, writeMotionMarkup, type MotionEl, type MotionIssue, type MotionMarkup, type MotionNode } from "./markup";
import { oneLine, parseColor, playingAt } from "./runtime";
import { completeReport, validateMotionSpec } from "./validate";

export type MotionEditResult = { ok: true; spec: MotionStudioSpec; undo: MotionStudioUndo; /** Parts and slots whose look or timing changed. */ touched: string[]; warnings: MotionIssue[] } | { ok: false; error: string };

class Refused extends Error {}
const refuse = (message: string): never => { throw new Refused(message); };
const round = (n: number) => Math.round(n * 1000) / 1000;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

// Undo

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
type Change = MotionStudioUndo["changes"][number];

const named = (v: unknown) => isObject(v) && typeof v.id === "string";

/** What to write over `now` to get `then` back, order of keys included. A track or a slot goes back whole, so that an undo can never land on its neighbour. */
function changesBack(now: unknown, then: unknown, path: (string | number)[] = []): Change[] {
  if (same(now, then)) return [];
  if (Array.isArray(now) && Array.isArray(then) && now.length === then.length) return then.flatMap((v, i) => changesBack(now[i], v, [...path, i]));
  if (isObject(now) && isObject(then) && !named(then) && same(Object.keys(now), Object.keys(then))) return Object.keys(then).flatMap((k) => changesBack(now[k], then[k], [...path, k]));
  return [{ path, was: now, value: then }];
}
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Plays an undo back, and returns the redo with it. Refuses when anything it would replace has changed since. */
export function applyMotionUndo(spec: MotionStudioSpec, undo: MotionStudioUndo): { ok: true; spec: MotionStudioSpec; undo: MotionStudioUndo } | { ok: false; error: string } {
  const root = { spec: copy(spec) as unknown };
  const spots = undo.changes.map(({ path, was, value }) => {
    const steps = ["spec", ...path], last = steps.pop()!;
    let at: unknown = root;
    for (const step of steps) at = (isObject(at) || Array.isArray(at)) && Object.hasOwn(at, step) ? (at as Record<string | number, unknown>)[step] : undefined;
    return (isObject(at) || Array.isArray(at)) && Object.hasOwn(at, last) && same((at as Record<string | number, unknown>)[last], was) ? { at: at as Record<string | number, unknown>, last, value } : null;
  });
  if (spots.includes(null)) return { ok: false, error: "this undo no longer fits: the document has changed since that edit; undo the later edits first" };
  for (const spot of spots) if (spot) spot.at[spot.last] = copy(spot.value);
  return { ok: true, spec: root.spec as MotionStudioSpec, undo: { changes: changesBack(root.spec, spec) } };
}

// Selection

const baseOf = (ref: string) => ref.split(".")[0] ?? ref;
interface Scope { has(ref: string): boolean; parts: Set<string>; top: string[] }

function scopeOf(spec: MotionStudioSpec, markup: MotionMarkup, picked: readonly string[]): Scope {
  const counts = memberCounts(spec, markup), parts = new Set<string>(), members = new Set<string>();
  for (const ref of picked) {
    const info = markup.parts.get(ref);
    if (info) { for (const p of partsWithin(info.el)) parts.add(p); continue; }
    const base = baseOf(ref), index = Number(ref.split(".")[1]);
    if (ref !== base && Object.hasOwn(counts, base) && index < (counts[base] ?? 0)) members.add(ref);
    else refuse(`there is no part "${ref}"`);
  }
  const top = [...new Set(picked)].filter((ref) => {
    if (members.has(ref)) return !parts.has(baseOf(ref));
    for (let up = markup.parts.get(ref)?.parent ?? null; up !== null; up = markup.parts.get(up)?.parent ?? null) if (picked.includes(up)) return false;
    return true;
  });
  return { parts, top, has: (ref) => parts.has(ref) || members.has(ref) || (ref.includes(".") && parts.has(baseOf(ref))) };
}

const isSplit = (spec: MotionStudioSpec, group: string) => Object.hasOwn(spec.splits ?? {}, group);

function freshId(taken: Set<string>, wish: string): string {
  const base = wish.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 56);
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  taken.add(id);
  return id;
}

interface Pick {
  track: MotionStudioTrack; /** The track it was split from, or itself. */ source: MotionStudioTrack;
  /** How much later than the keys say the first and the last of its movers start. */ first: number; last: number;
  /** Added to the keys when a member was split off. */ baked: number; part: string; parts: string[];
}

/**
 * The tracks that move the selection and nothing else. A shared track is split where the selection ends: the chosen
 * members get their own copy with their stagger written into the key times, and the rest keep the track, and so their
 * exact timing. Letters picked one by one never own the track of their text, which also moves the letters of later copy.
 */
function ownTracks(spec: MotionStudioSpec, members: MotionMembers, scope: Scope, wanted: (k: MotionStudioTrack) => boolean): Pick[] {
  const out: Pick[] = [], next: MotionStudioTrack[] = [], taken = new Set(spec.tracks.map((k) => k.id));
  for (const track of spec.tracks) {
    next.push(track);
    if (!wanted(track)) continue;
    const all = moversOf(track, members), mine = all.filter((m) => scope.has(m.part)), first = mine[0];
    if (!first) continue;
    if (!("group" in track.target) || (mine.length === all.length && (!isSplit(spec, track.target.group) || scope.parts.has(track.target.group)))) {
      const delays = mine.map((m) => m.delay);
      out.push({ track, source: track, first: Math.min(...delays), last: Math.max(...delays), baked: 0, part: first.part, parts: mine.map((m) => m.part) }); continue;
    }
    const { group, except } = track.target;
    track.target = { group, except: [...(except ?? []), ...mine.map((m) => m.part)] };
    for (const { part, delay: baked } of mine) {
      const { stagger: _shared, ...rest } = copy(track);
      const own: MotionStudioTrack = { ...rest, id: freshId(taken, `${track.id}-${part}`), target: { part }, keys: rest.keys.map((k) => ({ ...k, t: round(k.t + baked) })) };
      const end = own.keys[own.keys.length - 1]?.t ?? 0;
      if (end > spec.durationMs) refuse(`"${part}" finishes at ${Math.round(end)} ms, after the piece ends at ${spec.durationMs} ms; shorten the stagger of "${group}" before editing it on its own`);
      next.push(own);
      out.push({ track: own, source: track, first: 0, last: 0, baked, part, parts: [part] });
    }
  }
  if (next.length > MOTION_STUDIO_LIMITS.maxTracks) refuse(`this would need ${next.length} tracks and ${MOTION_STUDIO_LIMITS.maxTracks} are allowed; select the whole group instead`);
  spec.tracks = next;
  return out;
}

interface Turn { track: MotionStudioTrack; delay: number; start: number }
/** The tracks that take turns on one property, for each part, in the order the player uses. */
function turnsOf(spec: MotionStudioSpec, members: MotionMembers, prop: string, has: (ref: string) => boolean): Map<string, Turn[]> {
  const turns = new Map<string, Turn[]>();
  for (const track of spec.tracks) if (track.prop === prop) for (const { part, delay } of moversOf(track, members)) if (has(part)) {
    const list = turns.get(part) ?? [];
    list.push({ track, delay, start: delay + (track.keys[0]?.t ?? 0) }); turns.set(part, list);
  }
  for (const list of turns.values()) list.sort((a, b) => a.start - b.start);
  return turns;
}
/** The time a part is shown at when the playhead is at `ms`. One that an interaction owns is at rest, where its first state starts. */
function shownAt(spec: MotionStudioSpec, ref: string, ms: number): number {
  const from = spec.interactions.filter((i) => i.owns?.some((p) => p === ref || p === ref.replace(/\.\d+$/, ""))).map((i) => spec.markers.find((m) => m.id === i.from)!.t);
  return from.length ? Math.min(...from) : ms;
}
/** The key seen at a time: the last one passed, or the nearer of the two a value is moving between. */
function keyAt({ track, delay }: Turn, ms: number, moves: boolean): number {
  const { keys } = track, t = ms - delay, i = Math.max(0, keys.findLastIndex((k) => k.t <= t)), a = keys[i], b = keys[i + 1];
  return moves && a && b && b.ease !== "hold" && b.t - t < t - a.t ? i + 1 : i;
}

type Moves = { parts: string[]; range?: { fromMs: number; toMs: number }; props?: string[] };
/** The keys an edit is about, as a run from `lo` to `hi`. */
function runs(spec: MotionStudioSpec, members: MotionMembers, scope: Scope, e: Moves, props: (p: string) => boolean): (Pick & { lo: number; hi: number })[] {
  const inside = (t: number) => !e.range || (t >= e.range.fromMs && t <= e.range.toMs);
  const picks = ownTracks(spec, members, scope, (k) => (e.props ? e.props.includes(k.prop) : props(k.prop)) && k.keys.some((key) => inside(key.t)));
  if (!picks.length) refuse(e.range ? `nothing in the selection moves between ${e.range.fromMs} and ${e.range.toMs} ms` : "nothing in the selection moves");
  return picks.map((p) => {
    const hits = p.track.keys.flatMap((k, i) => (inside(round(k.t - p.baked)) ? [i] : []));
    return { ...p, lo: hits[0] ?? 0, hi: hits[hits.length - 1] ?? 0 };
  });
}
const edited = (k: MotionStudioTrack) => { k.source.edited = true; };
/** A stagger holds for a whole track, so it cannot change for some of its keys only. */
const wholeTrack = (k: MotionStudioTrack, all: boolean, e: Moves) => { if (!all && e.range && "group" in k.target) refuse(`the ${k.prop} move of "${k.target.group}" also has keys outside ${e.range.fromMs} to ${e.range.toMs} ms, and one stagger holds for the whole track; leave out the range to change all of it, or give this move its own track first`); };

// The edits

const REST: Record<string, number> = { scale: 1, scaleX: 1, scaleY: 1, opacity: 1 };
const TRAVEL = new Set(["x", "y", "z", "scale", "scaleX", "scaleY", "rotate", "rotateX", "rotateY", "skewX", "skewY"]);
const byOp = {
  retime(spec: MotionStudioSpec, markup: MotionMarkup, scope: Scope, e: Extract<MotionStudioEdit, { op: "retime" }>) {
    const picks = runs(spec, membersIn(spec, markup), scope, e, () => true), at = (p: (typeof picks)[number], i: number) => p.track.keys[i]?.t ?? 0;
    const from = Math.min(...picks.map((p) => at(p, p.lo) + p.first)), to = Math.max(...picks.map((p) => at(p, p.hi) + p.last));
    if (e.durationMs !== undefined && to <= from) refuse("the selection has a single key, so it has no length to change; give startMs only");
    const start = e.startMs ?? from, factor = e.durationMs === undefined ? 1 : e.durationMs / (to - from);
    for (const p of picks) {
      const { keys, stagger } = p.track, before = keys[p.lo - 1], after = keys[p.hi + 1], landed = at(p, p.hi) + p.last, earliest = round((from - at(p, p.lo)) * factor);
      if (start < earliest) refuse(`"${p.part}" cannot start before ${earliest} ms, because the stagger of its group begins with members outside the selection`);
      if (stagger?.eachMs && factor !== 1) { wholeTrack(p.track, p.lo === 0 && p.hi === keys.length - 1, e); stagger.eachMs = round(stagger.eachMs * factor); }
      for (let i = p.lo; i <= p.hi; i++) { const k = keys[i]; if (k) k.t = round(start + (k.t - from) * factor); }
      const first = at(p, p.lo), last = at(p, p.hi), lands = last + p.last * factor;
      if (before && first <= before.t) refuse(`"${p.part}" ${p.track.prop} has an earlier move that ends at ${before.t} ms; start after that, or change both together`);
      if (after && last >= after.t) refuse(`"${p.part}" ${p.track.prop} has a later move that starts at ${after.t} ms; finish before that, or change both together`);
      if (lands > spec.durationMs + 0.5 && lands > landed) refuse(`this would finish at ${Math.round(lands)} ms, after the piece ends at ${spec.durationMs} ms`);
      edited(p.track);
    }
    return picks.flatMap((p) => p.parts);
  },
  ease(spec: MotionStudioSpec, markup: MotionMarkup, scope: Scope, e: Extract<MotionStudioEdit, { op: "ease" }>) {
    const picks = runs(spec, membersIn(spec, markup), scope, e, (p) => p !== "order" && p !== "text");
    let changed = 0;
    for (const p of picks) for (let i = p.lo + 1; i <= p.hi; i++) {
      const k = p.track.keys[i];
      // A cut stays a cut unless the user pointed at it.
      if (!k || (k.ease === "hold" && !e.range)) continue;
      k.ease = copy(e.ease); changed++; edited(p.track);
    }
    if (!changed) refuse("there is no move from one key to another here; include both ends of the move in the range");
    return picks.flatMap((p) => p.parts);
  },
  stagger(spec: MotionStudioSpec, markup: MotionMarkup, scope: Scope, e: Extract<MotionStudioEdit, { op: "stagger" }>) {
    const members = membersIn(spec, markup), inside = (key: MotionStudioKey) => !e.range || (key.t >= e.range.fromMs && key.t <= e.range.toMs);
    const touched = spec.tracks.flatMap((k) => {
      if (!("group" in k.target) || (e.props && !e.props.includes(k.prop)) || !k.keys.some(inside)) return [];
      const { group } = k.target, all = members(group);
      if (!all.some((m) => scope.has(m))) return [];
      if (!all.every((m) => scope.has(m))) refuse(`stagger belongs to the whole of "${group}"; select all ${all.length} of its members`);
      wholeTrack(k, k.keys.every(inside), e);
      k.stagger = { ...k.stagger, eachMs: e.eachMs, ...(e.from ? { from: e.from } : {}) };
      edited(k);
      return all;
    });
    if (!touched.length) refuse("the selection has no shared move; stagger needs a data-group or a split text");
    return touched;
  },
  distance(spec: MotionStudioSpec, markup: MotionMarkup, scope: Scope, e: Extract<MotionStudioEdit, { op: "distance" }>) {
    const odd = e.props?.find((p) => isMotionStudioColorProp(p) || p === "text" || p === "order");
    if (odd) refuse(`${odd} has no distance to change`);
    const picks = runs(spec, membersIn(spec, markup), scope, e, (p) => TRAVEL.has(p));
    for (const p of picks) {
      const { keys, prop } = p.track, num = (i: number) => Number(keys[i]?.v ?? 0), first = num(p.lo), last = num(p.hi);
      const rest = (spec.styles[p.part] as Record<string, unknown> | undefined)?.[prop], still = typeof rest === "number" ? rest : (REST[prop] ?? 0);
      const anchor = e.anchor === "start" ? first : e.anchor === "end" ? last : keys.slice(p.lo, p.hi + 1).some((k) => k.v === still) ? still : last;
      const scale = (v: number) => round(anchor + (v - anchor) * e.factor);
      // A hold next to the move keeps holding: it takes the new value of the key it leads to or comes from.
      for (let i = p.lo - 1; i >= 0 && num(i) === first; i--) keys[i]!.v = scale(first);
      for (let i = p.hi + 1; i < keys.length && num(i) === last; i++) keys[i]!.v = scale(last);
      for (let i = p.lo; i <= p.hi; i++) keys[i]!.v = scale(num(i));
      edited(p.track);
    }
    return picks.flatMap((p) => p.parts);
  },
  color(spec: MotionStudioSpec, markup: MotionMarkup, scope: Scope, e: Extract<MotionStudioEdit, { op: "color" }>) {
    // Text colour is inherited, so it goes to everything inside. A background or border belongs to one box.
    const only: Scope = e.prop === "color" ? scope : { ...scope, has: (ref) => scope.top.includes(ref) || e.parts.includes(ref) };
    const solid = (v: MotionStudioKey["v"] | undefined) => (v === undefined ? "" : parseColor(typeof v === "object" ? colorOf(spec, v) : String(v)).join());
    const members = membersIn(spec, markup), seen = new Map<MotionStudioTrack, string>(), done = new Set<string>(), animated = new Set<string>();
    for (const [ref, list] of turnsOf(spec, members, e.prop, only.has)) {
      const at = shownAt(spec, ref, e.atMs ?? 0), turn = done.has(ref) ? undefined : playingAt(list, at);
      if (!turn) continue;
      if (!seen.has(turn.track)) seen.set(turn.track, solid(turn.track.keys[keyAt(turn, at, true)]?.v));
      for (const m of moversOf(turn.track, members)) done.add(m.part);
    }
    for (const p of ownTracks(spec, members, only, (k) => seen.has(k))) {
      for (const k of p.track.keys) if (solid(k.v) === seen.get(p.source)) k.v = copy(e.value);
      edited(p.track);
      for (const m of p.parts) animated.add(m);
    }
    const touched = new Set(animated);
    for (const ref of e.parts) if (!animated.has(ref)) { spec.styles[ref] = { ...spec.styles[ref], [e.prop]: copy(e.value) }; touched.add(ref); }
    if (e.prop === "color") for (const [ref, style] of Object.entries(spec.styles)) if (scope.has(ref) && style.color !== undefined) { style.color = copy(e.value); touched.add(ref); }
    return [...touched];
  },
  copy(spec: MotionStudioSpec, markup: MotionMarkup, _scope: Scope, e: Extract<MotionStudioEdit, { op: "copy" }>) {
    if ("slot" in e.target) { setText(spec, e.target.slot, e.value); return [e.target.slot, ...usersOf(markup, e.target.slot)]; }
    const { part } = e.target, info = markup.parts.get(part) ?? refuse(`there is no part "${part}"`), at = shownAt(spec, part, e.atMs ?? 0);
    const members = membersIn(spec, markup), exact: Scope = { parts: new Set(), top: [part], has: (ref) => ref === part }, turn = playingAt(turnsOf(spec, members, "text", exact.has).get(part) ?? [], at);
    if (turn) {
      if (e.value.length > 500) refuse("words that change over time can be 500 characters long");
      const seen = keyAt(turn, at, false);
      for (const { track } of ownTracks(spec, members, exact, (k) => k === turn.track)) { track.keys[seen]!.v = e.value; edited(track); }
      return [part];
    }
    if (info.el.slot !== undefined) {
      const { slot } = info.el, users = [part, ...usersOf(markup, slot).filter((p) => p !== part)].map((p) => `"${p}"`);
      if (users.length > 1) refuse(`${users.slice(0, -1).join(", ")} and ${users[users.length - 1]} show the same slot "${slot}"; to change them all, change the slot "${slot}", or give "${part}" its own slot first`);
      setText(spec, slot, e.value); return [part, slot];
    }
    if (isMediaTag(info.el.tag) || !info.text) refuse(`"${part}" shows no text of its own`);
    if (info.el.children.some((c) => typeof c !== "string" && c.tag !== "br")) refuse(`"${part}" has other parts inside its text; change the words of one of those: ${partsWithin(info.el).slice(1).join(", ") || "it has formatting inside, which a patch can change"}`);
    if (!oneLine(e.value)) refuse(`"${part}" cannot be empty; to hide it, set its opacity, or put the words in a text slot`);
    const lines = spec.fit[part]?.mode === "wrap" && !spec.splits?.[part] ? e.value.split("\n").map(oneLine) : [oneLine(e.value)];
    info.el.children = lines.flatMap((line, i): MotionNode[] => [...(i ? [{ tag: "br", attrs: [], children: [] } satisfies MotionEl] : []), ...(line ? [line] : [])]);
    spec.html = writeMotionMarkup(markup.nodes);
    return [part];
  },
  media(spec: MotionStudioSpec, markup: MotionMarkup, _scope: Scope, e: Extract<MotionStudioEdit, { op: "media" }>) { setMedia(spec, e.slot, e.swap); return [e.slot, ...usersOf(markup, e.slot)]; },
  offset(spec: MotionStudioSpec, _markup: MotionMarkup, scope: Scope, e: Extract<MotionStudioEdit, { op: "offset" }>) {
    for (const ref of scope.top) {
      const was = spec.offsets[ref] ?? { x: 0, y: 0 }, now = { x: round(was.x + e.by.x), y: round(was.y + e.by.y) };
      if (now.x === 0 && now.y === 0) delete spec.offsets[ref]; else spec.offsets[ref] = now;
    }
    return scope.top;
  },
  rebrand(spec: MotionStudioSpec, markup: MotionMarkup, _scope: Scope, e: Extract<MotionStudioEdit, { op: "rebrand" }>) {
    const touched: string[] = [], brand = e.name !== undefined || Object.keys(e.colors ?? {}).length || Object.keys(e.fonts ?? {}).length ? nameBrand(spec) : spec.brand, was = brand && copy(brand), none = (what: string, id: string, have: object) => refuse(`there is no brand ${what} "${id}"; this piece has ${Object.keys(have).join(", ") || "none"}`);
    if (brand) {
      if (e.name !== undefined) brand.name = e.name;
      for (const [id, value] of Object.entries(e.colors ?? {})) { const own = Object.hasOwn(brand.colors, id) ? brand.colors[id] : undefined; if (own) own.value = value; else none("colour", id, brand.colors); }
      for (const [id, font] of Object.entries(e.fonts ?? {})) { const own = Object.hasOwn(brand.fonts, id) ? brand.fonts[id] : undefined; if (own) brand.fonts[id] = { ...copy(font), ...(font.role === undefined && own.role !== undefined ? { role: own.role } : {}) }; else none("font", id, brand.fonts); }
    }
    if (brand && was) touched.push(...brandUsers(spec, markup, brand.name !== was.name, (list, id) => !same(brand[list][id], was[list][id])));
    for (const [id, value] of Object.entries(e.text ?? {})) { setText(spec, id, value); touched.push(id, ...usersOf(markup, id)); }
    for (const [id, swap] of Object.entries(e.media ?? {})) { setMedia(spec, id, swap); touched.push(id, ...usersOf(markup, id)); }
    spec.rebranded = true;
    return touched;
  },
};

/** The parts whose own style, motion or words use a brand token that has changed. */
function brandUsers(spec: MotionStudioSpec, markup: MotionMarkup, renamed: boolean, changed: (list: "colors" | "fonts", token: string) => boolean): string[] {
  const out: string[] = [], says = (text: unknown) => renamed && typeof text === "string" && text.includes("{brand.name}"), tokenOf = (v: unknown) => (isObject(v) && typeof v.token === "string" ? v.token : undefined);
  const uses = (v: unknown): boolean => { const token = tokenOf(v); return token !== undefined ? changed("colors", token) : Array.isArray(v) ? v.some(uses) : isObject(v) && Object.values(v).some(uses); };
  for (const [ref, { fontFamily, ...style }] of Object.entries(spec.styles)) { const font = tokenOf(fontFamily); if ((font !== undefined && changed("fonts", font)) || uses(style)) out.push(ref); }
  for (const k of spec.tracks) if (k.keys.some((key) => says(key.v) || uses(key.v))) out.push(...("part" in k.target ? [k.target.part] : (markup.groups[k.target.group] ?? [k.target.group]).filter((m) => !("group" in k.target && k.target.except?.includes(m)))));
  const words = (nodes: MotionNode[], part: string | undefined) => { for (const n of nodes) if (typeof n !== "string") words(n.children, n.part ?? part); else if (part !== undefined && says(n)) out.push(part); };
  words(markup.nodes, undefined);
  for (const s of spec.slots) if (s.kind === "text" && says(s.value)) out.push(...usersOf(markup, s.id));
  return out;
}
const usersOf = (markup: MotionMarkup, slot: string) => [...markup.parts].flatMap(([p, { el }]) => (el.slot === slot ? [p] : []));
function slotIn(spec: MotionStudioSpec, id: string): MotionStudioSlot { return spec.slots.find((s) => s.id === id) ?? refuse(`there is no slot "${id}"; this piece has ${spec.slots.map((s) => s.id).join(", ") || "none"}`); }
function setText(spec: MotionStudioSpec, id: string, value: string) {
  const slot = slotIn(spec, id);
  if (slot.kind === "text") slot.value = value; else refuse(`"${id}" is ${slot.kind === "video" ? "a" : "an"} ${slot.kind} slot; swap its media instead`);
}
/** A crop, an in point and a description belong to the old file, so they go with it unless new ones are given. The same file, cropped or described anew, still comes from where it came from. */
function setMedia(spec: MotionStudioSpec, id: string, swap: MotionStudioMediaSwap) {
  const slot = slotIn(spec, id);
  if (slot.kind === "text") return refuse(`"${id}" is a text slot; change its words instead`);
  const picture = swap.alt !== undefined || swap.crop !== undefined || swap.fit !== undefined;
  if (slot.kind === "audio" && picture) refuse(`"${id}" is an audio slot, so it has no alt, crop or fit`);
  if (slot.kind === "image" && (swap.inMs !== undefined || swap.outMs !== undefined)) refuse(`"${id}" is an image slot, so it has no in or out point`);
  if (slot.kind === "audio" && swap.outMs !== undefined) refuse(`"${id}" is an audio slot, so it has no out point`);
  const other = !same(slot.media, swap.media);
  slot.media = copy(swap.media); if (other) slot.provenance = { from: "user" };
  // The crop and the in and out points belong to the file. For the same one, what isn't named stays.
  if (slot.kind !== "image") { if (other) delete slot.inMs; if (swap.inMs !== undefined) slot.inMs = swap.inMs; }
  if (slot.kind !== "audio") {
    if (other || swap.crop === null) delete slot.crop;
    if (swap.crop) slot.crop = copy(swap.crop);
    if (swap.alt !== undefined) slot.alt = swap.alt; else if (other) slot.alt = "";
    if (swap.fit !== undefined) slot.fit = swap.fit;
    if (slot.kind === "video") { if (other || swap.outMs === null) delete slot.outMs; if (swap.outMs != null) slot.outMs = swap.outMs; }
  }
  if (other && spec.report.reused.some((r) => r.slot === id)) spec.report.reused = spec.report.reused.filter((r) => r.slot !== id);
}

// Scoped patch

/** All that a scoped patch must leave alone, written out so that it can be compared. Labels are for the refusal. */
function outside(spec: MotionStudioSpec, markup: MotionMarkup, inside: (ref: string) => boolean, freeSlots: Set<string>, marks: Map<string, number>): Record<string, string> {
  const out: Record<string, string> = {}, members = membersIn(spec, markup);
  const shell = (nodes: MotionNode[]): MotionNode[] => nodes.map((n) => (typeof n === "string" ? n : n.part !== undefined && inside(n.part) ? { tag: "span", part: n.part, attrs: [], children: [] } : { ...n, children: shell(n.children) }));
  out["the markup around the selection"] = writeMotionMarkup(shell(markup.nodes));
  for (const section of ["styles", "fit", "splits", "offsets"] as const) for (const [ref, v] of Object.entries(spec[section] ?? {})) if (!inside(ref)) out[`${section} of "${ref}"`] = JSON.stringify(v);
  const moves = new Map<string, string[]>();
  for (const k of spec.tracks) {
    // One number stands for the whole track, so that a large group does not write its keys out once for every member.
    const text = JSON.stringify([k.id, "group" in k.target ? k.target.group : null, k.prop, k.keys, k.source]), mark = marks.get(text) ?? marks.size;
    marks.set(text, mark);
    for (const { part, delay } of moversOf(k, members)) if (!inside(part)) { const list = moves.get(part); if (list) list.push(`${mark} ${delay}`); else moves.set(part, [`${mark} ${delay}`]); }
  }
  for (const [m, list] of moves) out[`motion of "${m}"`] = list.join();
  // The name of a selected part may leave the list of a slot, when the part itself is taken out.
  for (const s of spec.slots) if (!freeSlots.has(s.id)) out[`slot "${s.id}"`] = JSON.stringify("alreadyShows" in s ? { ...s, alreadyShows: s.alreadyShows?.filter((p) => !inside(p)) } : s);
  const { html: _h, styles: _s, fit: _f, splits: _p, offsets: _o, tracks: _t, slots: _l, report: _r, ...whole } = spec;
  out["the settings of the whole piece"] = JSON.stringify(whole);
  return out;
}

function patchParts(spec: MotionStudioSpec, markup: MotionMarkup, scope: Scope, patch: MotionStudioScopedPatch): { touched: string[]; inside: (ref: string) => boolean; freeSlots: Set<string> } {
  const need = (ref: string, what: string) => { if (!scope.has(ref) && !fresh.has(baseOf(ref))) refuse(`${what} "${ref}" is outside the selection (${scope.top.join(", ")}); change only the selected parts and what is inside them`); };
  const fresh = new Set<string>(), touched = new Set<string>(), before = new Set(markup.parts.keys());
  if (patch.html) {
    for (const [part, html] of Object.entries(patch.html)) {
      need(part, "part");
      const info = markup.parts.get(part) ?? refuse(`there is no part "${part}"`), { markup: piece, issues } = readMotionMarkup(html);
      if (issues.length) refuse(issues.map((i) => i.message).join("\n"));
      const root = piece.nodes[0];
      if (piece.nodes.length !== 1 || typeof root === "string" || root?.part !== part) return refuse(`the new markup for "${part}" must be one element with data-part="${part}"`);
      const old = new Set(partsWithin(info.el));
      for (const p of piece.parts.keys()) if (!old.has(p)) { if (before.has(p)) refuse(`"${p}" is already the name of a part outside "${part}"; pick another name`); fresh.add(p); }
      Object.assign(info.el, { group: undefined, slot: undefined }, root);
      touched.add(part);
    }
    spec.html = writeMotionMarkup(markup.nodes);
    markup = readMotionMarkup(spec.html).markup;
    // What moved or styled a part that is gone goes with it.
    const gone = (ref: string) => before.has(baseOf(ref)) && !markup.parts.has(baseOf(ref));
    for (const map of [spec.styles, spec.fit, spec.offsets, spec.splits ?? {}] as Record<string, unknown>[]) for (const ref of Object.keys(map)) if (gone(ref)) delete map[ref];
    spec.tracks = spec.tracks.filter((k) => !("part" in k.target && gone(k.target.part)));
    for (const s of spec.slots) if ("alreadyShows" in s && s.alreadyShows?.some(gone)) { const left = s.alreadyShows.filter((p) => !gone(p)); if (left.length) s.alreadyShows = left; else delete s.alreadyShows; }
  }
  const inside = (ref: string) => scope.has(ref) || fresh.has(baseOf(ref));
  const put = <T>(map: Record<string, T>, changes: Record<string, T | null> | undefined, what: string) => {
    for (const [ref, v] of Object.entries(changes ?? {})) { need(ref, what); if (v === null) delete map[ref]; else map[ref] = copy(v); touched.add(ref); }
  };
  put(spec.styles, patch.styles, "the style of"); put(spec.fit, patch.fit, "the fit of"); put(spec.offsets, patch.offsets, "the offset of");
  if (patch.splits) { const splits = { ...spec.splits }; put(splits, patch.splits, "the split of"); if (Object.keys(splits).length) spec.splits = splits; else delete spec.splits; }

  const members = membersIn(spec, markup), covers = (k: MotionStudioTrack) => moversOf(k, members).map((m) => m.part);
  /** The split text a track belongs to. It owns the track even when it has no letters now. */
  const textOf = (k: MotionStudioTrack) => ("group" in k.target && isSplit(spec, k.target.group) ? k.target.group : undefined);
  /** Takes the selection out of a track. True when the track has nobody left to move, now or with later copy. */
  const leave = (k: MotionStudioTrack, who: string[]): boolean => {
    const text = textOf(k), empty = covers(k).every((m) => who.includes(m)) && (text === undefined || inside(text));
    if (!empty && "group" in k.target) k.target = { group: k.target.group, except: [...(k.target.except ?? []), ...who] };
    return empty;
  };
  for (const id of patch.removeTracks ?? []) {
    const k = spec.tracks.find((x) => x.id === id) ?? refuse(`there is no track "${id}" to remove`), mine = covers(k).filter(inside), text = textOf(k);
    if (!mine.length && (text === undefined || !inside(text))) refuse(`track "${id}" does not move the selection; leave it`);
    if (leave(k, mine)) spec.tracks = spec.tracks.filter((x) => x !== k);
    for (const m of mine) touched.add(m);
  }
  for (const track of patch.setTracks ?? []) {
    const k = copy(track), who = covers(k), stray = who.find((m) => !inside(m)), text = textOf(k), at = spec.tracks.findIndex((x) => x.id === k.id), old = spec.tracks[at];
    if (text !== undefined && !inside(text)) refuse(`track "${k.id}" targets the group "${text}", which also moves letters or words that later copy adds; select "${text}", or target the selected members one by one`);
    if (stray !== undefined) refuse(`track "${k.id}" also moves "${stray}", which is outside the selection; target the selected parts one by one`);
    if (old) {
      const was = textOf(old), other = was !== undefined && !inside(was) ? was : covers(old).find((m) => !inside(m));
      if (other !== undefined) refuse(`track "${k.id}" is shared with "${other}", which is outside the selection; give the new track its own id and target the selected part`);
      spec.tracks[at] = k;
    } else spec.tracks.push(k);
    const from = k.keys[0]?.t ?? 0, to = k.keys[k.keys.length - 1]?.t ?? 0;
    if ("part" in k.target) {
      const { part } = k.target;
      spec.tracks = spec.tracks.filter((x) => {
        if (x === k || x.prop !== k.prop || !("group" in x.target)) return true;
        const mover = moversOf(x, members).find((m) => m.part === part);
        if (!mover) return true;
        const a = (x.keys[0]?.t ?? 0) + mover.delay, b = (x.keys[x.keys.length - 1]?.t ?? 0) + mover.delay;
        return !(from < b && a < to || from === a) || !leave(x, [part]);
      });
    }
    for (const m of who) touched.add(m);
  }
  const freeSlots = new Set<string>();
  for (const slot of patch.slots ?? []) {
    if (slot.kind === "audio") refuse(`slot "${slot.id}" is sound, which belongs to the whole piece; a patch of some parts cannot add or change it`);
    const at = spec.slots.findIndex((s) => s.id === slot.id), stray = usersOf(markup, slot.id).find((p) => !inside(p));
    if (stray !== undefined) refuse(`slot "${slot.id}" is also used by "${stray}", which is outside the selection; add a new slot instead`);
    if (at >= 0 && !usersOf(markup, slot.id).length) refuse(`slot "${slot.id}" is not used by the selection; leave it`);
    const old = spec.slots[at];
    if (old && !same("media" in old ? old.media : null, "media" in slot ? slot.media : null)) spec.report.reused = spec.report.reused.filter((r) => r.slot !== slot.id);
    if (old) spec.slots[at] = copy(slot); else spec.slots.push(copy(slot));
    freeSlots.add(slot.id); touched.add(slot.id);
  }
  return { touched: [...touched], inside, freeSlots };
}

// Timing after new copy

/** Says so when new words change how long a staggered move takes. The stagger is kept, so the length follows the copy. */
function timingWarnings(before: MotionStudioSpec, after: MotionStudioSpec): MotionIssue[] {
  const a = motionLandings(before, readMotionMarkup(before.html).markup), b = motionLandings(after, readMotionMarkup(after.html).markup);
  return b.flatMap((now) => {
    const id = after.tracks[now.track]?.id, was = a.find((x) => before.tracks[x.track]?.id === id);
    if (!was || was.members === now.members || Math.abs(was.lastMs - now.lastMs) < 0.5) return [];
    return [{ path: `tracks.${now.track}`, part: now.group, message: `${now.group}: ${now.prop} now finishes at ${Math.round(now.lastMs)} ms instead of ${Math.round(was.lastMs)} ms, because the copy went from ${plural(was.members, "piece")} to ${now.members} at the same stagger` }];
  });
}
/** Says so when new media has no description, or, after a patch, still has that of the old one. */
function altWarnings(before: MotionStudioSpec, after: MotionStudioSpec, patched: boolean): MotionIssue[] {
  return after.slots.flatMap((s, i) => {
    const was = before.slots.find((x) => x.id === s.id);
    if (s.kind === "text" || s.kind === "audio" || !s.media || !was || was.kind !== s.kind || same(was.media, s.media)) return [];
    if (!s.alt) return [{ path: `slots.${i}.alt`, message: `slot "${s.id}" has no alt text: the old one described the ${s.kind} that was replaced. Say what the new one shows, for people who cannot see it` }];
    return patched && was.alt === s.alt ? [{ path: `slots.${i}.alt`, message: `slot "${s.id}" still has the alt text of the old ${s.kind}: "${s.alt}"` }] : [];
  });
}

/**
 * What an edit does to the parts the reference's own pixels already show. New words or a new picture in one cannot be
 * seen yet while those pixels are there. And once they are replaced, a part that shows again may itself be a cut.
 */
function coveredWarnings(before: MotionStudioSpec, after: MotionStudioSpec): MotionIssue[] {
  const by = new Map<string, string[]>(), was = readMotionMarkup(before.html).markup, now = readMotionMarkup(after.html).markup;
  for (const [slot, parts] of Object.entries(coveredParts(after, now))) for (const part of parts) by.set(part, [...(by.get(part) ?? []), slot]);
  const hidden = (spec: MotionStudioSpec, markup: MotionMarkup) => new Set(Object.values(coveredParts(spec, markup)).flat().flatMap((p) => { const info = markup.parts.get(p); return info ? partsWithin(info.el) : []; }));
  const old = hidden(before, was), still = hidden(after, now);
  const cuts = [...old].filter((p) => !still.has(p)).flatMap((part) => { const id = now.parts.get(part)?.el.slot, s = after.slots.find((x) => x.id === id); return s && (s.kind === "image" || s.kind === "video") && s.media && s.provenance.from === "reference" ? [{ part, plain: s.kind === "image" && !!s.provenance.cutout }] : []; });
  const list = cuts.slice(0, 6).map((c) => `"${c.part}"`).join(", ") + (cuts.length > 6 ? ` and ${cuts.length - 6} more` : ""), one = cuts.length === 1;
  const shows: MotionIssue[] = cuts.length ? [{ path: "slots", part: cuts[0]!.part, message: `${list} now ${one ? "shows" : "show"}, and ${one ? "is" : "are"} still cut from the original${cuts.every((c) => c.plain) ? "" : `, with the old background around ${one ? "it" : "them"}`}. Replace ${one ? "it" : "them"} too` }] : [];
  const media = (spec: MotionStudioSpec, markup: MotionMarkup, part: string) => { const info = markup.parts.get(part); return (info ? partsWithin(info.el) : []).map((p) => { const s = spec.slots.find((x) => x.id === markup.parts.get(p)?.el.slot); return s && "media" in s ? s.media : null; }); };
  const says = (spec: MotionStudioSpec, markup: MotionMarkup, part: string) => {
    const info = markup.parts.get(part), inside = info ? partsWithin(info.el) : [], members = membersIn(spec, markup);
    return [...inside.map((p) => copyOf(spec, markup.parts.get(p)!.el)), ...spec.tracks.filter((k) => k.prop === "text" && moversOf(k, members).some((m) => inside.includes(m.part))).flatMap((k) => k.keys.map((key) => brandText(spec, String(key.v))))];
  };
  return [...shows, ...[...by].flatMap(([part, slots]) => {
    const words = !same(says(before, was, part), says(after, now, part));
    if (!words && same(media(before, was, part), media(after, now, part))) return [];
    const what = after.slots.some((s) => s.kind === "video" && slots.includes(s.id)) ? "footage" : "picture", where = slots.map((s) => `"${s}"`).join(" and ");
    return [{ path: "slots", part, message: words ? `the new words of "${part}" do not show yet: the ${what} in ${where} is cut from the original and has the old words in it. They show once that ${what} is replaced`
      : `the new media of "${part}" does not show yet: the ${what} in ${where} is cut from the original and has the old one in it. It shows once that ${what} is replaced` }];
  })];
}

/** Applies one edit to a spec that has passed validation. A refused edit changes nothing and says why. */
export function applyMotionEdit(spec: MotionStudioSpec, edit: MotionStudioEdit): MotionEditResult {
  try {
    const next = copy(spec), { markup, issues } = readMotionMarkup(next.html);
    if (issues.length) refuse(issues[0]!.message);
    const scope = scopeOf(next, markup, "parts" in edit ? edit.parts : []);
    let touched: string[];
    if (edit.op === "patch") {
      const done = patchParts(next, markup, scope, edit.patch), after = readMotionMarkup(next.html).markup;
      const marks = new Map<string, number>(), a = outside(spec, readMotionMarkup(spec.html).markup, done.inside, done.freeSlots, marks), b = outside(next, after, done.inside, done.freeSlots, marks);
      const moved = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);
      if (moved.length) refuse(`this patch would also change ${moved.slice(0, 5).join(", ")}, which ${moved.length === 1 ? "is" : "are"} outside the selection (${scope.top.join(", ")})`);
      next.report = completeReport(next);
      touched = done.touched;
    } else touched = (byOp[edit.op] as (s: MotionStudioSpec, m: MotionMarkup, p: Scope, e: MotionStudioEdit) => string[])(next, markup, scope, edit);
    const checked = validateMotionSpec(next);
    if (!checked.ok) return refuse(checked.errors.slice(0, 8).map((x) => x.message).join("\n"));
    const known = new Set(edit.op === "copy" || edit.op === "rebrand" || edit.op === "patch" ? (() => { const was = validateMotionSpec(spec); return was.warnings.map((w) => w.message); })() : []);
    const fresh = checked.warnings.filter((w) => !known.has(w.message));
    let warnings = [...coveredWarnings(spec, next), ...timingWarnings(spec, next), ...altWarnings(spec, next, edit.op === "patch"), ...fresh];
    if (edit.op === "rebrand") {
      // Last, because all of the above goes by the old ids.
      const ids = forgetWords(spec, next), again = ids.size ? validateMotionSpec(next) : checked, to = (ref: string) => ref.replace(/^[^.]+/, (id) => ids.get(id) ?? id);
      if (!again.ok) return refuse(again.errors.slice(0, 8).map((x) => x.message).join("\n"));
      touched = touched.map(to);
      if (ids.size) warnings = warnings.map((w) => ({ ...w, ...(w.part === undefined ? {} : { part: to(w.part) }), message: w.message.replace(/[A-Za-z][\w-]*/g, (id) => ids.get(id) ?? id) }));
      next.report = reportBefore(next.report);
    }
    return { ok: true, spec: next, undo: { changes: changesBack(next, spec) }, touched: [...new Set(touched)], warnings };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, error: e.message };
    throw e;
  }
}
