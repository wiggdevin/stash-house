/**
 * Decides whether a document may be played. What it returns is rebuilt: markup from the parse, and the reused list
 * completed. Messages are read by the model that wrote the document.
 */
import { MOTION_STUDIO_LIMITS, MotionStudioSpecSchema, motionStudioBytes, type MediaRef, type MotionStudioSpec } from "@stash/schema";
import { alreadyShown, copyOf, memberCounts, membersIn, motionLandings, moversOf } from "./compile";
import { fontsLeftBehind } from "./fonts";
import { isMediaTag, partsWithin, readMotionMarkup, writeMotionMarkup, type MotionIssue, type MotionMarkup } from "./markup";
import { countMembers } from "./runtime";

export type MotionValidation = { ok: true; spec: MotionStudioSpec; warnings: MotionIssue[] } | { ok: false; errors: MotionIssue[]; warnings: MotionIssue[] };
const MAX_ISSUES = 60, MAX_EMPTY = MOTION_STUDIO_LIMITS.maxEmpty;
const STRETCH_STYLES = new Set(["x", "y", "width", "height", "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "textTransform", "fontVariantNumeric", "color", "textShadow", "opacity", "blur", "zIndex", "mixBlendMode", "cursor", "pointerEvents"]);
const STRETCH_TRACKS = new Set(["x", "y", "width", "height", "opacity", "blur", "order", "color", "text"]);
const mediaName = (m: MediaRef): string => (m.root === "remote" ? (m.url.split(/[?#]/, 1)[0] ?? "") : m.path);

interface ZodIssueLike { path: PropertyKey[]; message: string; code?: string; keys?: string[]; issues?: ZodIssueLike[]; errors?: ZodIssueLike[][] }
/** One plain message per problem. Zod nests the reason for a bad record key and for a union that nothing matched. */
function flatten(issue: ZodIssueLike, base: PropertyKey[] = []): { path: PropertyKey[]; message: string }[] {
  const path = [...base, ...issue.path];
  if ((issue.code === "invalid_key" || issue.code === "invalid_element") && issue.issues?.length) return issue.issues.flatMap((x) => flatten(x, path));
  if (issue.code === "unrecognized_keys") return [{ path, message: `${(issue.keys ?? []).map((k) => `"${k}"`).join(", ")} ${issue.keys?.length === 1 ? "is not a field" : "are not fields"} here; remove ${issue.keys?.length === 1 ? "it" : "them"}` }];
  return [{ path, message: issue.message }];
}
function partAt(input: unknown, path: PropertyKey[]): string | undefined {
  const [section, key] = path;
  if (typeof key === "string" && ["styles", "fit", "splits", "offsets"].includes(String(section))) return key;
  if (section !== "tracks" || typeof key !== "number") return undefined;
  const target = (input as { tracks?: { target?: { part?: unknown; group?: unknown } }[] } | null)?.tracks?.[key]?.target, name = target?.part ?? target?.group;
  return typeof name === "string" ? name : undefined;
}

function sizeProblem(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  try { const bytes = motionStudioBytes(input), max = MOTION_STUDIO_LIMITS.maxBytes; return bytes > max ? `the spec is ${bytes} bytes and may be ${max}; use fewer keys per track and group tracks with stagger` : null; } catch { return "the spec must be plain JSON"; }
}

export function validateMotionSpec(input: unknown): MotionValidation {
  // Size comes first, so that nothing below ever works through a huge document.
  const size = sizeProblem(input);
  if (size) return { ok: false, errors: [{ path: "", message: size }], warnings: [] };
  const parsed = MotionStudioSpecSchema.safeParse(input);
  if (!parsed.success) {
    const errors = (parsed.error.issues as ZodIssueLike[]).flatMap((i) => flatten(i)).slice(0, MAX_ISSUES).map(({ path, message }): MotionIssue => {
      const part = partAt(input, path), at = path.map(String).join(".");
      return { path: at, ...(part === undefined ? {} : { part }), message: `${part === undefined ? at || "spec" : `${part} (${at})`}: ${message}` };
    });
    return { ok: false, errors, warnings: [] };
  }
  const { markup, issues } = readMotionMarkup(parsed.data.html);
  if (issues.length) return { ok: false, errors: issues.slice(0, MAX_ISSUES), warnings: [] };
  const spec: MotionStudioSpec = { ...parsed.data, html: writeMotionMarkup(markup.nodes), report: completeReport(parsed.data) };
  const { errors, warnings } = check(spec, markup);
  return errors.length ? { ok: false, errors: errors.slice(0, MAX_ISSUES), warnings } : { ok: true, spec, warnings: warnings.slice(0, MAX_ISSUES) };
}

/** What people read for a picture: its label, else what it shows, else its id in words ("rec-dot-img" is "Rec dot"). */
const pictureName = (s: { id: string; label?: string; alt?: string }) => {
  const words = s.id.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ").trim(), name = s.label?.trim() || s.alt?.trim().slice(0, 80) || words.replace(/(?<=\S) (?:img|image|picture|pic|slot)$/i, "") || s.id;
  return name[0]!.toUpperCase() + name.slice(1);
};

/** The pictures of a rebranded piece that were cut from the reference: they still show the original, so somebody has to replace them. */
export const originalsLeft = (spec: Pick<MotionStudioSpec, "rebranded" | "slots">): { slot: string; label: string }[] =>
  spec.rebranded ? spec.slots.flatMap((s) => ((s.kind === "image" || s.kind === "video") && s.media && s.provenance.from === "reference" ? [{ slot: s.id, label: pictureName(s) }] : [])) : [];

/** Names every slot filled from the reference as reused, whatever the writer of the report left out. Each slot of the piece is named once at most, so the list always fits the schema. */
export function completeReport(spec: MotionStudioSpec): MotionStudioSpec["report"] {
  const { reused } = spec.report, named = new Set(reused.map((r) => r.slot));
  const kept = reused.filter((r, i) => reused.findIndex((o) => o.slot === r.slot) === i);
  const missing = spec.slots.filter((s) => (s.kind === "image" || s.kind === "video") && s.media && s.provenance.from === "reference" && !named.has(s.id));
  return missing.length || kept.length < reused.length ? { ...spec.report, reused: [...kept, ...missing.map((s) => ({ slot: s.id, what: `${pictureName(s)}, cut from the original video` }))] } : spec.report;
}

function check(spec: MotionStudioSpec, markup: MotionMarkup): { errors: MotionIssue[]; warnings: MotionIssue[] } {
  const errors: MotionIssue[] = [], warnings: MotionIssue[] = [];
  const say = (list: MotionIssue[], path: string, part: string | undefined, message: string) => list.push({ path, ...(part === undefined ? {} : { part }), message: part === undefined ? message : `${part}: ${message}` });
  const bad = (path: string, part: string | undefined, message: string) => say(errors, path, part, message), warn = (path: string, part: string | undefined, message: string) => say(warnings, path, part, message);
  const { parts, groups } = markup, splits = spec.splits ?? {}, counts = memberCounts(spec, markup), members = membersIn(spec, markup), slots = new Map(spec.slots.map((s) => [s.id, s]));

  for (const { family, instead } of fontsLeftBehind(spec)) warn("styles", undefined, `the font "${family}" cannot travel with the piece, so ${instead} is shown instead, here and in every export; the lettering looks different`);

  // Names
  const known = (ref: string, path: string): boolean => {
    const dot = ref.indexOf(".");
    if (dot < 0) { if (parts.has(ref)) return true; bad(path, ref, `there is no element with data-part="${ref}"; add it to the markup or remove this`); return false; }
    const base = ref.slice(0, dot), index = Number(ref.slice(dot + 1));
    if (!Object.hasOwn(splits, base)) { bad(path, ref, `"${base}" is not split; add it to splits, or name the whole part`); return false; }
    if (index >= (counts[base] ?? 0)) warn(path, ref, `this member does not exist with the copy "${base}" has now (${counts[base] ?? 0} in all), so it does nothing`);
    return true;
  };
  for (const section of ["styles", "fit", "offsets", "splits"] as const) for (const ref of Object.keys(spec[section] ?? {})) known(ref, `${section}.${ref}`);
  spec.scenes?.forEach((s, i) => s.parts.forEach((p, j) => known(p, `scenes.${i}.parts.${j}`)));
  spec.interactions.forEach((x, i) => { if (x.part) known(x.part, `interactions.${i}.part`); });
  for (const [group, members] of Object.entries(groups)) {
    if (Object.hasOwn(splits, group)) bad("html", group, "this is the name of a data-group and of a split part; rename the group");
    if (members.length > MOTION_STUDIO_LIMITS.maxMembers) bad("html", group, `the group has ${members.length} members and ${MOTION_STUDIO_LIMITS.maxMembers} are allowed; make smaller groups`);
  }
  let total = parts.size;
  for (const [part, n] of Object.entries(counts)) { total += n; if (n > MOTION_STUDIO_LIMITS.maxMembers) bad(`splits.${part}`, part, `it splits into ${n} pieces and ${MOTION_STUDIO_LIMITS.maxMembers} are allowed; split by words, or shorten the copy`); }
  const stretched = Object.values(spec.fit).filter((f) => f.mode === "stretch").length;
  if (stretched > MOTION_STUDIO_LIMITS.maxStretched) bad("fit", undefined, `${stretched} texts are stretched and ${MOTION_STUDIO_LIMITS.maxStretched} are allowed; use shrink for the ones that need not fill their box exactly`);
  if (total > MOTION_STUDIO_LIMITS.maxParts) bad("splits", undefined, `there are ${total} parts with letters and words counted, and ${MOTION_STUDIO_LIMITS.maxParts} are allowed; split fewer texts, or by words`);

  // Text, media and shapes
  const swaps = new Set<string>();
  for (const k of spec.tracks) if (k.prop === "text") for (const m of moversOf(k, members)) swaps.add(m.part);
  const isText = (p: string) => (parts.get(p)?.text ?? false) || swaps.has(p);
  const inText = (p: string): string | null => { for (let up = parts.get(p)?.parent ?? null; up !== null; up = parts.get(up)?.parent ?? null) if (isText(up)) return up; return null; };
  const sized = new Set(spec.tracks.flatMap((k) => (k.prop === "height" ? moversOf(k, members).map((m) => m.part) : [])));
  const used = new Set<string>(), empty = new Map<string | null, number>();
  for (const [part, { el, parent }] of parts) {
    const style = spec.styles[part] ?? {}, fit = spec.fit[part];
    const slot = el.slot === undefined ? undefined : slots.get(el.slot);
    if (el.slot !== undefined) {
      used.add(el.slot);
      const wants = isMediaTag(el.tag) ? (el.tag === "img" ? "image" : "video") : "text";
      if (!slot) bad("html", part, `there is no slot "${el.slot}"; add ${wants === "image" ? "an" : "a"} ${wants} slot with that id`);
      else if (slot.kind !== wants) bad("html", part, `<${el.tag}> takes ${wants === "image" ? "an" : "a"} ${wants} slot and "${el.slot}" is ${slot.kind === "image" || slot.kind === "audio" ? "an" : "a"} ${slot.kind} slot; ${slot.kind === "image" ? "use <img>" : slot.kind === "video" ? "use <video>" : slot.kind === "text" ? "use a text element" : "audio needs no markup"}`);
    }
    if (isMediaTag(el.tag)) {
      if (swaps.has(part)) bad("tracks", part, "it shows a picture, so it cannot have a text track; put the words in a text part");
      if (fit) bad(`fit.${part}`, part, "fit is for text; set how the media fills the part with fit on its slot");
      if (style.height === undefined && style.aspectRatio === undefined && !(style.top !== undefined && style.bottom !== undefined) && !sized.has(part)) bad(`styles.${part}`, part, "media needs a size; give it width and height in styles");
      continue;
    }
    const around = inText(part), text = isText(part), literal = el.children.every((c) => typeof c === "string");
    if (text && around === null) {
      if (!fit) bad(`fit.${part}`, part, `it shows text, so it needs an entry in fit: {"mode":"shrink"} for one line, {"mode":"wrap"} for several, or {"mode":"stretch"} to fill a box exactly`);
      else if (typeof style.width !== "number" || typeof style.height !== "number") bad(`styles.${part}`, part, "fitted text needs its box: give width and height in styles as numbers of pixels");
    } else if (fit) bad(`fit.${part}`, part, around === null ? "it shows no text of its own, so remove it from fit" : `it is inside the text of "${around}", which is fitted as a whole; remove it from fit`);
    if (fit?.mode === "stretch") {
      if (!literal) bad("html", part, "stretched text must be plain text, with no elements inside; make each piece its own part");
      for (const key of Object.keys(style)) if (!STRETCH_STYLES.has(key)) bad(`styles.${part}.${key}`, part, `${key} does not apply to stretched text; put the text inside another part and set it there`);
      const { slant = 0 } = fit, { width, height } = style;
      if (slant && typeof width === "number" && typeof height === "number") {
        const lean = Math.tan((Math.abs(slant) * Math.PI) / 180) * height;
        if (lean >= width) bad(`fit.${part}`, part, `a slant of ${slant} degrees moves the top of a ${height} px tall box ${Math.round(lean)} px sideways, and the box is ${width} px wide; use a smaller slant or a wider box`);
      }
    } else if (fit) { const idle = (["display", "alignItems", "justifyContent", "flexDirection", "flexWrap", "gap"] as const).filter((k) => style[k] !== undefined); if (idle.length) warn(`styles.${part}`, part, `${idle.join(", ")} ${idle.length === 1 ? "does" : "do"} nothing on a text part; use textAlign and textVerticalAlign`); }
    if (Object.hasOwn(splits, part)) {
      if (!text || !literal) bad(`splits.${part}`, part, "only a part with plain text, or a text slot, can be split");
      if (around !== null) bad(`splits.${part}`, part, `it is inside the text of "${around}"; split "${around}" instead`);
      if (swaps.has(part)) bad(`splits.${part}`, part, "a part cannot be split and have a text track; use one of them");
    }
    if (swaps.has(part) && (el.slot !== undefined || !literal)) bad("html", part, "a part with a text track must be plain text; remove data-slot and the elements inside it");
    if (!text && !el.children.length) {
      empty.set(parent, (empty.get(parent) ?? 0) + 1);
      const edges = [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth].filter((w) => (w ?? style.borderWidth ?? 0) > 0).length;
      if (edges > 1 && (style.width === 0 || style.height === 0)) bad(`styles.${part}`, part, "several borders on a box with no size draw a shape, which is not allowed; use one border for a line, or an image slot");
    }
  }
  const sceneOf = new Map(spec.scenes?.flatMap((s) => s.parts.flatMap((p) => { const info = parts.get(p); return info ? partsWithin(info.el).map((x) => [x, s] as const) : []; })));
  // A word made of stretched single letters copies one word, and nobody can type another in its place. Letters that move on their own need it:
  // by a track or a turn in a stagger, of the letter or of a box with no other text in it, as only its box can turn or scale a stretched text.
  const chain = (part: string) => { const out: string[] = []; for (let up: string | null = part; up !== null; up = parts.get(up)?.parent ?? null) out.push(up); return out; };
  const moved = new Set(spec.tracks.flatMap((k) => ("part" in k.target || k.stagger?.eachMs ? moversOf(k, members).map((m) => m.part) : []))), texts = new Map<string, number>();
  for (const part of parts.keys()) if (isText(part)) for (const up of chain(part)) texts.set(up, (texts.get(up) ?? 0) + 1);
  const runs: { part: string; single: boolean }[][] = [[]];
  let scene: string | undefined;
  for (const [part, { el }] of parts) {
    if (!isText(part)) continue;
    // Counted as a reader counts, since one letter can be several characters. The two joiners stand inside letters of Hindi and Persian.
    const shown = copyOf(spec, el).trim(), size = /^[\p{L}\p{M}\u200c\u200d'\u2019\u2010\u2011-]+$/u.test(shown) ? countMembers(shown, "characters") : 0, now = sceneOf.get(part)?.id;
    if (now !== scene) { runs.push([]); scene = now; }
    if (spec.fit[part]?.mode === "stretch" && (size === 1 || size === 2) && !chain(part).some((up) => moved.has(up) && texts.get(up) === 1)) runs.at(-1)!.push({ part, single: size === 1 && /\p{L}/u.test(shown) }); else runs.push([]);
  }
  // Mostly pairs are short words, such as GO TO IT. A word cut into letters has a pair only where two of them touch.
  for (const run of runs) if (run.length >= 3 && run.filter((r) => r.single).length > run.length / 2) warn("html", run[0]!.part, `${run.length} stretched parts in a row hold one or two letters each (${run.slice(0, 6).map((r) => r.part).join(", ")}${run.length > 6 ? " and more" : ""}), so nobody can type another word here; make each word one part with one text slot`);
  for (const [parent, n] of empty) if (n > MAX_EMPTY) bad("html", parent ?? undefined, `${n} empty elements side by side draw a picture, which is not allowed (at most ${MAX_EMPTY}); use an image slot`);
  for (const [i, s] of spec.slots.entries()) {
    if (s.kind === "text") { if (!used.has(s.id) && spec.brand?.logo !== s.id) warn(`slots.${i}`, undefined, `slot "${s.id}" is not used by any part`); continue; }
    if (s.media && /\.svgz?$/i.test(mediaName(s.media))) bad(`slots.${i}.media`, undefined, `slot "${s.id}": SVG files are not allowed; use a PNG, JPEG, WebP or AVIF`);
    if (s.kind === "audio") continue;
    if (!used.has(s.id)) warn(`slots.${i}`, undefined, `slot "${s.id}" is not used by any part`);
    for (const part of alreadyShown(spec, markup, s.id)) {
      const path = `slots.${i}.alreadyShows`, info = parts.get(part), own = s.alreadyShows?.includes(part);
      if (!info) { if (own) bad(path, undefined, `alreadyShows of slot "${s.id}" names "${part}", which is no part of the markup; give the data-part of what the ${s.kind} already shows`); }
      else if (partsWithin(info.el).some((p) => parts.get(p)?.el.slot === s.id)) bad(path, part, `alreadyShows of slot "${s.id}" would hide the ${s.kind} itself, which is inside "${part}"${own ? "" : ", a part named by a slot it names"}; name only the parts that lie over it`);
    }
  }
  if (/\{brand\.name\}/.test(JSON.stringify([spec.html, spec.slots, spec.tracks])) && !spec.brand) bad("brand", undefined, "text uses {brand.name} but the spec has no brand; add one or write the name out");

  // Tracks
  interface Span { track: number; from: number; to: number; baseFrom: number; baseTo: number }
  const driven = new Map<string, Span[]>();
  spec.tracks.forEach((k, i) => {
    const path = `tracks.${i}`, name = "part" in k.target ? k.target.part : k.target.group;
    if ("part" in k.target) { if (!known(name, `${path}.target`)) return; } else if (!Object.hasOwn(groups, name) && !Object.hasOwn(splits, name)) { bad(`${path}.target`, name, `track "${k.id}" moves group "${name}", which does not exist; put data-group="${name}" on its parts, or split the part "${name}"`); return; }
    if (k.prop === "text" && (Object.hasOwn(splits, name) || name.includes("."))) { bad(path, name, "letters and words of a split part cannot have a text track"); return; }
    const first = k.keys[0]?.t ?? 0, last = k.keys[k.keys.length - 1]?.t ?? 0;
    for (const { part, delay } of moversOf(k, members)) {
      if (spec.fit[part]?.mode === "stretch" && !STRETCH_TRACKS.has(k.prop)) bad(path, part, `${k.prop} does not work on stretched text; put the text inside another part and move that one`);
      const key = `${part} ${k.prop}`, span = { track: i, from: first + delay, to: last + delay, baseFrom: first, baseTo: last }, list = driven.get(key);
      if (list) list.push(span); else driven.set(key, [span]);
    }
  });
  const seen = new Set<string>();
  for (const [key, list] of driven) {
    list.sort((a, b) => a.from - b.from);
    // Each one is held against its neighbour and against the one before it that lasts longest.
    let longest = list[0]!;
    for (let i = 1; i < list.length; i++) {
      const b = list[i]!, before = list[i - 1]!;
      for (const a of longest === before ? [before] : [longest, before]) {
        const pair = `${a.track} ${b.track}`;
        if ((b.from >= a.to && b.from > a.from) || seen.has(pair)) continue;
        seen.add(pair);
        const [part, prop] = key.split(" ") as [string, string], ids = `"${spec.tracks[a.track]!.id}" and "${spec.tracks[b.track]!.id}"`;
        if (b.baseFrom < a.baseTo && a.baseFrom < b.baseTo || b.baseFrom === a.baseFrom) bad(`tracks.${b.track}`, part, `tracks ${ids} both drive ${prop} at the same time; join them into one track, or move one later`);
        else warn(`tracks.${b.track}`, part, `with this many members, tracks ${ids} overlap on ${prop}; the later one takes over early`);
      }
      if (b.to >= longest.to) longest = b;
    }
  }
  // Parts that an interaction owns run on a clock of their own, over its stretch of the timeline and no other.
  const marks = new Map(spec.markers.map((m) => [m.id, m.t])), taken: { name: string; clock: string }[] = [];
  const clocks = new Map<string, { at: number; from: number; to: number }[]>();
  spec.interactions.forEach((x, at) => {
    if (!x.owns) return;
    const key = [...x.owns].sort().join(), a = marks.get(x.from) ?? 0, b = marks.get(x.to) ?? 0, span = { at, from: Math.min(a, b), to: Math.max(a, b) }, list = clocks.get(key);
    if (list) list.push(span); else clocks.set(key, [span]);
  });
  const around = (ref: string) => chain(ref.replace(/\.\d+$/, ""));
  for (const [clock, spans] of clocks) {
    const lo = Math.min(...spans.map((s) => s.from)), hi = Math.max(...spans.map((s) => s.to)), path = `interactions.${spans[0]!.at}.owns`;
    for (const name of spec.interactions[spans[0]!.at]!.owns!) {
      if (!known(name, path)) continue;
      const other = taken.find((t) => t.clock !== clock && (t.name === name || around(t.name).includes(name) || around(name).includes(t.name)));
      if (other) bad(path, name, `it cannot be owned apart from "${other.name}", as one is, holds or is inside the other; give both interactions the same owns list, or own parts that are apart`);
      taken.push({ name, clock });
      const info = parts.get(name);
      if (info && partsWithin(info.el).some((p) => parts.get(p)?.el.tag === "video")) bad(path, name, "it holds footage, which keeps time with the playhead of the piece; leave the video out of owns");
      // A split with no words now has no letters to move. Its track is there for the next ones, and is checked as for the first of them.
      const wordless = Object.hasOwn(splits, name) && !members(name).length;
      let seen = false;
      const late = new Map<string, { part: string; at: number }>(), missed = new Set<string>();
      for (const k of spec.tracks) for (const { part, delay } of "group" in k.target && k.target.group === name && wordless ? [{ part: name, delay: 0 }] : moversOf(k, members)) {
        const base = part.replace(/\.\d+$/, ""), mine = part === name || base === name, list = spec.interactions[spans[0]!.at]!.owns!;
        // What lies in an owned part and is left out of the list stays on the playhead of the piece, so the visitor never moves it.
        const left = !mine && !list.includes(part) && !list.includes(base) && around(base).slice(1).includes(name);
        if (!mine && !left) continue;
        k.keys.forEach((key, j) => {
          const was = k.keys[j - 1];
          if (!was || JSON.stringify(was.v) === JSON.stringify(key.v)) return;
          const end = key.t, start = key.ease === "hold" || k.prop === "text" || k.prop === "order" ? end : was.t, to = end + delay, from = start + delay, during = spans.some((s) => to > s.from && from <= s.to);
          if (left) { if (spans.some((s) => to > s.from && (to <= s.to || from < s.to))) missed.add(base); return; }
          // A stagger may push later members past the end, as longer copy does. That is a remark, as it is for a staggered track anywhere.
          if (start < lo || end > hi) bad(path, part, `track "${k.id}" changes ${k.prop} from ${start} to ${end} ms, and an owned part changes only inside its states, ${lo} to ${hi} ms; put that move on a part around it`);
          else if (to > hi) late.set(k.id, { part: name, at: Math.max(to, late.get(k.id)?.at ?? 0) });
          if (during) seen = true;
        });
      }
      for (const part of missed) warn(path, part, `it is inside "${name}" and moves during its states, but owns does not name it, so using the control never moves it; add it to owns`);
      for (const [id, { part, at }] of late) warn(path, part, `the last members of track "${id}" finish at ${Math.round(at)} ms, after its states end at ${hi} ms; shorten the copy or the stagger`);
      if (!seen) bad(path, name, "it is owned but no track changes it between the markers of its interaction; give it a move there, or leave it out of owns");
    }
    const holds = spec.interactions.find((x) => (x.trigger === "hover" || x.trigger === "press") && x.owns && [...x.owns].sort().join() === clock);
    if (holds && spans.some((s) => spec.interactions[s.at]!.trigger === "click")) warn(path, undefined, `a click keeps its state, and a ${holds.trigger} with the same owns list throws it away; put the ${holds.trigger} on a part around this one, without owns`);
  }
  for (const land of motionLandings(spec, markup, members)) {
    const scene = sceneOf.get(Object.hasOwn(splits, land.group) ? land.group : (groups[land.group]?.[0] ?? "")), end = scene?.endMs ?? spec.durationMs;
    if (land.lastMs > end + 0.5) warn(`tracks.${land.track}`, land.group, `the last of its ${land.members} members finishes at ${Math.round(land.lastMs)} ms, after ${scene ? `scene "${scene.name}"` : "the piece"} ends at ${end} ms; shorten the copy or the stagger`);
  }
  // 2.5D depth props render flat unless the part has transformPerspective or an ancestor has perspective.
  const depthProps = ["rotateX", "rotateY", "z"] as const, usesDepth = new Map<string, Set<string>>();
  const markDepth = (part: string, prop: string) => { let set = usesDepth.get(part); if (!set) usesDepth.set(part, (set = new Set())); set.add(prop); };
  const hasSelfPerspective = new Set<string>(), hasChildPerspective = new Set<string>();
  for (const [part, style] of Object.entries(spec.styles)) {
    if ((style.transformPerspective ?? 0) > 0) hasSelfPerspective.add(part);
    if ((style.perspective ?? 0) > 0) hasChildPerspective.add(part);
    for (const prop of depthProps) if (style[prop]) markDepth(part, prop);
  }
  for (const k of spec.tracks) {
    if (k.prop === "transformPerspective" && k.keys.some((key) => Number(key.v) > 0)) for (const m of moversOf(k, members)) hasSelfPerspective.add(m.part);
    if (k.prop === "perspective" && k.keys.some((key) => Number(key.v) > 0)) for (const m of moversOf(k, members)) hasChildPerspective.add(m.part);
    if ((depthProps as readonly string[]).includes(k.prop) && k.keys.some((key) => Number(key.v) !== 0)) for (const m of moversOf(k, members)) markDepth(m.part, k.prop);
  }
  const hasDepthContext = (part: string): boolean => {
    if (hasSelfPerspective.has(part)) return true;
    const base = part.replace(/\.\d+$/, "");
    // Split members sit inside anonymous .sm-word wrappers without preserve-3d, so ancestor perspective flattens before reaching them.
    if (part !== base) return false;
    let up = parts.get(base)?.parent ?? null;
    while (up !== null) {
      if (hasChildPerspective.has(up)) return true;
      if (!spec.styles[up]?.preserve3d) break;
      up = parts.get(up)?.parent ?? null;
    }
    return false;
  };
  for (const [part, props] of usesDepth) if (!hasDepthContext(part)) warn(`styles.${part}`, part, `uses ${[...props].join(", ")} without perspective; add transformPerspective on "${part}" or perspective on an ancestor so 2.5D depth renders`);
  return { errors, warnings };
}
