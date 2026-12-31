import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { SCROLL_ALLOWED_ATTRS, SCROLL_POINTER_ATTRS, scrollAttrOk, SITE_ALLOWED_ATTRS, SITE_ALLOWED_TAGS, SITE_ANCHOR_ID, SITE_SECTION_DEPTH_MAX, SITE_SECTION_NODES_MAX, STASH_MEDIA_REF, type ScrollAttrName, type ScrollAttrRule } from "@stash/schema";
import { escAttr, escText, isEl, safeClassTokens, safeHref, type HtmlElement, type HtmlNode } from "./html";
import { IOS_ICON_CLASS } from "./icons";

const TAGS = new Set<string>(SITE_ALLOWED_TAGS), ATTRS = new Set<string>(SITE_ALLOWED_ATTRS);
const VOID = new Set(["img", "br", "hr", "source"]), BOOLEAN = new Set(["loop", "muted", "autoplay", "playsinline", "controls"]), MEDIA_ATTR = new Set(["src", "poster"]);
const DROP = new Set(["script", "style", "iframe", "object", "embed", "template", "noscript", "textarea", "select", "form", "input", "svg", "math", "link", "meta", "base", "title", "head", "frame", "frameset", "canvas", "audio", "track", "dialog"]);
const ROLES = /^(presentation|none|img|list|listitem|navigation|banner|contentinfo|region|button|link|group|separator|heading|note|figure|article|complementary)$/;
const EXAMPLES: Partial<Record<ScrollAttrName, string>> = {
  "data-sc-count": "0 3,500", "data-sc-count-ms": "1200", "data-sc-stagger": "120", "data-sc-cue": "0.2 0.8",
  "data-sc-reveal-at": "0.3 0.7", "data-sc-count-at": "0.2 0.6", "data-sc-rise": "2", "data-sc-span": "2",
  "data-sc-pan": "0", "data-sc-parallax": "0.4", "data-sc-dwell": "0.5",
};
const UNSUPPORTED: { test: RegExp; hint: string }[] = [
  { test: /^data-sc-(delay|reveal-delay|wait|after)/, hint: 'no delay attribute; inside a scroll act reveal later with data-sc-cue="0.3 0.8" or data-sc-reveal-at="0.3 0.7" (0..1 of the act)' },
  { test: /^data-sc-(ticker|marquee|loop|scroll-x)/, hint: 'ticker movement is not supported; use data-sc-act="pan" + data-sc-pan=0..10 to move a row with the scroll' },
];
const ruleText = (r: ScrollAttrRule) =>
  r.kind === "flag" ? "a flag with no value" : r.kind === "enum" ? `one of ${r.values.join(", ")}` : r.kind === "number" ? `a number from ${r.min} to ${r.max}` : r.kind === "hex" ? "a #rrggbb colour"
    : `${r.minCount === r.maxCount ? r.minCount : `${r.minCount} to ${r.maxCount}`} numbers from ${r.min} to ${r.max}${r.commas ? " (commas allowed)" : ""}`;

export const STAGGER_NEEDS_IN = 'removed data-sc-stagger: it needs data-sc-in on the same element, e.g. <ul data-sc-in data-sc-stagger="60">; its children need nothing';
/** Each of these writes the element's transform, so the engine can run only one of them on an element. */
export const MOVES: readonly string[] = ["data-sc-cue", "data-sc-parallax", "data-sc-pan", "data-sc-tilt", "data-sc-magnet"];
export const moveClash = (has: (name: string) => boolean): boolean => MOVES.filter(has).length > 1 && (has("data-sc-tilt") || has("data-sc-magnet"));
export const scrollAttrStatic = (name: string): string => `removed ${name.slice(0, 40)}: scroll attributes work only in a scroll site; build with mode "scroll"`;
export function scrollAttrRefusal(name: string, value: string): string {
  const v = value.trim(), n = name.slice(0, 28), head = `removed ${v === "" ? n : `${n}="${v.slice(0, 18)}"`} (not allowed)`;
  if (Object.hasOwn(SCROLL_ALLOWED_ATTRS, name)) {
    const k = name as ScrollAttrName, unit = k === "data-sc-count-ms" || k === "data-sc-stagger" ? " (ms, no unit)" : "";
    return `${head}: ${name} takes ${ruleText(SCROLL_ALLOWED_ATTRS[k])}${unit}${EXAMPLES[k] ? `, e.g. "${EXAMPLES[k]}"` : ""}`;
  }
  const known = UNSUPPORTED.find((u) => u.test.test(name));
  return known ? `${head}: ${known.hint}` : `removed ${n.slice(0, 17)} (not allowed); allowed: data-sc-{${Object.keys(SCROLL_ALLOWED_ATTRS).map((k) => k.slice(8)).join(",")}}`;
}

