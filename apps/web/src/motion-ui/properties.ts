import { motionAt } from "@stash/maker/motion-studio";
import { MOTION_STUDIO_COLOR_PROPS, MOTION_STUDIO_LIMITS, type MotionStudioColor, type MotionStudioEase, type MotionStudioEdit, type MotionStudioStyle, type MotionStudioTrack, type MediaRef } from "@stash/schema";
import { copyText, pathTo, type Preview } from "./preview";

export interface PropertyFieldSpec {
  label: string;
  value: string;
  unit?: string;
  type?: "number" | "color" | "ease" | "image" | "video" | "select" | "boolean";
  note?: string;
  options?: { value: string; label: string; disabled?: boolean }[];
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  nullable?: boolean;
}
export interface Property {
  id: string;
  fields: PropertyFieldSpec[];
  edit(v: string[], media?: MediaRef, changedIndex?: number): MotionStudioEdit;
}
export const EASE_PRESETS: readonly { label: string; value: MotionStudioEase }[] = [
  { label: "Linear", value: "linear" },
  { label: "Ease", value: "ease" },
  { label: "Ease in", value: "ease-in" },
  { label: "Ease out", value: "ease-out" },
  { label: "Ease in out", value: "ease-in-out" },
  { label: "Snappy", value: [0.2, 0.9, 0.25, 1] },
  { label: "Editorial", value: [0.22, 1, 0.36, 1] },
  { label: "Whip-out", value: [0.7, 0, 0.84, 0] },
  { label: "Whip-in", value: [0.16, 1, 0.3, 1] },
  { label: "Spring (tight)", value: { spring: { bounce: 0.18 } } },
  { label: "Spring (bouncy)", value: { spring: { bounce: 0.42 } } },
];
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/avif"]);
const VIDEO_MIME = new Set(["video/mp4", "video/webm"]);
const IMAGE_EXT = /\.(?:png|jpe?g|webp|avif)$/i;
const VIDEO_EXT = /\.(?:mp4|webm)$/i;
export function isValidMediaFile(file: File, kind: "image" | "video"): boolean {
  if (kind === "image") return IMAGE_MIME.has(file.type) || (!file.type && IMAGE_EXT.test(file.name));
  return VIDEO_MIME.has(file.type) || (!file.type && VIDEO_EXT.test(file.name));
}

