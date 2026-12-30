/**
 * Turns a spec into what the player and the pages need: tokens looked up, defaults filled in, markup and stylesheet.
 * It evaluates nothing over time; that is the player's job alone.
 */
import type { MediaRef, MotionStudioColor, MotionStudioSlot, MotionStudioSpec, MotionStudioStyle, MotionStudioTrack } from "@stash/schema";
import { escAttr, escText } from "../site/nodes";
import { isInlineTag, isMediaTag, partsWithin, readMotionMarkup, wordsOf, type MotionEl, type MotionMarkup, type MotionNode } from "./markup";
import { brandFamily, familyCss, leansUpright, motionFonts, ownFamily } from "./fonts";
import { countMembers, firstFrameCss, membersOf, motionAt, oneLine, planMotion, splitCopy, staggerDelay, startMs, type MotionDoc, type MotionDocTrack } from "./runtime";

export type MotionAssetKind = "image" | "video" | "audio" | "font";
export interface MotionAssetNeed { key: string; kind: MotionAssetKind; media: MediaRef; label: string }
/** Where each file of a piece can be loaded from, by asset key: `slot:hero`, or `font:display:0` for a font file. */
export type MotionAssetUrls = Readonly<Record<string, string>>;
type PictureSlot = Extract<MotionStudioSlot, { kind: "image" | "video" }>;

/** Every file the piece uses, with the key to supply it under. Slots still waiting for a file are left out. */
export function motionAssets(spec: MotionStudioSpec): MotionAssetNeed[] {
  const out: MotionAssetNeed[] = [];
  for (const s of spec.slots) if (s.kind !== "text" && s.media) out.push({ key: `slot:${s.id}`, kind: s.kind, media: s.media, label: s.label ?? s.id });
  for (const [token, font] of Object.entries(spec.brand?.fonts ?? {})) font.files?.forEach((f, i) => out.push({ key: `font:${token}:${i}`, kind: "font", media: f.media, label: `${token} ${Array.isArray(f.weight) ? f.weight.join("-") : f.weight} ${f.style}` }));
  return out;
}

export const colorOf = (spec: Pick<MotionStudioSpec, "brand">, c: MotionStudioColor): string => (typeof c === "string" ? c : (spec.brand?.colors[c.token]?.value ?? "transparent"));
export const brandText = (spec: Pick<MotionStudioSpec, "brand">, text: string): string => text.replaceAll("{brand.name}", () => spec.brand?.name ?? "");
const slotOf = (spec: MotionStudioSpec, id: string | undefined) => spec.slots.find((s) => s.id === id);

/** The words a part shows at rest: from its slot, or from the markup. */
export function copyOf(spec: MotionStudioSpec, el: MotionEl): string {
  const slot = slotOf(spec, el.slot);
  return brandText(spec, el.slot === undefined ? wordsOf(el) : slot?.kind === "text" ? slot.value : "");
}
/** How many letters or words each split part has with the copy it holds now. */
export function memberCounts(spec: MotionStudioSpec, markup: MotionMarkup): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [part, split] of Object.entries(spec.splits ?? {})) { const info = markup.parts.get(part); if (info) out[part] = countMembers(copyOf(spec, info.el), split.by); }
  return out;
}

/** The parts a slot is said to show already. A part among them may hold a cut that shows more parts: this slot's pixels then show those too. */
export function alreadyShown(spec: Pick<MotionStudioSpec, "slots">, markup: MotionMarkup, slot: string): string[] {
  const out = new Set<string>(), done = new Set<string>(), next = [slot];
  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    const s = spec.slots.find((x) => x.id === id);
    if (done.has(id) || !s || !("alreadyShows" in s)) continue;
    done.add(id);
    for (const part of s.alreadyShows ?? []) {
      out.add(part);
      const info = markup.parts.get(part);
      for (const p of info ? partsWithin(info.el) : []) { const inner = markup.parts.get(p)?.el.slot; if (inner !== undefined) next.push(inner); }
    }
  }
  return [...out];
}
/** By slot, the parts that stay hidden because it still holds pixels of the reference that show them. */
export const coveredParts = (spec: Pick<MotionStudioSpec, "slots">, markup: MotionMarkup): Record<string, string[]> =>
  Object.fromEntries(spec.slots.flatMap((s) => ((s.kind === "image" || s.kind === "video") && s.media && s.provenance.from === "reference" && s.alreadyShows ? [[s.id, alreadyShown(spec, markup, s.id)]] : [])));