export interface MediaRef { itemId: string; part: string | null; }
export type MediaSlot = "image" | "any";
export interface ElementSource { start: number; startTagEnd: number; endTagStart: number | null; end: number; attrs: Record<string, { start: number; end: number }>; }
export interface SanitizeResult { html: string; classes: Set<string>; media: MediaRef[]; warnings: string[]; ids: string[]; }
/** Whether an element drawn again may have this pointer attribute, and whether its stored page already has it. */
export interface StoredPointer { may: (stashId: string, name: string) => boolean; kept: (stashId: string, name: string) => boolean; }
export const pointerKey = (stashId: string, name: string): string => `${stashId} ${name}`;
interface SanitizeOptions {
  nextId: () => string; pages: ReadonlySet<string>; media: (ref: MediaRef, slot: MediaSlot) => string | null;
  scroll?: boolean; noScrollReason?: string; currentPage?: string; popover?: boolean; pointer?: StoredPointer;
  ids?: { taken: Set<string>; page: string }; map?: Map<string, ElementSource | null>;
}

export const duplicateIdWarning = (page: string, id: string): string => `page "${page}": id "${id}" is already used on this page; removed the second one`;
export const parseStashRef = (value: string): MediaRef | null => { const m = STASH_MEDIA_REF.exec(value.trim()); return m ? { itemId: m[1]!, part: m[2] ? m[2].slice(1) : null } : null; };

function movedSiblings(nodes: readonly HtmlNode[]): Set<HtmlNode> {
  const moved = new Set<HtmlNode>(), seen: { n: HtmlNode; start: number; end: number }[] = [];
  for (const n of nodes) {
    const loc = isEl(n) ? n.sourceCodeLocation : null;
    if (!loc) continue;
    for (const p of seen) if ((loc.startOffset < p.end && p.start < loc.endOffset) || loc.startOffset < p.start) { moved.add(p.n); moved.add(n); }
    seen.push({ n, start: loc.startOffset, end: loc.endOffset });
  }
  return moved;
}