const STRETCH_STYLES = new Set(["x", "y", "width", "height", "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "textTransform", "fontVariantNumeric", "color", "textShadow", "opacity", "blur", "zIndex", "mixBlendMode", "cursor", "pointerEvents"]);
const STRETCH_TRACKS = new Set(["x", "y", "width", "height", "opacity", "blur", "order", "color", "text"]);
const CLIP_PROPS = ["clipTop", "clipRight", "clipBottom", "clipLeft"] as const;
const CLIP_LABELS: Record<(typeof CLIP_PROPS)[number], string> = { clipTop: "Clip top", clipRight: "Clip right", clipBottom: "Clip bottom", clipLeft: "Clip left" };
const travel = new Set(["x", "y", "z", "scale", "scaleX", "scaleY", "rotate", "rotateX", "rotateY", "skewX", "skewY"]);
const common = (values: string[]) => new Set(values).size === 1 ? values[0]! : "";
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const roundMs = (n: number) => Math.round(n * 1000) / 1000;
const clipEdge = (v: unknown) => Math.round(clamp(Number(v ?? 0), 0, 100) * 1e4) / 1e4;
const number = (label: string, value: string, unit = "ms", extra: Partial<PropertyFieldSpec> = {}): PropertyFieldSpec => ({ type: "number", label, value, unit, ...extra });

function freshTrackId(taken: Set<string>, wish: string): string {
  const base = wish.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 56);
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  taken.add(id);
  return id;
}

function withKeyAt(keys: MotionStudioTrack["keys"], localTime: number, value: number): MotionStudioTrack["keys"] {
  if (!keys.length) return keys;
  const first = keys[0]!, last = keys.at(-1)!;
  if (localTime <= first.t) return keys.map((k, i) => i === 0 ? { ...k, v: value } : k);
  if (localTime >= last.t) return keys.map((k, i) => i === keys.length - 1 ? { ...k, v: value } : k);
  const idx = keys.findLastIndex(k => k.t <= localTime);
  const prev = keys[idx]!, next = keys[idx + 1]!;
  const rt = roundMs(localTime);
  if (Math.abs(prev.t - localTime) < 0.001 || rt <= prev.t) return keys.map((k, i) => i === idx ? { ...k, v: value } : k);
  if (Math.abs(next.t - localTime) < 0.001 || rt >= next.t) return keys.map((k, i) => i === idx + 1 ? { ...k, v: value } : k);
  if (keys.length < MOTION_STUDIO_LIMITS.maxKeys) {
    return [...keys.slice(0, idx + 1), { t: rt, v: value, ease: next.ease ?? "linear" }, ...keys.slice(idx + 1)];
  }
  const nearest = next.t - localTime < localTime - prev.t ? idx + 1 : idx;
  return keys.map((k, i) => i === nearest ? { ...k, v: value } : k);
}

/** Matches `playingAt` in `@stash/maker/motion-studio/runtime.ts` (not re-exported from the barrel). */
function playingAt<T extends { start: number }>(list: readonly T[], ms: number): T | undefined {
  let playing = list[0];
  for (const next of list) if (next.start <= ms) playing = next;
  return playing;
}

/**
 * Resolves the active track for each selected part on `prop` using runtime precedence
 * (owned clocks, group tracks with `except` and stagger delays, and `playingAt`),
 * returning updated or per-part split tracks so the playhead shows `value`.
 */
function updatedTracks(p: Preview, parts: string[], prop: MotionStudioTrack["prop"], at: number, value: number, taken: Set<string>): MotionStudioTrack[] {
  const out: MotionStudioTrack[] = [];
  const handled = new Set<string>();
  const partSet = new Set(parts);
  const timeOf = (m: string) => p.doc.clocks?.find(c => c.owns.includes(m) || c.owns.includes(m.replace(/\.\d+$/, "")))?.rest ?? at;
  for (const part of parts) {
    const time = timeOf(part);
    const list = p.plan[part]?.[prop];
    if (!list?.length) continue;
    const planned = playingAt(list, time);
    if (!planned) continue;
    const docIdx = p.doc.tracks.findIndex(t => t.keys === planned.keys);
    const track = docIdx >= 0 ? p.spec.tracks[docIdx] : undefined;
    if (!track) continue;
    if ("part" in track.target) {
      if (handled.has(track.id)) continue;
      handled.add(track.id);
      out.push({ ...track, keys: withKeyAt(track.keys, time - planned.delay, value), source: { ...track.source, edited: true } });
      continue;
    }
    const { group, except } = track.target;
    const allMembers = (p.groups.get(group) ?? []).filter(m => !except?.includes(m));
    const canEditWhole = !track.stagger?.eachMs && !p.spec.splits?.[group] && allMembers.length > 0 && allMembers.every(m => partSet.has(m) && timeOf(m) === time);
    if (canEditWhole) {
      if (handled.has(track.id)) continue;
      handled.add(track.id);
      out.push({ ...track, keys: withKeyAt(track.keys, time - planned.delay, value), source: { ...track.source, edited: true } });
      continue;
    }
    const bakedKeys = track.keys.map(k => ({ ...k, t: roundMs(k.t + planned.delay) }));
    const end = bakedKeys.at(-1)?.t ?? 0;
    if (end > p.spec.durationMs + 0.5) {
      throw new Error(`"${part}" finishes at ${Math.round(end)} ms, after the piece ends at ${p.spec.durationMs} ms; shorten the stagger of "${group}" before editing it on its own.`);
    }
    const { stagger: _shared, ...rest } = track;
    out.push({ ...rest, id: freshTrackId(taken, `${track.id}-${part}`), target: { part }, keys: withKeyAt(bakedKeys, time, value), source: { ...track.source, edited: true } });
  }
  return out;
}

function tracksInside(p: Preview, ids: string[]) {
  return ids.flatMap(id => Object.entries(p.plan[id] ?? {}).flatMap(([prop, tracks]) => tracks.map(t => ({ ...t, prop }))));
}

export function activeRange(p: Preview, parts: string[]) {
  const tracks = tracksInside(p, [...p.parents.keys()].filter(id => pathTo(p, id).some(a => parts.includes(a))));
  if (tracks.length) return {
    start: Math.min(...tracks.map(t => t.start)),
    end: Math.max(...tracks.map(t => t.keys.at(-1)!.t + t.delay)),
  };
  const scene = p.doc.scenes.find(s => parts.some(id => pathTo(p, id).some(a => s.parts.includes(a))));
  return { start: scene?.startMs ?? 0, end: scene?.endMs ?? p.spec.durationMs };
}

// Reinsert only names that were linked in the original copy, leaving literal names alone. A name in the
// unchanged start or end of the copy is the same one as before. The others are matched in their order when none is
// new or could be another. A name that stays unclear is literal.
export function linkedCopy(template: string, name: string | undefined, value: string) {
  const token = "{brand.name}";
  if (!name || !template.includes(token)) return value;
  const places = (text: string) => {
    const list: number[] = [];
    for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) list.push(at);
    return list;
  };
  let before = "";
  const names: { at: number; linked: boolean }[] = [];
  template.split(token).forEach((piece, i) => {
    if (i) { names.push({ at: before.length, linked: true }); before += name; }
    names.push(...places(piece).map(at => ({ at: before.length + at, linked: false })));
    before += piece;
  });
  const rest = new Set(names), moved = value.length - before.length;
  const known = places(value).map(at => {
    const same = [...rest].filter(n => (n.at === at && value.startsWith(before.slice(0, at + name.length))) ||
      (n.at + moved === at && value.endsWith(before.slice(n.at))));
    same.forEach(n => rest.delete(n));
    return same.length ? same.every(n => n.linked) : undefined;
  });
  const others = [...rest], open = known.filter(k => k === undefined).length;
  const clear = open === others.length || (open < others.length && others.every(n => n.linked));
  let i = 0;
  return value.replaceAll(name, () => (known[i++] ?? (clear && others.shift()!.linked)) ? token : name);
}