export type MotionMembers = (group: string) => readonly string[];
/** The members of each group and split part, worked out once for the document as it is now. */
export function membersIn(spec: MotionStudioSpec, markup: MotionMarkup): MotionMembers {
  const doc = { groups: markup.groups, splits: Object.fromEntries(Object.entries(spec.splits ?? {}).map(([p, s]) => [p, s.by])) }, counts = memberCounts(spec, markup), known = new Map<string, readonly string[]>();
  return (group) => { let all = known.get(group); if (!all) known.set(group, (all = membersOf(doc, counts, group))); return all; };
}
/** The parts a track moves, and how much later than its keys each one starts. */
export function moversOf(track: MotionStudioTrack, members: MotionMembers): { part: string; delay: number }[] {
  if ("part" in track.target) return [{ part: track.target.part, delay: 0 }];
  const all = members(track.target.group), except = new Set(track.target.except), s = track.stagger;
  return all.flatMap((part, i) => (except.has(part) ? [] : [{ part, delay: s ? staggerDelay(i, all.length, s.eachMs, s.from) : 0 }]));
}

const REST_PROPS = ["x", "y", "z", "scale", "scaleX", "scaleY", "rotate", "rotateX", "rotateY", "skewX", "skewY", "transformPerspective", "clipTop", "clipRight", "clipBottom", "clipLeft"] as const;

export function compileMotion(spec: MotionStudioSpec, markup: MotionMarkup = readMotionMarkup(spec.html).markup, scope = motionScope(spec)): MotionDoc {
  const marks = new Map(spec.markers.map((m) => [m.id, m.t])), at = (id: string) => marks.get(id) ?? 0;
  const rest: Record<string, Record<string, number>> = {};
  for (const [part, style] of Object.entries(spec.styles)) {
    const own: Record<string, number> = {}, stretch = spec.fit[part]?.mode === "stretch";
    for (const p of REST_PROPS) { const v = style[p]; if (v !== undefined) own[p] = v; }
    if (stretch) for (const p of ["width", "height"] as const) { const v = style[p]; if (typeof v === "number") own[p] = v; }
    if (Object.keys(own).length) rest[part] = own;
  }
  // Interactions that own the same parts share one clock. It rests where the earliest of their states starts.
  const clocks: { rest: number; owns: string[] }[] = [];
  const clockFor = (owns: string[], from: number): number => {
    const key = [...owns].sort().join(), known = clocks.findIndex((c) => [...c.owns].sort().join() === key);
    if (known < 0) return clocks.push({ rest: from, owns }) - 1;
    clocks[known]!.rest = Math.min(clocks[known]!.rest, from);
    return known;
  };
  const interactions = spec.interactions.length
    ? spec.interactions.map((i) => ({ trigger: i.trigger, ...(i.part === undefined ? {} : { part: i.part }), from: at(i.from), to: at(i.to), returns: i.returns ?? ["hover", "press", "click"].includes(i.trigger), ...(i.owns ? { clock: clockFor(i.owns, at(i.from)) } : {}) }))
    : [{ trigger: "load", from: 0, to: spec.durationMs, returns: false }];
  const ends = interactions.find((i) => i.trigger === "load") ?? interactions.find((i) => i.trigger === "inview") ?? interactions.find((i) => i.trigger === "scroll"), loop = interactions.find((i) => i.trigger === "loop");
  const audio = spec.slots.find((s) => s.kind === "audio");
  const crops: Record<string, MotionDoc["crops"][string]> = {}, videos: Record<string, MotionDoc["videos"][string]> = {}, covered = coveredParts(spec, markup);
  for (const s of spec.slots) {
    if ((s.kind === "image" || s.kind === "video") && s.crop) crops[s.id] = { fit: s.fit ?? "cover", crop: s.crop };
    if (s.kind === "video") videos[s.id] = { startMs: s.startMs ?? 0, inMs: s.inMs ?? 0, ...(s.outMs === undefined ? {} : { outMs: s.outMs }), rate: s.rate ?? 1, loop: s.loop ?? false };
  }
  return {
    scope, width: spec.width, height: spec.height, durationMs: spec.durationMs,
    stillMs: spec.stillAt ? at(spec.stillAt) : ends ? ends.to : loop ? (loop.from + loop.to) / 2 : ((interactions.find((i) => !("clock" in i)) ?? interactions[0])?.from ?? 0),
    tracks: spec.tracks.map((k): MotionDocTrack => ({
      ...("part" in k.target ? { part: k.target.part } : { group: k.target.group, ...(k.target.except?.length ? { except: k.target.except } : {}) }), prop: k.prop,
      keys: k.keys.map((key) => ({ t: key.t, v: typeof key.v === "object" ? colorOf(spec, key.v) : k.prop === "text" ? brandText(spec, String(key.v)) : key.v, ...(key.ease === undefined ? {} : { ease: key.ease }) })),
      ...(k.stagger?.eachMs ? { eachMs: k.stagger.eachMs, ...(k.stagger.from ? { from: k.stagger.from } : {}) } : {}),
    })),
    groups: { ...markup.groups }, splits: Object.fromEntries(Object.entries(spec.splits ?? {}).map(([part, s]) => [part, s.by])),
    rest, fit: spec.fit, scenes: (spec.scenes ?? []).map((s) => ({ startMs: s.startMs, endMs: s.endMs, parts: s.parts })), crops, videos,
    ...(audio?.kind === "audio" ? { audio: { startMs: audio.startMs ?? 0, inMs: audio.inMs ?? 0, volume: audio.volume ?? 1 } } : {}), ...(Object.keys(covered).length ? { covered } : {}), interactions,
    ...(clocks.length ? { clocks } : {}),
  };
}