function element(n: HtmlElement, tag: string, opts: SanitizeOptions, out: SanitizeResult, warn: (w: string) => void, inNav: boolean): { text: string; id: string } | null {
  const stashId = opts.nextId(), parts = [` data-stash-id="${stashId}"`], classes: string[] = [], seen = new Set<string>(), scrollAttrs: string[] = [];
  let hasSrc = false, autoplay = false, controls = false, muted = false, id: string | null = null, href: string | null = null;
  for (const a of n.attrs) {
    const name = a.name.toLowerCase();
    if (seen.has(name)) continue;
    seen.add(name);
    if (!ATTRS.has(name)) {
      if (name.startsWith("data-sc-")) {
        if (!opts.scroll) warn(opts.noScrollReason ? `removed ${name}: ${opts.noScrollReason}` : scrollAttrStatic(name));
        else if (!scrollAttrOk(name, a.value)) warn(scrollAttrRefusal(name, a.value));
        else if (opts.pointer && (SCROLL_POINTER_ATTRS as readonly string[]).includes(name) && !opts.pointer.may(stashId, name)) warn(`left ${name} off an element that was saved without it; a scroll edit sets it`);
        else scrollAttrs.push(a.value.trim() === "" ? ` ${name}` : ` ${name}="${escAttr(a.value.trim())}"`);
      } else if (/^on/.test(name) || name === "style") warn(`removed ${name} attributes`);
      continue;
    }
    if (name === "id") { if (SITE_ANCHOR_ID.test(a.value)) id = a.value; }
    else if (name === "class") {
      const { kept, refused } = safeClassTokens(a.value);
      refused.forEach((why) => warn(`removed ${why}`));
      classes.push(...kept);
      if (kept.length) parts.push(` class="${escAttr(kept.join(" "))}"`);
    } else if (name === "href") {
      if (tag !== "a") continue;
      href = safeHref(a.value, opts.pages);
      if (!href) { warn("removed links that are not pages, anchors, mailto or http(s)"); continue; }
      parts.push(` href="${escAttr(href)}"`);
      if (/^https?:/.test(href)) parts.push(` rel="noopener noreferrer"`);
    } else if (MEDIA_ATTR.has(name)) {
      if (!(tag === "img" || tag === "video" || tag === "source") || (name === "poster" && tag !== "video")) continue;
      const ref = parseStashRef(a.value), src = ref ? opts.media(ref, tag === "img" || name === "poster" ? "image" : "any") : null;
      if (!ref || !src) { warn(ref ? `media ${ref.itemId}${ref.part ? `#${ref.part}` : ""} is not available` : "removed media that is not stash:<itemId>"); continue; }
      out.media.push(ref);
      if (name === "src") hasSrc = true;
      parts.push(` ${name}="${escAttr(src)}"`);
    } else if (name === "width" || name === "height") { if (/^\d{1,5}$/.test(a.value.trim())) parts.push(` ${name}="${a.value.trim()}"`); }
    else if (BOOLEAN.has(name)) {
      if (tag !== "video") continue;
      if (name === "autoplay") autoplay = true;
      if (name === "muted") muted = true;
      if (name === "controls") controls = true;
      parts.push(` ${name}`);
    } else if (name === "popover" || name === "popovertarget") {
      if (opts.popover === false) continue;
      if (name === "popover" && tag === "div" && (a.value.trim() === "" || a.value.trim().toLowerCase() === "auto")) parts.push(` popover="auto"`);
      else if (name === "popovertarget" && tag === "button" && SITE_ANCHOR_ID.test(a.value.trim())) parts.push(` popovertarget="${a.value.trim()}"`);
      else warn(name === "popover" ? `removed popover: only <div popover="auto"> is kept` : `removed popovertarget: only a <button> naming one anchor-… panel id is kept`);
    } else if (name === "role") { if (ROLES.test(a.value.trim())) parts.push(` role="${a.value.trim()}"`); }
    else parts.push(` ${name}="${escAttr(a.value.slice(0, 500))}"`);
  }
  const scrub = scrollAttrs.includes(" data-sc-scrub"), stagger = scrollAttrs.findIndex((a) => a.startsWith(" data-sc-stagger="));
  if (scrub) for (let i = parts.length - 1; i >= 0; i--) if (parts[i] === " autoplay" || parts[i] === " loop" || parts[i] === " controls") parts.splice(i, 1);
  if (stagger >= 0 && !scrollAttrs.includes(" data-sc-in")) { scrollAttrs.splice(stagger, 1); warn(STAGGER_NEEDS_IN); }
  const at = (name: string) => scrollAttrs.findIndex((a) => a === ` ${name}` || a.startsWith(` ${name}=`));
  for (const name of ["data-sc-magnet", "data-sc-tilt"]) if (at(name) >= 0 && !opts.pointer?.kept(stashId, name) && moveClash((n) => at(n) >= 0)) {
    scrollAttrs.splice(at(name), 1);
    warn(`removed ${name}: another setting (${MOVES.filter((n) => at(n) >= 0).join(", ")}) already moves this element; put ${name} on an element inside or around it`);
  }
  parts.push(...scrollAttrs);
  if (tag === "img" && !hasSrc) return null;
  classes.forEach((c) => out.classes.add(c));
  if (id && opts.ids) { if (opts.ids.taken.has(id)) { warn(duplicateIdWarning(opts.ids.page, id)); id = null; } else opts.ids.taken.add(id); }
  if (id) parts.push(` id="${id}"`);
  if (tag === "a" && inNav && opts.currentPage && href === `${opts.currentPage}.html`) parts.push(` aria-current="page"`);
  if (tag === "img" && !seen.has("alt")) parts.push(` alt=""`);
  if (tag === "video" && (autoplay || scrub) && !muted) parts.push(" muted");
  // Nothing else on a built page can start a film, so one that neither plays itself nor follows the scroll needs its own controls.
  if (tag === "video" && !autoplay && !scrub && !controls) parts.push(" controls");
  if (tag === "button") parts.push(` type="button"`);
  if (tag !== "button" && tag !== "a" && classes.some((c) => c.replace(/^!|!$/g, "") === IOS_ICON_CLASS)) parts.push(` aria-hidden="true"`);
  return { text: parts.join(""), id: stashId };
}

export function sanitizeFragment(html: string, opts: SanitizeOptions): SanitizeResult {
  const out: SanitizeResult = { html: "", classes: new Set(), media: [], warnings: [], ids: [] }, starts = new Map<number, string>();
  const warn = (w: string) => { if (out.warnings.length < 40 && !out.warnings.includes(w)) out.warnings.push(w); };
  let count = 0;
  type Range = { start: number; end: number } | null;
  const located = (n: HtmlElement, tag: string, parent: Range): Range => {
    const loc = n.sourceCodeLocation;
    return !parent || !loc?.startTag || (!VOID.has(tag) && !loc.endTag) || loc.startOffset < parent.start || loc.endOffset > parent.end ? null : { start: loc.startOffset, end: loc.endOffset };
  };
  const record = (n: HtmlElement, tag: string, parent: Range, id: string): Range => {
    const here = located(n, tag, parent), loc = n.sourceCodeLocation;
    if (!here || !loc?.startTag) { opts.map!.set(id, null); return here; }
    const twin = starts.get(here.start);
    if (twin !== undefined) { opts.map!.set(twin, null); opts.map!.set(id, null); return here; }
    starts.set(here.start, id);
    const attrs: ElementSource["attrs"] = {};
    for (const [k, v] of Object.entries(loc.attrs ?? {})) attrs[k] = { start: v.startOffset, end: v.endOffset };
    opts.map!.set(id, { start: here.start, startTagEnd: loc.startTag.endOffset, endTagStart: loc.endTag ? loc.endTag.startOffset : null, end: here.end, attrs });
    return here;
  };
  const walk = (nodes: HtmlNode[], depth: number, inNav = false, parent: Range = { start: 0, end: html.length }): string => {
    let s = "";
    const moved = opts.map ? movedSiblings(nodes) : null;
    for (const n of nodes) {
      if (++count > SITE_SECTION_NODES_MAX) { warn(`section cut after ${SITE_SECTION_NODES_MAX} nodes`); return s; }
      if (n.nodeName === "#text") { s += escText((n as DefaultTreeAdapterMap["textNode"]).value); continue; }
      if (!isEl(n)) continue;
      const tag = n.tagName.toLowerCase();
      if (DROP.has(tag) || n.namespaceURI !== "http://www.w3.org/1999/xhtml") { warn(`removed <${tag}>`); continue; }
      if (depth > SITE_SECTION_DEPTH_MAX) { warn("nesting too deep: inner elements removed"); continue; }
      if (!TAGS.has(tag)) { warn(`unwrapped <${tag}>`); s += walk(n.childNodes, depth + 1, inNav, moved?.has(n) ? null : located(n, tag, parent)); continue; }
      const attrs = element(n, tag, opts, out, warn, inNav);
      if (attrs === null) continue;
      const here = opts.map ? record(n, tag, moved?.has(n) ? null : parent, attrs.id) : null;
      out.ids.push(attrs.id);
      s += `<${tag}${attrs.text}>${VOID.has(tag) ? "" : `${walk(n.childNodes, depth + 1, inNav || tag === "nav", here)}</${tag}>`}`;
    }
    return s;
  };
  out.html = walk(parseFragment(html, { sourceCodeLocationInfo: !!opts.map }).childNodes, 0);
  return out;
}