export function properties(p: Preview, parts: string[], at: number) {
  const { spec, markup, doc, groups } = p;
  const inside = [...p.parents.keys()].filter(id => pathTo(p, id).some(a => parts.includes(a)));
  const scope = new Set(inside);
  const state = motionAt(doc, p.plan, at);
  const rows: Property[] = [];
  const used = new Set<string>();
  const shared = new Set<string>();
  for (const [id, { el }] of markup.parts) if (el.slot && !scope.has(id)) shared.add(el.slot);
  for (const id of inside) {
    const info = markup.parts.get(id);
    if (!info) continue;
    const { el, text } = info;
    if (el.slot && (used.has(el.slot) || shared.has(el.slot))) continue;
    const slot = spec.slots.find(s => s.id === el.slot);
    if (slot) used.add(slot.id);
    const suffix = parts.length === 1 && parts[0] === id ? "" : ` · ${slot?.label ?? ((slot?.kind === "image" || slot?.kind === "video") && slot.alt.trim() || id)}`;
    if (slot?.kind === "image" || slot?.kind === "video") {
      const file = slot.media && ("path" in slot.media ? slot.media.path.split("/").at(-1) : slot.label ?? "Current media");
      rows.push({ id: "media-" + id, fields: [{ label: "Replace media" + suffix, type: slot.kind, value: file ?? "",
        ...(slot.media && slot.provenance.from === "reference" ? { note: spec.rebranded ? "Still the original’s" : "From the reference" } : {}) }],
        edit: (_, media) => ({ op: "media", slot: slot.id, swap: { media: media! } }) });
      if (slot.kind === "video") {
        const slotParts = inside.filter(pid => markup.parts.get(pid)?.el.slot === slot.id);
        rows.push({
          id: "video-trim-" + id,
          fields: [
            number("In" + suffix, String(slot.inMs ?? 0), "ms", { min: 0 }),
            number("Out" + suffix, slot.outMs !== undefined ? String(slot.outMs) : "", "ms", { min: 0, placeholder: "End", nullable: true }),
            number("Rate" + suffix, String(slot.rate ?? 1), "×", { min: 0.1, max: 10, step: 0.1 }),
            { label: "Loop" + suffix, type: "boolean", value: String(!!slot.loop) },
          ],
          edit: ([inStr, outStr, rateStr, loopStr]) => {
            const next = { ...slot };
            const parsedIn = inStr?.trim() ? Number(inStr) : 0;
            const inMs = Number.isFinite(parsedIn) ? Math.max(0, parsedIn) : 0;
            if (inMs > 0) next.inMs = inMs; else delete next.inMs;
            if (outStr?.trim()) {
              const parsedOut = Number(outStr);
              if (!Number.isFinite(parsedOut)) throw new Error("Enter a valid Out time in milliseconds.");
              const outMs = Math.max(0, parsedOut);
              if (outMs <= inMs) throw new Error("Out must be after In.");
              next.outMs = outMs;
            } else delete next.outMs;
            const parsedRate = rateStr?.trim() ? Number(rateStr) : 1;
            const rate = Number.isFinite(parsedRate) ? clamp(parsedRate, 0.1, 10) : 1;
            if (rate !== 1) next.rate = rate; else delete next.rate;
            if (loopStr === "true") next.loop = true; else delete next.loop;
            return { op: "patch", parts: slotParts.length ? slotParts : [id], patch: { slots: [next] } };
          },
        });
      }
    } else if (text && el.children.every(c => typeof c === "string" || c.tag === "br")) {
      const target = slot && inside.filter(s => markup.parts.get(s)?.el.slot === slot.id).length > 1 ? { slot: slot.id } : { part: id };
      const tracks = p.plan[id]?.text;
      // A part that an interaction owns shows its words at rest, and the edit changes those.
      const shownAt = doc.clocks?.find(c => c.owns.includes(id))?.rest ?? at;
      const turn = tracks?.findLast(t => t.start <= shownAt) ?? tracks?.[0];
      const template = turn
        ? String(spec.tracks[doc.tracks.findIndex(t => t.keys === turn.keys)]?.keys[Math.max(0, turn.keys.findLastIndex(k => k.t <= shownAt - turn.delay))]?.v)
        : slot?.kind === "text" ? slot.value : el.children.join("");
      rows.push({ id: "copy-" + id, fields: [{ label: "Copy" + suffix, value: String(state[id]?.text ?? copyText(spec, el)) }],
        edit: ([value]) => ({ op: "copy", value: linkedCopy(template, spec.brand?.name, value!), target, atMs: at }) });
    }
  }
  const turns = tracksInside(p, inside);
  if (turns.length) {
    const starts = turns.map(t => t.start);
    const lengths = turns.map(t => t.keys.at(-1)!.t + t.delay - t.start);
    const fields = [number("Start", common(starts.map(String)))];
    if (lengths.some(Boolean)) {
      const span = Math.max(...turns.map(t => t.keys.at(-1)!.t + t.delay)) - Math.min(...starts);
      fields.push(number("Duration", common(lengths.map(String)) ? String(span) : ""));
    }
    rows.push({ id: "timing", fields, edit: ([start, duration]) => ({
      op: "retime", parts, ...(start && start !== fields[0]!.value ? { startMs: Number(start) } : {}),
      ...(duration && duration !== fields[1]?.value ? { durationMs: Number(duration) } : {}),
    }) });
  }
  const eases = turns.filter(t => !["text", "order"].includes(t.prop)).flatMap(t => t.keys.slice(1)
    .filter(k => k.ease !== "hold").map(k => JSON.stringify(k.ease ?? "linear")));
  if (eases.length) rows.push({ id: "ease", fields: [{ label: "Easing", type: "ease", value: common(eases) }],
    edit: ([v]) => ({ op: "ease", parts, ease: JSON.parse(v!) as MotionStudioEase }) });
  const distances = turns.filter(t => travel.has(t.prop)).map(t => {
    const values = t.keys.map(k => Number(k.v));
    return Math.max(...values) - Math.min(...values);
  }).filter(Boolean);
  if (distances.length) {
    const distance = common(distances.map(String));
    const unit = !distance ? "×" : turns.some(t => t.prop.startsWith("scale")) ? "" :
      turns.some(t => /rotate|skew/.test(t.prop)) ? "°" : "px";
    rows.push({ id: "distance", fields: [number("Distance", distance, unit)],
      edit: ([v]) => ({ op: "distance", parts, factor: Number(v) / (Number(distance) || 1) }) });
  }
  const stagger = doc.tracks.filter(t => t.group && groups.get(t.group)?.some(id => scope.has(id)));
  if (stagger.length && stagger.every(t => groups.get(t.group!)!.every(id => scope.has(id)) && (!spec.splits?.[t.group!] || scope.has(t.group!)))) {
    rows.push({ id: "stagger", fields: [number("Stagger", common(stagger.map(t => String(t.eachMs ?? 0))))],
      edit: ([v]) => ({ op: "stagger", parts, eachMs: Number(v) }) });
  }
  for (const prop of MOTION_STUDIO_COLOR_PROPS) {
    const literal = (color?: MotionStudioColor) => typeof color === "object" ? spec.brand?.colors[color.token]?.value : color;
    const labels = { color: "Text", background: "Fill", borderColor: "Border" };
    const values = (prop === "color" ? inside.filter(id => markup.parts.get(id)?.text || id.includes(".")) : parts).map(id => {
      for (const a of prop === "color" ? pathTo(p, id).reverse() : [id]) {
        const v = state[a]?.[prop] ?? literal(spec.styles[a]?.[prop]);
        if (v !== undefined) return String(v);
      }
      return prop === "color" ? "Default" : "";
    });
    if (values.length && values.every(Boolean)) rows.push({ id: prop, fields: [{ label: labels[prop], value: common(values), type: "color" }],
      edit: ([value]) => ({ op: "color", parts, prop, value: value!, atMs: at }) });
  }
  const opacityValues = parts.map(id => String(state[id]?.opacity ?? spec.styles[id]?.opacity ?? 1));
  if (parts.length) {
    rows.push({
      id: "opacity",
      fields: [number("Opacity", common(opacityValues), "", { min: 0, max: 1, step: 0.05 })],
      edit: ([v]) => {
        const value = clamp(Number(v), 0, 1);
        const taken = new Set(spec.tracks.map(t => t.id));
        const setTracks = updatedTracks(p, parts, "opacity", at, value, taken);
        return {
          op: "patch",
          parts,
          patch: {
            styles: Object.fromEntries(parts.map(id => [id, { ...spec.styles[id], opacity: value }])),
            ...(setTracks.length ? { setTracks } : {}),
          },
        };
      },
    });
  }
  if (parts.length === 1 && spec.fit[parts[0]!]) {
    const id = parts[0]!, currentFit = spec.fit[id]!, split = !!spec.splits?.[id];
    const prevStyle = spec.styles[id] ?? {};
    const badTracks = Object.keys(p.plan[id] ?? {}).filter(prop => !STRETCH_TRACKS.has(prop));
    const hasPctOffset = typeof prevStyle.left === "string" || typeof prevStyle.top === "string" || prevStyle.right !== undefined || prevStyle.bottom !== undefined;
    const hasOffsetTrackConflict = (typeof prevStyle.left === "number" && prevStyle.left !== 0 && !!p.plan[id]?.x?.length)
      || (typeof prevStyle.top === "number" && prevStyle.top !== 0 && !!p.plan[id]?.y?.length);
    const hasClip = CLIP_PROPS.some(k => (prevStyle[k] ?? 0) > 0);
    const stretchNote = currentFit.mode === "stretch" ? undefined
      : split ? "Split text cannot use Stretch."
        : badTracks.length ? `Remove ${badTracks.join(", ")} tracks before switching to Stretch.`
          : hasPctOffset ? "Stretch requires numeric left/top offsets without right/bottom anchors."
            : hasOffsetTrackConflict ? "Remove x/y tracks or zero left/top before switching to Stretch."
              : hasClip ? "Clear clip insets before switching to Stretch."
                : undefined;
    rows.push({
      id: "fit",
      fields: [{
        label: "Fit", type: "select", value: currentFit.mode,
        ...(stretchNote ? { note: stretchNote } : {}),
        options: [
          { value: "shrink", label: "Shrink (1 line)" },
          { value: "wrap", label: "Wrap" },
          { value: "stretch", label: "Stretch", disabled: !!stretchNote },
        ],
      }],
      edit: ([mode]) => {
        const nextMode = mode as "shrink" | "wrap" | "stretch";
        const nextFit = nextMode === "stretch" ? { mode: "stretch" as const } : { mode: nextMode };
        if (nextMode === "stretch" && currentFit.mode !== "stretch") {
          if (stretchNote) throw new Error(stretchNote);
          const nextStyle: MotionStudioStyle = {};
          for (const [k, v] of Object.entries(prevStyle)) if (STRETCH_STYLES.has(k)) (nextStyle as Record<string, unknown>)[k] = v;
          const baseX = typeof prevStyle.left === "number" ? prevStyle.left : 0;
          const baseY = typeof prevStyle.top === "number" ? prevStyle.top : 0;
          const offX = typeof prevStyle.x === "number" ? prevStyle.x : 0;
          const offY = typeof prevStyle.y === "number" ? prevStyle.y : 0;
          nextStyle.x = baseX + offX;
          nextStyle.y = baseY + offY;
          return { op: "patch", parts: [id], patch: { fit: { [id]: nextFit }, styles: { [id]: nextStyle } } };
        }
        return { op: "patch", parts: [id], patch: { fit: { [id]: nextFit } } };
      },
    });
  }
  if (parts.length && parts.every(id => spec.fit[id]?.mode !== "stretch")) {
    const fields = CLIP_PROPS.map(k => number(CLIP_LABELS[k], common(parts.map(id => String(clipEdge(state[id]?.[k] ?? spec.styles[id]?.[k] ?? 0)))), "%", { min: 0, max: 100, step: 1 }));
    rows.push({
      id: "clip",
      fields,
      edit: (vals, _media, changedIndex) => {
        const indices = changedIndex !== undefined
          ? [changedIndex]
          : CLIP_PROPS.map((_, i) => vals[i] !== undefined && vals[i] !== "" && vals[i] !== fields[i]!.value ? i : -1).filter(i => i >= 0);
        const styles: Record<string, MotionStudioStyle> = {};
        const taken = new Set(spec.tracks.map(t => t.id));
        const setTracks: MotionStudioTrack[] = [];
        const updatedProps: { prop: (typeof CLIP_PROPS)[number]; n: number }[] = [];
        for (const i of indices) {
          const prop = CLIP_PROPS[i];
          const raw = vals[i];
          if (!prop || raw === undefined || raw === "") continue;
          const parsed = Number(raw);
          if (!Number.isFinite(parsed)) continue;
          updatedProps.push({ prop, n: clamp(parsed, 0, 100) });
        }
        for (const id of parts) {
          const next: MotionStudioStyle = { ...spec.styles[id] };
          for (const { prop, n } of updatedProps) {
            if (n > 0) next[prop] = n; else delete next[prop];
          }
          styles[id] = next;
        }
        for (const { prop, n } of updatedProps) {
          setTracks.push(...updatedTracks(p, parts, prop, at, n, taken));
        }
        return { op: "patch", parts, patch: { styles, ...(setTracks.length ? { setTracks } : {}) } };
      },
    });
  }
  const top = parts.filter(id => !pathTo(p, id).slice(0, -1).some(a => parts.includes(a)));
  // Show the current translation relative to layout. A keyboard move adds an
  // offset just like a drag, leaving the underlying animation intact.
  const animated = (id: string, axis: "x" | "y") => Number(state[id]?.[axis] ?? 0);
  const position = (axis: "x" | "y") => top.map(id => animated(id, axis) + (spec.offsets[id]?.[axis] ?? 0));
  const x = common(position("x").map(String)), y = common(position("y").map(String));
  rows.push({ id: "position", fields: [number("X", x, "px"), number("Y", y, "px")], edit: ([a, b]) => {
    if ((!x && a) || (!y && b)) return { op: "patch", parts, patch: { offsets: Object.fromEntries(top.map(id => [id, {
      x: a && a !== x ? Number(a) - animated(id, "x") : spec.offsets[id]?.x ?? 0,
      y: b && b !== y ? Number(b) - animated(id, "y") : spec.offsets[id]?.y ?? 0,
    }])) } };
    return { op: "offset", parts, by: { x: a ? Number(a) - Number(x) : 0, y: b ? Number(b) - Number(y) : 0 } };
  } });
  return rows;
}