export interface MotionLanding { track: number; group: string; prop: string; members: number; lastMs: number }
/** When the last member of each staggered track comes to rest. */
export function motionLandings(spec: MotionStudioSpec, markup: MotionMarkup, members = membersIn(spec, markup)): MotionLanding[] {
  return spec.tracks.flatMap((k, track) => {
    if (!("group" in k.target) || !k.stagger?.eachMs) return [];
    const movers = moversOf(k, members);
    return movers.length ? [{ track, group: k.target.group, prop: k.prop, members: movers.length, lastMs: Math.max(...movers.map((m) => m.delay)) + (k.keys[k.keys.length - 1]?.t ?? 0) }] : [];
  });
}

/** A class that belongs to this piece, so that two different ones can share a page. */
export function motionScope(spec: MotionStudioSpec): string {
  const text = JSON.stringify(spec);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `.sm-${h.toString(36)}`;
}

// Markup for a page. The HTML and React writers print the same tree.

export type MotionTree =
  | { kind: "text"; text: string }
  | { kind: "el"; tag: string; attrs: [string, string][]; children: MotionTree[] }
  /** Words that may change: one line or several, in one piece or split into members. */
  | { kind: "copy"; slot?: string; text: string; lines: boolean; split?: { part: string; by: string } }
  | { kind: "media"; slot: PictureSlot };

/** `doc` gives the words of the first frame, for text that changes over time. */
export function motionTree(spec: MotionStudioSpec, markup: MotionMarkup, doc: MotionDoc): MotionTree[] {
  const first = doc.tracks.some((k) => k.prop === "text") ? motionAt(doc, planMotion(doc, memberCounts(spec, markup)), startMs(doc)) : {};
  const build = (n: MotionNode): MotionTree => {
    if (typeof n === "string") return { kind: "text", text: brandText(spec, n) };
    const attrs: [string, string][] = [...(n.part === undefined ? [] : [["data-part", n.part] as [string, string]]), ...(n.tag === "button" ? [["type", "button"] as [string, string]] : []), ...n.attrs];
    const el = (cls: string, children: MotionTree[], tag = n.tag): MotionTree => ({ kind: "el", tag, attrs: cls ? [...attrs, ["class", cls]] : attrs, children });
    const slot = slotOf(spec, n.slot);
    if (isMediaTag(n.tag)) {
      if (slot?.kind !== "image" && slot?.kind !== "video") return el("sm-media", [], "span");
      return el("sm-media", [{ kind: "el", tag: "span", attrs: [["class", slot.crop ? "sm-frame sm-crop" : "sm-frame"]], children: [{ kind: "media", slot }] }], "span");
    }
    const fit = n.part === undefined ? undefined : spec.fit[n.part], split = n.part === undefined ? undefined : spec.splits?.[n.part];
    const plain = n.slot !== undefined || n.children.every((c) => typeof c === "string");
    const now = n.part === undefined ? undefined : first[n.part]?.text;
    const inside: MotionTree[] = plain && (fit || n.slot !== undefined)
      ? [{ kind: "copy", ...(n.slot === undefined ? {} : { slot: n.slot }), text: typeof now === "string" ? now : copyOf(spec, n), lines: fit?.mode === "wrap", ...(split && n.part !== undefined ? { split: { part: n.part, by: split.by } } : {}) }]
      : n.children.map(build);
    if (!fit) return el("", inside);
    if (fit.mode === "stretch") return el("sm-ink", inside);
    return el("sm-text", [{ kind: "el", tag: "span", attrs: [["class", `sm-fit sm-${fit.mode}`]], children: inside }]);
  };
  return markup.nodes.map(build);
}

