/**
 * Section fragment sanitizer (Maker-D). Agent or canvas HTML is data: it is parsed with parse5 and re-serialised
 * from scratch, keeping only SITE_ALLOWED_TAGS and SITE_ALLOWED_ATTRS. Scripts, styles, frames, forms and SVG go with
 * their content; any other unknown tag is unwrapped (its children stay). Media is `stash:<itemId>#<part>` only and is
 * turned into a local `media/...` file by the caller's resolver. Every element gets a stable `data-stash-id`.
 */
import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { scrollAttrOk, SITE_ALLOWED_ATTRS, SITE_ALLOWED_TAGS, SITE_ANCHOR_ID, SITE_SECTION_DEPTH_MAX, SITE_SECTION_NODES_MAX, STASH_MEDIA_REF } from "@stash/schema";
import { escAttr, escText, safeClassTokens, safeHref } from "./html";
import { scrollAttrRefusal, scrollAttrStatic, STAGGER_NEEDS_IN } from "./scroll-hints";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const TAGS = new Set<string>(SITE_ALLOWED_TAGS);
const ATTRS = new Set<string>(SITE_ALLOWED_ATTRS);
const VOID = new Set(["img", "br", "hr", "source"]);
/** Dropped with everything inside them. */
const DROP = new Set(["script", "style", "iframe", "object", "embed", "template", "noscript", "textarea", "select", "form", "input", "svg", "math", "link", "meta", "base", "title", "head", "frame", "frameset", "canvas", "audio", "track", "dialog"]);
const BOOLEAN = new Set(["loop", "muted", "autoplay", "playsinline"]);
const MEDIA_ATTR = new Set(["src", "poster"]);
const ROLES = /^(presentation|none|img|list|listitem|navigation|banner|contentinfo|region|button|link|group|separator|heading|note|figure|article|complementary)$/;
const MAX_NODES = SITE_SECTION_NODES_MAX;
const MAX_DEPTH = SITE_SECTION_DEPTH_MAX;

export interface MediaRef {
  itemId: string;
  part: string | null;
}

export interface SanitizeOptions {
  /** Allocates the next data-stash-id. */
  nextId: () => string;
  /** The site's page paths, for internal links. */
  pages: ReadonlySet<string>;
  /**
   * `stash:` media -> local src (`media/<file>`), or null when it cannot be used (then the attribute is dropped).
   * `slot` is "image" for <img src> and <video poster> (a video item gives its poster image there), else "any".
   */
  media: (ref: MediaRef, slot: MediaSlot) => string | null;
  /** Scroll-mode site: also keep `data-sc-*` attributes that pass `scrollAttrOk` (never a script, never a URL). */
  scroll?: boolean;
  /** Why data-sc-* is refused when `scroll` is off (default: the site is not a scroll site). */
  noScrollReason?: string;
  /**
   * Shared header or footer only: the page being drawn. A sanitized `<a>` inside a `<nav>` whose link is exactly that
   * page's file gets `aria-current="page"` (never taken from input).
   */
  currentPage?: string;
  /**
   * W5-E5: keep `popover="auto"` on a div and `popovertarget` on a button (default on). Off draws a page as a build
   * before W5-E5 drew it: both dropped without a word (a base drawn that way still verifies; see write.ts).
   */
  popover?: boolean;
  /** Section rebuild: author ids already used on the page (outside the section). A second use is dropped and named. */
  ids?: { taken: Set<string>; page: string };
  /**
   * Element map (S3b-1 decision 2): emitted data-stash-id -> where that element sits in `html`. An element whose place
   * the parser repaired (no start tag, a missing end tag, outside its parent, a shared start) maps to null: an edit
   * there is refused as ambiguous.
   */
  map?: Map<string, ElementSource | null>;
}

/** Source offsets of one element in a fragment (parse5 locations). */
export interface ElementSource {
  start: number;
  /** End of the start tag (its ">" + 1). */
  startTagEnd: number;
  /** Start of the end tag; null for a void element. */
  endTagStart: number | null;
  end: number;
  attrs: Record<string, { start: number; end: number }>;
}

/** The warning for an author id used twice on one page. */
export const duplicateIdWarning = (page: string, id: string): string => `page "${page}": id "${id}" is already used on this page; removed the second one`;

/** What a media attribute can show: an image only (img src, video poster), or any image or video. */
export type MediaSlot = "image" | "any";

export interface SanitizeResult {
  html: string;
  classes: Set<string>;
  media: MediaRef[];
  warnings: string[];
  /** The data-stash-ids written, in document order. */
  ids: string[];
}

export function parseStashRef(value: string): MediaRef | null {
  const m = STASH_MEDIA_REF.exec(value.trim());
  if (!m) return null;
  return { itemId: m[1]!, part: m[2] ? m[2].slice(1) : null };
}

const isElement = (n: Node): n is Element => "tagName" in n;