export function visibility(p: Preview, id: string, time: number) {
  const path = pathTo(p, id);
  const scene = p.doc.scenes.find(s => s.parts.some(a => path.includes(a)));
  const start = scene?.startMs ?? 0, end = scene?.endMs ?? p.spec.durationMs;
  const visible = (at: number) => {
    if (at < start || (at >= end && end < p.spec.durationMs)) return false;
    return path.every(a => {
      const props = p.plan[a];
      const state = props ? motionAt(p.doc, { [a]: props }, at)[a] : p.doc.rest[a];
      const clipT = clipEdge(state?.clipTop ?? p.spec.styles[a]?.clipTop);
      const clipB = clipEdge(state?.clipBottom ?? p.spec.styles[a]?.clipBottom);
      const clipL = clipEdge(state?.clipLeft ?? p.spec.styles[a]?.clipLeft);
      const clipR = clipEdge(state?.clipRight ?? p.spec.styles[a]?.clipRight);
      return Number(state?.opacity ?? p.spec.styles[a]?.opacity ?? 1) > 0 &&
        clipT + clipB < 100 && clipL + clipR < 100 &&
        [state?.scale, state?.scaleX, state?.scaleY, state?.width, state?.height].every(v => v !== 0);
    });
  };
  if (visible(time)) return;
  const candidates = path.flatMap(a => Object.values(p.plan[a] ?? {}).flatMap(tracks =>
    tracks.flatMap(t => t.keys.flatMap(k => [k.t + t.delay, k.t + t.delay + 1]))));
  return [start, ...candidates].sort((a, b) => a - b).find(t => t <= p.spec.durationMs && visible(t)) ?? null;
}