export function motionHtml(spec: MotionStudioSpec, markup: MotionMarkup, assets: MotionAssetUrls, doc: MotionDoc): string {
  const attr = ([k, v]: [string, string]) => ` ${k}="${escAttr(v)}"`;
  const print = (n: MotionTree): string => {
    if (n.kind === "text") return escText(n.text);
    if (n.kind === "media") {
      const url = Object.hasOwn(assets, `slot:${n.slot.id}`) ? assets[`slot:${n.slot.id}`] : undefined, media = `data-media="${n.slot.id}"`;
      if (!url) return "";
      return n.slot.kind === "image" ? `<img ${media} src="${escAttr(url)}" alt="${escAttr(n.slot.alt)}">` : `<video ${media} src="${escAttr(url)}" aria-label="${escAttr(n.slot.alt)}" muted playsinline preload="auto"></video>`;
    }
    if (n.kind === "copy") {
      const text = n.lines ? n.text : oneLine(n.text), split = n.split;
      if (!split) return escText(text);
      const words = splitCopy(text, split.by).map((w) => (typeof w === "string" ? (w === "\n" ? "<br>" : w) : `<span class="sm-word">${w.map(([unit, i]) => `<span data-part="${split.part}.${i}">${escText(unit)}</span>`).join("")}</span>`)).join("");
      return `<span class="sm-say">${escText(oneLine(text))}</span><span aria-hidden="true">${words}</span>`;
    }
    return `<${n.tag}${n.attrs.map(attr).join("")}>${n.tag === "br" ? "" : `${n.children.map(print).join("")}</${n.tag}>`}`;
  };
  return motionTree(spec, markup, doc).map(print).join("");
}