/** Sanitize one section fragment. Never throws on bad markup: what cannot be kept is dropped and reported. */
export function sanitizeFragment(html: string, opts: SanitizeOptions): SanitizeResult {
  const out: SanitizeResult = { html: "", classes: new Set(), media: [], warnings: [], ids: [] };
  const starts = new Map<number, string>();
  const warn = (w: string) => {
    if (out.warnings.length < 40 && !out.warnings.includes(w)) out.warnings.push(w);
  };
  let count = 0;
  type Range = { start: number; end: number } | null;
  const walk = (nodes: Node[], depth: number, inNav = false, parent: Range = { start: 0, end: html.length }): string => {
    let s = "";
    const moved = opts.map ? movedSiblings(nodes) : null;
    for (const n of nodes) {
      if (++count > MAX_NODES) {
        warn(`section cut after ${MAX_NODES} nodes`);
        return s;
      }
      if (n.nodeName === "#text") {
        s += escText((n as DefaultTreeAdapterMap["textNode"]).value);
        continue;
      }
      if (!isElement(n)) continue; // comments, doctype
      const tag = n.tagName.toLowerCase();
      if (DROP.has(tag) || n.namespaceURI !== "http://www.w3.org/1999/xhtml") {
        warn(`removed <${tag}>`);
        continue;
      }
      if (depth > MAX_DEPTH) {
        warn("nesting too deep: inner elements removed");
        continue;
      }
      if (!TAGS.has(tag)) {
        warn(`unwrapped <${tag}>`);
        s += walk(n.childNodes, depth + 1, inNav, moved?.has(n) ? null : located(n, tag, parent));
        continue;
      }
      const attrs = element(n, tag, opts, out, warn, inNav);
      if (attrs === null) continue;
      const here = opts.map ? record(n, tag, moved?.has(n) ? null : parent, attrs.id) : null;
      out.ids.push(attrs.id);
      s += `<${tag}${attrs.text}>`;
      if (VOID.has(tag)) continue;
      s += walk(n.childNodes, depth + 1, inNav || tag === "nav", here);
      s += `</${tag}>`;
    }
    return s;
  };
  /** The element's own range when the parser kept it where the source put it, else null. */
  const located = (n: Element, tag: string, parent: Range): Range => {
    const loc = n.sourceCodeLocation;
    if (!parent || !loc?.startTag || (!VOID.has(tag) && !loc.endTag)) return null;
    if (loc.startOffset < parent.start || loc.endOffset > parent.end) return null;
    return { start: loc.startOffset, end: loc.endOffset };
  };
  const record = (n: Element, tag: string, parent: Range, id: string): Range => {
    const here = located(n, tag, parent);
    const loc = n.sourceCodeLocation;
    if (!here || !loc?.startTag) {
      opts.map!.set(id, null);
      return here;
    }
    const twin = starts.get(here.start);
    if (twin !== undefined) {
      opts.map!.set(twin, null);
      opts.map!.set(id, null);
      return here;
    }
    starts.set(here.start, id);
    const attrs: ElementSource["attrs"] = {};
    for (const [k, v] of Object.entries(loc.attrs ?? {})) attrs[k] = { start: v.startOffset, end: v.endOffset };
    opts.map!.set(id, { start: here.start, startTagEnd: loc.startTag.endOffset, endTagStart: loc.endTag ? loc.endTag.startOffset : null, end: here.end, attrs });
    return here;
  };
  out.html = walk(parseFragment(html, { sourceCodeLocationInfo: !!opts.map }).childNodes, 0);
  return out;
}

/**
 * Siblings parse5 moved (fix batch, WARN 3): foster parenting puts an element out of a table before it, and the
 * adoption agency splits and clones formatting elements, so a sibling's source range then overlaps another's. Both
 * siblings of such a pair get no source map (an edit is refused as ambiguous); siblings in source order keep theirs.
 */
function movedSiblings(nodes: readonly Node[]): Set<Node> {
  const moved = new Set<Node>();
  const seen: { n: Node; start: number; end: number }[] = [];
  for (const n of nodes) {
    const loc = isElement(n) ? n.sourceCodeLocation : null;
    if (!loc) continue;
    for (const p of seen)
      if (loc.startOffset < p.end && p.start < loc.endOffset) {
        moved.add(p.n);
        moved.add(n);
      } else if (loc.startOffset < p.start) {
        moved.add(p.n);
        moved.add(n);
      }
    seen.push({ n, start: loc.startOffset, end: loc.endOffset });
  }
  return moved;
}

