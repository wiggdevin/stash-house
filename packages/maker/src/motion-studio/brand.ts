// A piece's brand: read from its own colours and fonts when it names none, and the old brand's words taken out of the
// names and notes that people do not see in the picture but do find in an export. Neither changes a number.
import { MOTION_STUDIO_LIMITS, isMotionStudioColorProp, MOTION_STUDIO_COLOR_PROPS, type MotionStudioBrand, type MotionStudioColor, type MotionStudioSpec } from "@stash/schema";
import { readMotionMarkup, writeMotionMarkup, type MotionNode } from "./markup";

const full = (color: string) => { const c = color.toLowerCase(); return /^#[0-9a-f]{3,4}$/.test(c) ? c.replace(/[0-9a-f]/g, "$&$&") : c; };
const tidy = (stack: string) => stack.split(",").map((f) => f.trim().replace(/^(["'])(.*)\1$/, "$2").toLowerCase()).join();

/** Hands every colour and font of the piece to `color` and `font`, and puts back what they return. */
function eachLook(spec: MotionStudioSpec, color: (c: MotionStudioColor) => MotionStudioColor, font: (f: NonNullable<MotionStudioSpec["styles"][string]["fontFamily"]>) => typeof f): void {
  spec.background = color(spec.background);
  for (const style of Object.values(spec.styles)) {
    for (const p of MOTION_STUDIO_COLOR_PROPS) if (style[p] !== undefined) style[p] = color(style[p]);
    for (const s of [...(style.shadows ?? []), ...(style.textShadow ? [style.textShadow] : [])]) s.color = color(s.color);
    if (style.fontFamily !== undefined) style.fontFamily = font(style.fontFamily);
  }
  for (const k of spec.tracks) if (isMotionStudioColorProp(k.prop)) for (const key of k.keys) if (typeof key.v !== "number") key.v = color(key.v);
}

const UNNAMED = "Unnamed brand";
const read = new WeakMap<MotionStudioSpec, MotionStudioBrand>();
/** The brand of a piece. One that names none has the colours and fonts it is drawn with: `color-1`, `font-1`, in the order they appear. */
export function brandOf(spec: MotionStudioSpec): MotionStudioBrand {
  if (spec.brand) return spec.brand;
  const known = read.get(spec);
  if (known) return known;
  const colors = new Map<string, string>(), fonts = new Map<string, string>(), room = MOTION_STUDIO_LIMITS.maxTokens;
  eachLook(spec, (c) => { if (typeof c === "string" && c !== "transparent" && !colors.has(full(c)) && colors.size < room) colors.set(full(c), c); return c; },
    (f) => { if (typeof f === "string" && !fonts.has(tidy(f)) && fonts.size < room) fonts.set(tidy(f), f); return f; });
  const brand: MotionStudioBrand = {
    name: UNNAMED, colors: Object.fromEntries([...colors.values()].map((value, i) => [`color-${i + 1}`, { value, role: String(i + 1) }])),
    fonts: Object.fromEntries([...fonts.values()].map((stack, i) => [`font-${i + 1}`, { stack, role: String(i + 1) }])),
  };
  read.set(spec, brand);
  return brand;
}
/** Writes that brand into a piece that names none: every colour and font becomes a token with the same value. */
export function nameBrand(spec: MotionStudioSpec): MotionStudioBrand {
  if (spec.brand) return spec.brand;
  const brand = structuredClone(brandOf(spec)), colors = new Map(Object.entries(brand.colors).map(([token, c]) => [full(c.value), token])), fonts = new Map(Object.entries(brand.fonts).map(([token, f]) => [tidy(f.stack), token]));
  const tokens = (list: Map<string, string>, id: string) => { const token = list.get(id); return token === undefined ? undefined : { token }; };
  eachLook(spec, (c) => (typeof c === "string" ? (tokens(colors, full(c)) ?? c) : c), (f) => (typeof f === "string" ? (tokens(fonts, tidy(f)) ?? f) : f));
  return (spec.brand = brand);
}

/** Words that name nothing. Copy is full of them, and so are the notes, where they must stay. */
const PLAIN = new Set("a an and are all as at be but by can do each every few first for from get go good has have how if in into is it its just last less make many more most new next no not now of off on one only or our out over so than that the their them then there these they this those to too two up us was we were what when where which who why will with you your".split(" "));
const keyOf = (word: string) => word.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const wordsIn = (text: string) => text.split(/\s+/).filter((w) => keyOf(w));
const named = (spec: MotionStudioSpec, text: string) => text.replaceAll("{brand.name}", () => spec.brand?.name ?? "");
interface Gone { n: number; to: string; lower: boolean }

/** The words the piece no longer shows, each with what stands in its place. */
function goneWords(was: MotionStudioSpec, now: MotionStudioSpec): Map<string, Gone> {
  const texts: [string, string][] = [], shown = new Set<string>(), show = (text: string) => { for (const w of wordsIn(named(now, text))) shown.add(keyOf(w)); };
  if (was.brand && now.brand && was.brand.name !== UNNAMED) texts.push([was.brand.name, now.brand.name]);
  now.slots.forEach((s, i) => { const old = was.slots[i]; if (s.kind === "text" && old?.kind === "text") { texts.push([named(was, old.value), named(now, s.value)]); show(s.value); } });
  for (const k of now.tracks) if (k.prop === "text") for (const key of k.keys) show(String(key.v));
  const inside = (nodes: readonly MotionNode[]) => { for (const n of nodes) if (typeof n === "string") show(n); else inside(n.children); };
  inside(readMotionMarkup(now.html).markup.nodes);
  if (now.brand) show(now.brand.name);
  const gone = new Map<string, Gone>();
  for (const [from, to] of texts) {
    if (from === to) continue;
    const old = wordsIn(from), next = wordsIn(to);
    old.forEach((word, i) => {
      const key = keyOf(word), lower = word === word.toLowerCase();
      // In "Half price", price is no name: it would have a capital.
      if ((lower && old.length > 1) || key.length < 3 || PLAIN.has(key) || shown.has(key) || gone.has(key)) return;
      gone.set(key, { n: gone.size + 1, to: (i === old.length - 1 ? next.slice(Math.min(i, next.length - 1)) : next.slice(Math.min(i, next.length - 1)).slice(0, 1)).join(" "), lower });
    });
  }
  return gone;
}

/** The report was written about the piece before its rebrand, colours and all, so each line of it says so. Once is enough. */
export function reportBefore(report: MotionStudioSpec["report"]): MotionStudioSpec["report"] {
  const say = (text: string) => (text.startsWith(BEFORE) ? text : (BEFORE + text).slice(0, 300).trim());
  return { ...report, recreated: report.recreated.map(say), notRecreated: report.notRecreated.map((x) => ({ ...x, what: say(x.what) })) };
}
const BEFORE = "Before the rebrand: ";

/**
 * After a rebrand: takes the words the piece no longer shows out of its ids, marker labels and notes. An id gets
 * `word-1` in their place, everywhere it is used. Returns the new name of each id that changed.
 */
export function forgetWords(was: MotionStudioSpec, spec: MotionStudioSpec): Map<string, string> {
  const gone = goneWords(was, spec), ids = new Map<string, string>();
  if (!gone.size) return ids;

  // Notes
  const cased = (seen: string, { to }: Gone) => (seen === seen.toUpperCase() ? to.toUpperCase() : to.toLowerCase().replace(/(^|\s)\p{L}/gu, (c) => c.toUpperCase()));
  const find = (text: string, on: (seen: string, word: Gone, tail: string) => string) => text.replace(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’]*/gu, (seen) => {
    for (const tail of ["", ...(/['’]s$/i.test(seen) ? [seen.slice(-2)] : [])]) {
      const own = seen.slice(0, seen.length - tail.length), word = gone.get(keyOf(own));
      if (word && (word.lower || own[0] !== own[0]!.toLowerCase())) return on(own, word, tail);
    }
    return seen;
  });
  const note = (text: string, max: number) => { const out = find(text, (seen, word, tail) => cased(seen, word) + tail); return out === text ? text : out.replace(/(^|\s)(\S+)(?: \2)+(?!\S)/g, "$1$2").slice(0, max).trim() || "Text"; };
  /** What a label says about the old words ("Name, orange") need not hold for the new ones, so only the words stay. */
  const label = (text: string, max: number) => { const found: string[] = []; find(text, (seen, word) => { const to = cased(seen, word); if (to && !found.includes(to)) found.push(to); return ""; }); return found.length ? found.join(" ").slice(0, max).trim() : text; };
  if (spec.title !== undefined) spec.title = note(spec.title, 120);
  for (const m of spec.markers) m.label = label(m.label, 80);
  for (const s of spec.scenes ?? []) s.name = label(s.name, 80);
  for (const s of spec.slots) { if (s.label) s.label = label(s.label, 80); if ((s.kind === "image" || s.kind === "video") && s.alt) s.alt = note(s.alt, 500); }
  for (const k of spec.tracks) if (k.source.method) k.source.method = note(k.source.method, 200);
  for (const t of [...Object.values(spec.brand?.colors ?? {}), ...Object.values(spec.brand?.fonts ?? {})]) if (t.role) t.role = note(t.role, 80);
  // The report tells of the piece as it was, so the new words would make it untrue there. An old one gets its number, as in the ids.
  const told = (text: string, max: number) => find(text, (_, { n }, tail) => `word ${n}${tail}`).slice(0, max).trim();
  spec.report = {
    ...spec.report, recreated: spec.report.recreated.map((x) => told(x, 300)), reused: spec.report.reused.map((x) => ({ ...x, what: told(x.what, 300) })),
    notRecreated: spec.report.notRecreated.map((x) => ({ what: told(x.what, 300), why: told(x.why, 500) })),
  };

  // Ids
  const { markup } = readMotionMarkup(spec.html), every = new Set<string>([
    ...markup.parts.keys(), ...Object.keys(markup.groups), ...[...spec.tracks, ...spec.slots, ...spec.markers, ...spec.interactions, ...(spec.scenes ?? [])].map((x) => x.id), ...Object.keys(spec.brand?.colors ?? {}), ...Object.keys(spec.brand?.fonts ?? {}),
  ]), taken = new Set(every);
  for (const id of every) {
    const pieces = [...id.matchAll(/[A-Z]?[a-z]+|[A-Z]+|\d+/g)];
    let out = "", from = 0;
    for (let i = 0; i < pieces.length; i++) for (let j = pieces.length; j > i; j--) {
      const word = gone.get(pieces.slice(i, j).join("").toLowerCase()), last = pieces[j - 1]!;
      if (!word) continue;
      out += `${id.slice(from, pieces[i]!.index)}word-${word.n}`; from = last.index + last[0].length; i = j - 1;
      break;
    }
    if (!from) continue;
    const base = (out + id.slice(from)).slice(0, 60);
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    taken.add(name); ids.set(id, name);
  }
  if (!ids.size) return ids;
  const to = (id: string) => ids.get(id) ?? id, ref = (r: string) => { const [part, ...member] = r.split("."); return [to(part!), ...member].join("."); };
  const keys = <T>(map: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(map).map(([k, v]) => [ref(k), v]));
  const rename = (nodes: MotionNode[]) => { for (const n of nodes) if (typeof n !== "string") { for (const k of ["part", "group", "slot"] as const) if (n[k] !== undefined) n[k] = to(n[k]); rename(n.children); } };
  rename(markup.nodes); spec.html = writeMotionMarkup(markup.nodes);
  spec.styles = keys(spec.styles); spec.fit = keys(spec.fit); spec.offsets = keys(spec.offsets);
  if (spec.splits) spec.splits = keys(spec.splits);
  for (const list of [spec.tracks, spec.slots, spec.markers, spec.interactions, spec.scenes ?? []]) for (const x of list) x.id = to(x.id);
  for (const { target } of spec.tracks) if ("part" in target) target.part = ref(target.part); else { target.group = to(target.group); if (target.except) target.except = target.except.map(ref); }
  for (const x of spec.interactions) { x.from = to(x.from); x.to = to(x.to); if (x.part !== undefined) x.part = ref(x.part); if (x.owns) x.owns = x.owns.map(ref); }
  for (const s of spec.scenes ?? []) s.parts = s.parts.map(to);
  for (const s of spec.slots) if ((s.kind === "image" || s.kind === "video") && s.alreadyShows) s.alreadyShows = s.alreadyShows.map(to);
  if (spec.stillAt !== undefined) spec.stillAt = to(spec.stillAt);
  for (const r of spec.report.reused) r.slot = to(r.slot);
  if (spec.brand) {
    spec.brand.colors = keys(spec.brand.colors); spec.brand.fonts = keys(spec.brand.fonts);
    if (spec.brand.logo !== undefined) spec.brand.logo = to(spec.brand.logo);
    const token = <T>(v: T): T => (typeof v === "object" && v !== null && "token" in v ? ({ token: to(String(v.token)) } as T) : v);
    eachLook(spec, token, token);
  }
  return ids;
}
