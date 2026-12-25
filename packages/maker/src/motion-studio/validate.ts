/**
 * Decides whether a document may be played. What it returns is rebuilt: markup from the parse, and the reused list
 * completed. Messages are read by the model that wrote the document.
 */
import { MOTION_STUDIO_LIMITS, MotionStudioSpecSchema, type MediaRef, type MotionStudioSpec } from "@stash/schema";
import { memberCounts, motionLandings } from "./compile";
import { isMediaTag, partsWithin, readMotionMarkup, writeMotionMarkup, type MotionIssue, type MotionMarkup } from "./markup";
import { membersOf, staggerDelay } from "./runtime";

export type MotionValidation = { ok: true; spec: MotionStudioSpec; warnings: MotionIssue[] } | { ok: false; errors: MotionIssue[]; warnings: MotionIssue[] };
const MAX_ISSUES = 60, MAX_EMPTY = 60;
const STRETCH_STYLES = new Set(["x", "y", "width", "height", "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "textTransform", "fontVariantNumeric", "color", "textShadow", "opacity", "blur", "zIndex", "mixBlendMode", "cursor", "pointerEvents"]);
const STRETCH_TRACKS = new Set(["x", "y", "width", "height", "opacity", "blur", "order", "color", "text"]);
const mediaName = (m: MediaRef): string => (m.root === "remote" ? m.url.replace(/[?#].*$/, "") : m.path);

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

export function validateMotionSpec(input: unknown): MotionValidation {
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

/** Names every slot filled from the reference as reused, whatever the writer of the report left out. */
export function completeReport(spec: MotionStudioSpec): MotionStudioSpec["report"] {
  const named = new Set(spec.report.reused.map((r) => r.slot));
  const missing = spec.slots.filter((s) => (s.kind === "image" || s.kind === "video") && s.media && s.provenance.from === "reference" && !named.has(s.id));
  return missing.length ? { ...spec.report, reused: [...spec.report.reused, ...missing.map((s) => ({ slot: s.id, what: `${s.label ?? s.id}, cut from the reference` }))] } : spec.report;
}

function check(spec: MotionStudioSpec, markup: MotionMarkup): { errors: MotionIssue[]; warnings: MotionIssue[] } {
  const errors: MotionIssue[] = [], warnings: MotionIssue[] = [];
  const say = (list: MotionIssue[], path: string, part: string | undefined, message: string) => list.push({ path, ...(part === undefined ? {} : { part }), message: part === undefined ? message : `${part}: ${message}` });
  const bad = (path: string, part: string | undefined, message: string) => say(errors, path, part, message), warn = (path: string, part: string | undefined, message: string) => say(warnings, path, part, message);
  const { parts, groups } = markup, splits = spec.splits ?? {}, counts = memberCounts(spec, markup), slots = new Map(spec.slots.map((s) => [s.id, s]));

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
  if (total > MOTION_STUDIO_LIMITS.maxParts) bad("splits", undefined, `there are ${total} parts with letters and words counted, and ${MOTION_STUDIO_LIMITS.maxParts} are allowed; split fewer texts, or by words`);

  // Text, media and shapes
  const swaps = new Set<string>();
  for (const k of spec.tracks) if (k.prop === "text") for (const p of "part" in k.target ? [k.target.part] : (groups[k.target.group] ?? [])) swaps.add(p);
  const isText = (p: string) => (parts.get(p)?.text ?? false) || swaps.has(p);
  const inText = (p: string): string | null => { for (let up = parts.get(p)?.parent ?? null; up !== null; up = parts.get(up)?.parent ?? null) if (isText(up)) return up; return null; };
  const used = new Set<string>(), empty = new Map<string | null, number>();
  for (const [part, { el, parent }] of parts) {
    const style = spec.styles[part] ?? {}, fit = spec.fit[part], tracked = (prop: string) => spec.tracks.some((k) => k.prop === prop && ("part" in k.target ? k.target.part === part : groups[k.target.group]?.includes(part)));
    const slot = el.slot === undefined ? undefined : slots.get(el.slot);
    if (el.slot !== undefined) {
      used.add(el.slot);
      const wants = isMediaTag(el.tag) ? (el.tag === "img" ? "image" : "video") : "text";
      if (!slot) bad("html", part, `there is no slot "${el.slot}"; add ${wants === "image" ? "an" : "a"} ${wants} slot with that id`);
      else if (slot.kind !== wants) bad("html", part, `<${el.tag}> takes ${wants === "image" ? "an" : "a"} ${wants} slot and "${el.slot}" is ${slot.kind === "image" || slot.kind === "audio" ? "an" : "a"} ${slot.kind} slot; ${slot.kind === "image" ? "use <img>" : slot.kind === "video" ? "use <video>" : slot.kind === "text" ? "use a text element" : "audio needs no markup"}`);
    }
    if (isMediaTag(el.tag)) {
      if (fit) bad(`fit.${part}`, part, "fit is for text; set how the media fills the part with fit on its slot");
      if (style.height === undefined && style.aspectRatio === undefined && !(style.top !== undefined && style.bottom !== undefined) && !tracked("height")) bad(`styles.${part}`, part, "media needs a size; give it width and height in styles");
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
    } else if (fit) { const idle = (["display", "alignItems", "justifyContent", "flexDirection", "flexWrap", "gap"] as const).filter((k) => style[k] !== undefined); if (idle.length) warn(`styles.${part}`, part, `${idle.join(", ")} ${idle.length === 1 ? "does" : "do"} nothing on a text part; use textAlign and textVerticalAlign`); }
    if (Object.hasOwn(splits, part)) {
      if (!text || !literal) bad(`splits.${part}`, part, "only a part with plain text, or a text slot, can be split");
      if (around !== null) bad(`splits.${part}`, part, `it is inside the text of "${around}"; split "${around}" instead`);
      if (swaps.has(part)) bad(`splits.${part}`, part, "a part cannot be split and have a text track; use one of them");
    }
    if (swaps.has(part) && (el.slot !== undefined || !literal)) bad("html", part, "a part with a text track must be plain text; remove data-slot and the elements inside it");
    if (!text && !el.children.length) {
      empty.set(parent, (empty.get(parent) ?? 0) + 1);
      const thick = [style.borderWidth, style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth].some((w) => (w ?? 0) > 0);
      if (thick && (style.width === 0 || style.height === 0)) bad(`styles.${part}`, part, "borders on a box with no size draw a shape, which is not allowed; use an image slot");
    }
  }
  for (const [parent, n] of empty) if (n > MAX_EMPTY) bad("html", parent ?? undefined, `${n} empty elements side by side draw a picture, which is not allowed (at most ${MAX_EMPTY}); use an image slot`);
  for (const [i, s] of spec.slots.entries()) {
    if (s.kind === "text") { if (!used.has(s.id) && spec.brand?.logo !== s.id) warn(`slots.${i}`, undefined, `slot "${s.id}" is not used by any part`); continue; }
    if (s.media && /\.svgz?$/i.test(mediaName(s.media))) bad(`slots.${i}.media`, undefined, `slot "${s.id}": SVG files are not allowed; use a PNG, JPEG, WebP or AVIF`);
    if (s.kind !== "audio" && !used.has(s.id)) warn(`slots.${i}`, undefined, `slot "${s.id}" is not used by any part`);
  }
  if (/\{brand\.name\}/.test(JSON.stringify([spec.html, spec.slots, spec.tracks])) && !spec.brand) bad("brand", undefined, "text uses {brand.name} but the spec has no brand; add one or write the name out");

  // Tracks
  const driven = new Map<string, { track: number; from: number; to: number; baseFrom: number; baseTo: number }[]>();
  spec.tracks.forEach((k, i) => {
    const path = `tracks.${i}`, name = "part" in k.target ? k.target.part : k.target.group;
    let targets: readonly string[];
    if ("part" in k.target) { if (!known(k.target.part, `${path}.target`)) return; targets = [k.target.part]; } else {
      targets = membersOf({ groups, splits: Object.fromEntries(Object.entries(splits).map(([p, s]) => [p, s.by])) }, counts, k.target.group);
      if (!Object.hasOwn(groups, k.target.group) && !Object.hasOwn(splits, k.target.group)) { bad(`${path}.target`, name, `track "${k.id}" moves group "${name}", which does not exist; put data-group="${name}" on its parts, or split the part "${name}"`); return; }
    }
    if (k.prop === "text" && (Object.hasOwn(splits, name) || name.includes("."))) { bad(path, name, "letters and words of a split part cannot have a text track"); return; }
    const first = k.keys[0]?.t ?? 0, last = k.keys[k.keys.length - 1]?.t ?? 0, except = "group" in k.target ? k.target.except : undefined;
    targets.forEach((part, index) => {
      if (except?.includes(part)) return;
      if (spec.fit[part]?.mode === "stretch" && !STRETCH_TRACKS.has(k.prop)) bad(path, part, `${k.prop} does not work on stretched text; put the text inside another part and move that one`);
      const delay = k.stagger ? staggerDelay(index, targets.length, k.stagger.eachMs, k.stagger.from) : 0, key = `${part} ${k.prop}`;
      driven.set(key, [...(driven.get(key) ?? []), { track: i, from: first + delay, to: last + delay, baseFrom: first, baseTo: last }]);
    });
  });
  const seen = new Set<string>();
  for (const [key, list] of driven) {
    list.sort((a, b) => a.from - b.from);
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1]!, b = list[i]!, pair = `${a.track} ${b.track}`;
      if (seen.has(pair) || (b.from >= a.to && b.from > a.from)) continue;
      seen.add(pair);
      const [part, prop] = key.split(" ") as [string, string], ids = `"${spec.tracks[a.track]!.id}" and "${spec.tracks[b.track]!.id}"`;
      if (b.baseFrom < a.baseTo && a.baseFrom < b.baseTo || b.baseFrom === a.baseFrom) bad(`tracks.${b.track}`, part, `tracks ${ids} both drive ${prop} at the same time; join them into one track, or move one later`);
      else warn(`tracks.${b.track}`, part, `with this many members, track ${ids} overlap on ${prop}; the later one takes over early`);
    }
  }
  const sceneOf = new Map(spec.scenes?.flatMap((s) => s.parts.flatMap((p) => { const info = parts.get(p); return info ? partsWithin(info.el).map((x) => [x, s] as const) : []; })));
  for (const land of motionLandings(spec, markup)) {
    const scene = sceneOf.get(Object.hasOwn(splits, land.group) ? land.group : (groups[land.group]?.[0] ?? "")), end = scene?.endMs ?? spec.durationMs;
    if (land.lastMs > end + 0.5) warn(`tracks.${land.track}`, land.group, `the last of its ${land.members} members finishes at ${Math.round(land.lastMs)} ms, after ${scene ? `scene "${scene.name}"` : "the piece"} ends at ${end} ms; shorten the copy or the stagger`);
  }
  return { errors, warnings };
}

