import { motionAt } from "@stash/maker/motion-studio";
import { MOTION_STUDIO_COLOR_PROPS, type MotionStudioColor, type MotionStudioEdit, type MotionStudioEase, type MediaRef } from "@stash/schema";
import { copyText, pathTo, type Preview } from "./preview";

export interface Property {
  id: string;
  fields: { label: string; value: string; unit?: string; type?: "number" | "color" | "ease" | "image" | "video"; note?: string }[];
  edit(v: string[], media?: MediaRef): MotionStudioEdit;
}
const travel = new Set(["x", "y", "z", "scale", "scaleX", "scaleY", "rotate", "rotateX", "rotateY", "skewX", "skewY"]);
const common = (values: string[]) => new Set(values).size === 1 ? values[0]! : "";
const number = (label: string, value: string, unit = "ms") => ({ type: "number" as const, label, value, unit });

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
      return Number(state?.opacity ?? p.spec.styles[a]?.opacity ?? 1) > 0 &&
        [state?.scale, state?.scaleX, state?.scaleY, state?.width, state?.height].every(v => v !== 0);
    });
  };
  if (visible(time)) return;
  const candidates = path.flatMap(a => Object.values(p.plan[a] ?? {}).flatMap(tracks =>
    tracks.flatMap(t => t.keys.flatMap(k => [k.t + t.delay, k.t + t.delay + 1]))));
  return [start, ...candidates].sort((a, b) => a - b).find(t => t <= p.spec.durationMs && visible(t)) ?? null;
}