/** The attribute string of one kept element and its id, or null to drop the element (an image without usable media). */
function element(n: Element, tag: string, opts: SanitizeOptions, out: SanitizeResult, warn: (w: string) => void, inNav: boolean): { text: string; id: string } | null {
  const stashId = opts.nextId();
  const parts: string[] = [` data-stash-id="${stashId}"`];
  const classes: string[] = [];
  let hasSrc = false;
  let autoplay = false;
  let muted = false;
  const seen = new Set<string>();
  const scrollAttrs: string[] = [];
  let id: string | null = null;
  let href: string | null = null;
  for (const a of n.attrs) {
    const name = a.name.toLowerCase();
    if (seen.has(name)) continue;
    seen.add(name);
    if (!ATTRS.has(name)) {
      if (name.startsWith("data-sc-")) {
        if (!opts.scroll) warn(opts.noScrollReason ? `removed ${name}: ${opts.noScrollReason}` : scrollAttrStatic(name));
        else if (!scrollAttrOk(name, a.value)) warn(scrollAttrRefusal(name, a.value));
        else scrollAttrs.push(a.value.trim() === "" ? ` ${name}` : ` ${name}="${escAttr(a.value.trim())}"`);
        continue;
      }
      if (/^on/.test(name) || name === "style") warn(`removed ${name} attributes`);
      continue;
    }
    if (name === "id") {
      // Decision 5: an author id is a link target in its own namespace, checked on the decoded value (parse5 decodes).
      if (SITE_ANCHOR_ID.test(a.value)) id = a.value;
    } else if (name === "class") {
      const { kept, dropped } = safeClassTokens(a.value);
      if (dropped) warn("removed unsafe class names");
      classes.push(...kept);
      if (kept.length) parts.push(` class="${escAttr(kept.join(" "))}"`);
    } else if (name === "href") {
      if (tag !== "a") continue;
      href = safeHref(a.value, opts.pages);
      if (!href) {
        warn("removed links that are not pages, anchors, mailto or http(s)");
        continue;
      }
      parts.push(` href="${escAttr(href)}"`);
      if (/^https?:/.test(href)) parts.push(` rel="noopener noreferrer"`);
    } else if (MEDIA_ATTR.has(name)) {
      if (!(tag === "img" || tag === "video" || tag === "source") || (name === "poster" && tag !== "video")) continue;
      const ref = parseStashRef(a.value);
      const src = ref ? opts.media(ref, tag === "img" || name === "poster" ? "image" : "any") : null;
      if (!ref || !src) {
        warn(ref ? `media ${ref.itemId}${ref.part ? `#${ref.part}` : ""} is not available` : "removed media that is not stash:<itemId>");
        continue;
      }
      out.media.push(ref);
      if (name === "src") hasSrc = true;
      parts.push(` ${name}="${escAttr(src)}"`);
    } else if (name === "width" || name === "height") {
      if (/^\d{1,5}$/.test(a.value.trim())) parts.push(` ${name}="${a.value.trim()}"`);
    } else if (BOOLEAN.has(name)) {
      if (tag !== "video") continue;
      if (name === "autoplay") autoplay = true;
      if (name === "muted") muted = true;
      parts.push(` ${name}`);
    } else if (name === "popover" || name === "popovertarget") {
      if (opts.popover === false) continue;
      // A panel is a div; only the light-dismiss kind (Esc and a click outside close it). The target is checked on the
      // assembled page (popoverProblems in build.ts).
      if (name === "popover" && tag === "div" && (a.value.trim() === "" || a.value.trim().toLowerCase() === "auto")) parts.push(` popover="auto"`);
      else if (name === "popovertarget" && tag === "button" && SITE_ANCHOR_ID.test(a.value.trim())) parts.push(` popovertarget="${a.value.trim()}"`);
      else warn(name === "popover" ? `removed popover: only <div popover="auto"> is kept` : `removed popovertarget: only a <button> naming one anchor-… panel id is kept`);
    } else if (name === "role") {
      if (ROLES.test(a.value.trim())) parts.push(` role="${a.value.trim()}"`);
    } else {
      // alt, title, aria-label: plain text.
      parts.push(` ${name}="${escAttr(a.value.slice(0, 500))}"`);
    }
  }
  // A scrub video is driven by scroll: it never plays or loops on its own.
  const scrub = scrollAttrs.some((a) => a === " data-sc-scrub");
  if (scrub) for (let i = parts.length - 1; i >= 0; i--) if (parts[i] === " autoplay" || parts[i] === " loop") parts.splice(i, 1);
  // The runtime staggers only the children of an element that also reveals (data-sc-in); without it they stay hidden.
  const stagger = scrollAttrs.findIndex((a) => a.startsWith(" data-sc-stagger="));
  if (stagger >= 0 && !scrollAttrs.includes(" data-sc-in")) {
    scrollAttrs.splice(stagger, 1);
    warn(STAGGER_NEEDS_IN);
  }
  parts.push(...scrollAttrs);
  if (tag === "img" && !hasSrc) return null;
  // Only a kept element adds classes: CSS from a site's final pages equals the CSS of a full build (S3b-1 decision 7).
  for (const c of classes) out.classes.add(c);
  if (id && opts.ids) {
    if (opts.ids.taken.has(id)) {
      warn(duplicateIdWarning(opts.ids.page, id));
      id = null;
    } else opts.ids.taken.add(id);
  }
  if (id) parts.push(` id="${id}"`);
  if (tag === "a" && inNav && opts.currentPage && href === `${opts.currentPage}.html`) parts.push(` aria-current="page"`);
  if (tag === "img" && !seen.has("alt")) parts.push(` alt=""`);
  if (tag === "video" && (autoplay || scrub) && !muted) parts.push(" muted");
  if (tag === "button") parts.push(` type="button"`);
  return { text: parts.join(""), id: stashId };
}