// Stylesheet

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const length = (v: string | number) => (typeof v === "number" ? `${v}px` : v);
const LENGTHS = ["left", "top", "right", "bottom", "width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight", "gap", "rowGap", "columnGap", "margin", "marginTop", "marginRight", "marginBottom", "marginLeft", "padding", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "fontSize", "letterSpacing", "borderWidth", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth"] as const;
const PLAIN = ["position", "zIndex", "aspectRatio", "display", "flexDirection", "flexWrap", "flexGrow", "flexShrink", "alignItems", "alignSelf", "justifyContent", "overflow", "fontWeight", "fontStyle", "lineHeight", "textAlign", "textTransform", "textDecoration", "fontVariantNumeric", "opacity", "mixBlendMode", "isolation", "cursor", "pointerEvents", "backfaceVisibility"] as const;
const FLEX = { left: "flex-start", center: "center", right: "flex-end", top: "flex-start", bottom: "flex-end" } as const, ORIGIN = { left: "0", center: "50%", right: "100%", top: "0", bottom: "100%" } as const;

export const cssUrl = (url: string): string => `url("${url.replace(/["\\\n\r\f<>]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}")`;

function styleCss(spec: MotionStudioSpec, s: MotionStudioStyle, scope: string): [string, string][] {
  const out: [string, string][] = [], add = (k: string, v: string) => out.push([k, v]), color = (c: MotionStudioColor) => colorOf(spec, c);
  for (const k of LENGTHS) { const v = s[k]; if (v !== undefined) add(kebab(k), length(v)); }
  for (const k of PLAIN) { const v = s[k]; if (v !== undefined) add(kebab(k), String(v)); }
  if (s.borderStyle === undefined && [s.borderWidth, s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].some((w) => w !== undefined)) add("border-style", "solid");
  if (s.borderStyle !== undefined) add("border-style", s.borderStyle);
  if (s.gridColumns !== undefined) add("grid-template-columns", `repeat(${s.gridColumns}, minmax(0, 1fr))`);
  if (s.gridColumnSpan !== undefined) add("grid-column", `span ${s.gridColumnSpan}`);
  if (s.fontFamily) add("font-family", familyCss(spec, scope, s.fontFamily));
  if (s.color !== undefined) add("color", color(s.color));
  if (s.background !== undefined) add("background-color", color(s.background));
  if (s.borderColor !== undefined) add("border-color", color(s.borderColor));
  if (s.radius !== undefined) add("border-radius", Array.isArray(s.radius) ? s.radius.map(length).join(" ") : length(s.radius));
  if (s.shadows?.length) add("box-shadow", s.shadows.map((x) => `${x.inset ? "inset " : ""}${x.x}px ${x.y}px ${x.blur}px ${x.spread ?? 0}px ${color(x.color)}`).join(", "));
  if (s.textShadow) add("text-shadow", `${s.textShadow.x}px ${s.textShadow.y}px ${s.textShadow.blur}px ${color(s.textShadow.color)}`);
  if (s.blur) add("filter", `blur(${s.blur}px)`);
  if (s.backdropBlur) { add("-webkit-backdrop-filter", `blur(${s.backdropBlur}px)`); add("backdrop-filter", `blur(${s.backdropBlur}px)`); }
  if (s.perspective) add("perspective", `${s.perspective}px`);
  if (s.originX !== undefined || s.originY !== undefined) add("transform-origin", `${s.originX ?? 50}% ${s.originY ?? 50}%`);
  if (s.perspectiveOriginX !== undefined || s.perspectiveOriginY !== undefined) add("perspective-origin", `${s.perspectiveOriginX ?? 50}% ${s.perspectiveOriginY ?? 50}%`);
  if (s.preserve3d) add("transform-style", "preserve-3d");
  if (s.clipTop || s.clipRight || s.clipBottom || s.clipLeft) add("clip-path", `inset(${s.clipTop ?? 0}% ${s.clipRight ?? 0}% ${s.clipBottom ?? 0}% ${s.clipLeft ?? 0}%)`);
  return out;
}

/** Everything about the look that does not change over time. `scope` is the selector of the root element. */
export function motionCss(spec: MotionStudioSpec, markup: MotionMarkup, assets: MotionAssetUrls, scope: string): string {
  const S = scope, rules: string[] = [], rule = (selector: string, css: [string, string][]) => { if (css.length) rules.push(`${selector}{${css.map(([k, v]) => `${k}:${v}`).join(";")}}`); };
  for (const [token, font] of Object.entries(spec.brand?.fonts ?? {})) font.files?.forEach((f, i) => {
    const url = assets[`font:${token}:${i}`];
    if (url) rules.push(`@font-face{font-family:"${brandFamily(S, token)}";src:${cssUrl(url)};font-weight:${Array.isArray(f.weight) ? f.weight.join(" ") : f.weight};font-style:${f.style};font-display:block}`);
  });
  const carried = motionFonts(spec);
  for (const { key, font, style, range } of carried) {
    const url = assets[key];
    if (url) rules.push(`@font-face{font-family:"${ownFamily(S, font)}";src:${cssUrl(url)};font-weight:${font.weight.join(" ")};font-style:${style};font-display:block;unicode-range:${range}}`);
  }
  rules.push(
    `${S}{display:block;position:relative;width:100%;max-width:${spec.width}px;aspect-ratio:${spec.width}/${spec.height};overflow:hidden}`,
    `${S} .sm-stage{position:absolute;left:0;top:0;width:${spec.width}px;height:${spec.height}px;overflow:hidden;isolation:isolate;transform-origin:0 0;background:${colorOf(spec, spec.background)};color:#000;font:400 16px/1.2 system-ui,sans-serif;letter-spacing:normal;word-spacing:normal;text-align:left;text-indent:0;text-transform:none;text-shadow:none;white-space:normal;-webkit-text-size-adjust:none}`,
    `${S} .sm-stage *{box-sizing:border-box;margin:0;padding:0;border:0 solid;background:none;color:inherit;font:inherit;letter-spacing:inherit;text-align:inherit;list-style:none;appearance:none;max-width:none;min-width:0;min-height:0}`,
    `${S} :is(strong,b):not([data-part]){font-weight:bolder}`, `${S} :is(em,i):not([data-part]){font-style:italic}`,
    `${S} [data-part]{position:relative}`, `${S} button{cursor:pointer}`,
    `${S} .sm-text{display:flex;white-space:nowrap}`, `${S} .sm-fit{display:block;flex:none}`, `${S} .sm-shrink{width:max-content}`, `${S} .sm-wrap{width:100%;white-space:pre-line}`,
    `${S} .sm-word{display:inline-block;white-space:pre}`, `${S} .sm-word>span{display:inline-block}`,
    `${S} .sm-say{position:absolute;width:1px;height:1px;overflow:hidden;opacity:0;white-space:nowrap}`,
    `${S} .sm-media{display:block;overflow:hidden}`, `${S} .sm-frame{display:block;position:absolute;left:0;top:0;width:100%;height:100%;overflow:hidden}`,
    `${S} .sm-frame>*{display:block;position:absolute;left:0;top:0;width:100%;height:100%;object-fit:cover}`, `${S} .sm-crop>*{object-fit:fill;visibility:hidden}`,
  );
  if (leansUpright(carried)) rules.push(`${S} .sm-stage,${S} .sm-stage *{font-synthesis-style:auto}`);
  for (const [part, { el }] of markup.parts) {
    const at = `${S} [data-part="${part}"]`, style = spec.styles[part] ?? {}, fit = spec.fit[part], css: [string, string][] = [], offset = spec.offsets[part];
    if (isInlineTag(el.tag) && !fit) css.push(["display", "inline-block"]);
    if ((el.tag === "strong" || el.tag === "b") && style.fontWeight === undefined) css.push(["font-weight", "bolder"]);
    if ((el.tag === "em" || el.tag === "i") && style.fontStyle === undefined) css.push(["font-style", "italic"]);
    css.push(...styleCss(spec, style, S));
    if (offset) css.push(["translate", `${offset.x}px ${offset.y}px`]);
    if (fit?.mode === "stretch") {
      // The strut puts the baseline two font sizes below the top, wherever the font would have put it.
      css.push(["position", "absolute"], ["left", "0"], ["top", "0"], ["width", "max-content"], ["height", "auto"], ["line-height", "0"], ["white-space", "pre"], ["transform-origin", "0 0"], ["display", "block"]);
      rule(at, css); rule(`${at}::before`, [["content", '""'], ["display", "inline-block"], ["width", "0"], ["height", "2em"]]);
      continue;
    }
    if (fit) { const x = style.textAlign ?? "left", y = style.textVerticalAlign ?? "center"; css.push(["display", "flex"], ["flex-direction", "row"], ["align-items", FLEX[y]], ["justify-content", FLEX[x]], ["text-align", x]); rule(`${at}>.sm-fit`, [["transform-origin", `${ORIGIN[x]} ${ORIGIN[y]}`]]); }
    rule(at, css);
    const slot = isMediaTag(el.tag) ? slotOf(spec, el.slot) : undefined;
    if ((slot?.kind === "image" || slot?.kind === "video") && !slot.crop && slot.fit && slot.fit !== "cover") rule(`${at} [data-media]`, [["object-fit", slot.fit]]);
  }
  for (const part of new Set([...Object.keys(spec.styles), ...Object.keys(spec.offsets)])) if (part.includes(".")) {
    const css = styleCss(spec, spec.styles[part] ?? {}, S), offset = spec.offsets[part];
    if (offset) css.push(["translate", `${offset.x}px ${offset.y}px`]);
    rule(`${S} [data-part="${part}"]`, css);
  }
  return rules.join("\n");
}

export interface MotionRender {
  /** The class of the root element, and the selector the stylesheet uses. */
  className: string; css: string;
  /** Goes inside the root element: the stage, and the sound if there is any. */
  html: string;
  /** For `mountMotion(root, doc)`. */
  doc: MotionDoc;
}
/** Everything a page needs to show the piece: `<div class={className}>{html}</div>`, the css, and the document to mount. */
export function renderMotion(spec: MotionStudioSpec, assets: MotionAssetUrls, options: { sound?: boolean } = {}): MotionRender {
  const { markup } = readMotionMarkup(spec.html), scope = motionScope(spec), doc = compileMotion(spec, markup, scope), counts = memberCounts(spec, markup);
  const audio = spec.slots.find((s) => s.kind === "audio"), url = audio ? assets[`slot:${audio.id}`] : undefined;
  const sound = options.sound !== false && audio && url ? `<audio data-media="${audio.id}" src="${escAttr(url)}" preload="auto"></audio>` : "";
  return { className: scope.slice(1), css: `${motionCss(spec, markup, assets, scope)}\n${firstFrameCss(doc, counts)}`, html: `<div class="sm-stage">${motionHtml(spec, markup, assets, doc)}</div>${sound}`, doc };
}
