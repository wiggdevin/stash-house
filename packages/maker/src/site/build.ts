import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { parse, parseFragment, serializeOuter } from "parse5";
import { chooseFontFiles, SCROLL_POINTER_ATTRS, SITE_BUILD_MAX_BYTES, SITE_FONT_FILES_MAX, SITE_MEDIA_MAX, SITE_SECTION_ATTR, type MadeFrom, type SitePageInfo, type SiteSpec } from "@stash/schema";
import { attrVal, elementsInOrder, elementText, escAttr, idAllocator, isEl, pageDocument, pageFile, safeClassTokens, type HtmlElement, type HtmlNode } from "./html";
import { duplicateIdWarning, pointerKey, sanitizeFragment, type ElementSource, type MediaRef, type MediaSlot, type StoredPointer } from "./sanitize";
import { copyScrollRuntime, SCROLL_FALLBACK_CSS, ScrollRuntimeError } from "./scroll";
import { IOS_ICON_MEDIA, IOS_ICON_NAMES, nearIconNames, verifiedIosIconFile } from "./icons";
import { ScrubEncodeError } from "../clip/scrub-encode";
import { compileSiteCss, isIosIconClass, type SiteFontFace } from "./tailwind";

export class SiteBuildError extends Error {}
export class BoundMediaMissing extends SiteBuildError { constructor(readonly itemIds: string[]) { super(`a file this version uses is gone from the site's media folder (${itemIds.join(", ")}); allow the item again or rebuild the site`); } }
export class FragmentIdsMismatch extends Error {}
/** `scrub`: a film that follows the scroll. "ready" is served exactly as it is; "failed" could not be made ready, so it keeps whatever key frames it has. */
export interface ResolvedMedia { file: string; bytes: number; scrub?: "ready" | "failed"; }
export interface SiteFontSource { itemId: string; family: string; files: { file: string; format: "ttf" | "otf" | "woff" | "woff2"; style: "normal" | "italic"; variable: boolean; /** CSS font-weight: "700", or "300 800" for a variable file. */ weight?: string }[]; }
export interface SiteBoundFonts { families: string[]; faces: SiteFontFace[]; defaultFamily: string; itemIds: string[]; warnings?: string[]; }
export interface SiteBindings { media: Record<string, string | null>; fonts?: SiteBoundFonts; }
export interface SiteMediaUse { ref: MediaRef; slot: MediaSlot; }
export interface PreparedFonts { fonts: SiteBoundFonts; copies: Map<string, string>; }
export type FragmentSlot = number | "header" | "footer";
type FragmentIds = { next: () => string } | { current: readonly string[] };
export interface RenderedFragment { html: string; ids: string[]; wrapper: string | null; classes: Set<string>; warnings: string[]; anchor: string | null; map: Map<string, ElementSource | null>; }
export interface RenderEnv { pages: ReadonlySet<string>; media: (ref: MediaRef, slot: MediaSlot) => string | null; scroll: boolean; canvas: boolean; popover?: boolean; pointer?: StoredPointer; }
export interface RenderedSite { docs: { path: string; title: string; file: string; html: string }[]; fragments: Map<FragmentSlot, RenderedFragment>[]; finals: Map<FragmentSlot, string>[]; classes: Set<string>; warnings: string[]; popover: string[]; }
export interface SiteBuildInput {
  spec: SiteSpec; outDir: string; mediaDir: string; resolveMedia: (ref: MediaRef, slot?: MediaSlot) => ResolvedMedia | null;
  fonts: readonly SiteFontSource[]; defaultFont: { family: string; file: string } | null;
  tailwindDir?: string; maxBytes?: number; encodeScrub?: (file: string) => Promise<{ video: string; poster: string } | null>;
  /** A copy of a film every browser can play, or null when the film is fine as it is. */
  encodePlay?: (file: string, opts?: { lighten?: boolean }) => Promise<string | null>;
  source?: "spec" | "canvas"; popoverFallback?: boolean; storedBuild?: boolean; bindings?: SiteBindings; newMediaDir?: string; rebind?: ReadonlySet<string>;
}
export interface SiteBuildOutput { pages: SitePageInfo[]; bytes: number; warnings: string[]; sources: MadeFrom[]; bindings: SiteBindings; anchors: (string | null)[][]; }
export interface SiteSectionRebuildInput extends Omit<SiteBuildInput, "spec"> { spec: SiteSpec; key: string; current: readonly { path: string; title: string; file: string; html: string }[]; }

const FORMAT = { ttf: "truetype", otf: "opentype", woff: "woff", woff2: "woff2" } as const;
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
export const refKey = (r: MediaRef) => `${r.itemId}#${r.part ?? ""}`;
const tooLarge = (max: number) => new SiteBuildError(`the site is larger than ${Math.round(max / 1048576)} MB`);
const topNodes = (html: string) => parseFragment(html).childNodes.filter((n) => isEl(n) || (n.nodeName === "#text" && (n as { value: string }).value.trim() !== ""));
const addWarnings = (warnings: string[], more: readonly string[]) => { for (const w of more) if (!warnings.includes(w)) warnings.push(w); };
const allSpecHtmls = (spec: Pick<SiteSpec, "pages" | "header" | "footer">) => [...spec.pages.flatMap((p) => p.sections.map((s) => s.html)), ...[spec.header, spec.footer].flatMap((f) => (f ? [f.html] : []))];
const HIDDEN_AT_BASE = new Set(["hidden", "invisible", "sr-only"]), PLACEHOLDER = /^media\/ref-(\d+)$/;
const LOCAL_LINK = /^(?:\.?\/)?([a-z0-9][a-z0-9-]{0,39})(?:\.html)?(#[A-Za-z][A-Za-z0-9_-]{0,79})?$/;

export const POPOVER_OFF = "open and close buttons are off on this build (their panels show as plain blocks) until the panels are fixed";
export const mentionsPopover = (html: string): boolean => /popover/i.test(html);
/**
 * Which elements may have movement that follows the pointer when these stored pages are drawn again: a stored element
 * only what it already has, and a new or rebuilt one (its id is not on the pages) whatever its description says.
 */
export function storedPointer(pages: readonly { html: string }[], granted: ReadonlySet<string> = new Set()): StoredPointer {
  const ids = new Set<string>(), kept = new Set<string>();
  for (const { html } of pages) for (const el of elementsInOrder(parse(html) as unknown as HtmlNode)) {
    const id = attrVal(el, "data-stash-id");
    if (!id) continue;
    ids.add(id);
    for (const n of SCROLL_POINTER_ATTRS) if (attrVal(el, n) !== undefined) kept.add(pointerKey(id, n));
  }
  return {
    may: (id, name) => !ids.has(id) || kept.has(pointerKey(id, name)) || granted.has(pointerKey(id, name)),
    kept: (id, name) => kept.has(pointerKey(id, name)),
  };
}
export const mediaBindingKey = (ref: MediaRef, slot: MediaSlot) => `${refKey(ref)}@${slot}`;
export const boundFontsOnDisk = (fonts: SiteBoundFonts, mediaDir: string) => fonts.faces.every((f) => existsSync(join(mediaDir, f.src.slice(6))));
export const pageSlots = (spec: SiteSpec, pi: number, includeShared = true): FragmentSlot[] => [
  ...(includeShared && spec.header ? (["header"] as const) : []), ...spec.pages[pi]!.sections.map((_, si) => si), ...(includeShared && spec.footer ? (["footer"] as const) : []),
];

export function mediaFileName(ref: MediaRef, file: string): string {
  const ext = extname(file).toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 6) || ".bin";
  let content = "";
  try { content = `#${createHash("sha256").update(readFileSync(file)).digest("hex")}`; } catch {}
  return `m-${hash(`${refKey(ref)}${content}`)}${ext}`;
}
export function sectionMediaRefs(html: string): { refs: MediaRef[]; scrub: MediaRef[]; uses: SiteMediaUse[] } {
  const used: SiteMediaUse[] = [];
  const kept = sanitizeFragment(html, { nextId: () => "s0", pages: new Set(), scroll: true, media: (r, slot) => (used.push({ ref: r, slot }), `media/ref-${used.length - 1}`) });
  const refs = new Map<string, MediaRef>(), uses = new Map<string, SiteMediaUse>(), scrub = new Map<string, MediaRef>();
  for (const u of used) { refs.set(refKey(u.ref), u.ref); uses.set(mediaBindingKey(u.ref, u.slot), u); }
  const add = (el: HtmlElement) => { const m = PLACEHOLDER.exec(attrVal(el, "src") ?? ""), ref = m ? used[Number(m[1])]?.ref : undefined; if (ref) scrub.set(refKey(ref), ref); };
  for (const el of elementsInOrder(parseFragment(kept.html) as unknown as HtmlNode))
    if (el.tagName === "video" && attrVal(el, "data-sc-scrub") !== undefined) { add(el); for (const c of el.childNodes) if (isEl(c) && c.tagName === "source") add(c); }
  return { refs: [...refs.values()], scrub: [...scrub.values()], uses: [...uses.values()] };
}
export function specMediaUses(spec: Pick<SiteSpec, "pages" | "header" | "footer">): SiteMediaUse[] {
  const uses = new Map<string, SiteMediaUse>();
  for (const html of allSpecHtmls(spec)) for (const u of sectionMediaRefs(html).uses) uses.set(mediaBindingKey(u.ref, u.slot), u);
  return [...uses.values()];
}
export const specMediaRefs = (spec: SiteSpec): MediaRef[] => [...new Map(specMediaUses(spec).map((u) => [refKey(u.ref), u.ref])).values()];
export const scrubVideoRefs = (html: string): MediaRef[] => sectionMediaRefs(html).scrub;
const authorizedResolver = (spec: SiteSpec, resolve: SiteBuildInput["resolveMedia"]): SiteBuildInput["resolveMedia"] => {
  const allowed = new Set(specMediaRefs(spec).map(refKey));
  return (ref, slot) => (allowed.has(refKey(ref)) ? resolve(ref, slot) : null);
};
export function boundElsewhere(input: Pick<SiteBuildInput, "bindings" | "mediaDir" | "rebind">, ref: MediaRef, slot: MediaSlot): boolean {
  const name = input.bindings?.media[mediaBindingKey(ref, slot)];
  return name !== undefined && !(typeof name === "string" && !existsSync(join(input.mediaDir, name)) && input.rebind?.has(ref.itemId));
}
type ScrubFiles = Map<string, { video: string; poster: string } | null>;
async function scrubFiles(input: Pick<SiteBuildInput, "encodeScrub" | "resolveMedia">, htmls: readonly string[]): Promise<ScrubFiles> {
  const out: ScrubFiles = new Map();
  for (const html of htmls) for (const ref of scrubVideoRefs(html)) {
    if (out.has(refKey(ref))) continue;
    const found = input.resolveMedia(ref, "any");
    if (!found || !/\.(mp4|webm|mov|m4v)$/i.test(found.file)) continue;
    out.set(refKey(ref), input.encodeScrub ? await input.encodeScrub(found.file) : null);
  }
  return out;
}
const withScrub = (resolve: SiteBuildInput["resolveMedia"], scrub: Readonly<ScrubFiles>): SiteBuildInput["resolveMedia"] =>
  !scrub.size ? resolve : (ref, slot) => {
    const hit = scrub.get(refKey(ref)), file = hit ? (slot === "image" ? hit.poster : hit.video) : undefined;
    if (file) return { file, bytes: statSync(file).size, scrub: "ready" };
    const found = resolve(ref, slot);
    return found && hit === null ? { ...found, scrub: "failed" } : found;
  };

export const PLAY_FALLBACK_WARNING = "A film could not be checked or converted, so the site uses the original file. Some browsers may not play it.";
/** Films the visitor plays, in a form every browser can play and no heavier than needed. A film that follows the scroll is never lightened here: that would cost it the key frames it seeks by. */
export async function withPlayable(resolve: SiteBuildInput["resolveMedia"], uses: readonly SiteMediaUse[], encodePlay: SiteBuildInput["encodePlay"], warnings: string[]): Promise<SiteBuildInput["resolveMedia"]> {
  if (!encodePlay) return resolve;
  const plays = new Map<string, string>(), attempted = new Set<string>(), playable = uses.flatMap(({ ref, slot }) => (slot === "image" ? [] : resolve(ref, slot) ?? []));
  // One file can be asked for under two names, so what follows the scroll is decided by the file.
  const followed = new Set(playable.filter((m) => m.scrub === "failed").map((m) => m.file));
  for (const found of playable) {
    if (found.scrub === "ready" || attempted.has(found.file) || !/\.(mp4|webm|mov|m4v)$/i.test(found.file)) continue;
    attempted.add(found.file);
    try { const file = await encodePlay(found.file, { lighten: !followed.has(found.file) }); if (file) plays.set(found.file, file); }
    catch (e) { if (!(e instanceof ScrubEncodeError)) throw e; addWarnings(warnings, [PLAY_FALLBACK_WARNING]); }
  }
  return !plays.size ? resolve : (ref, slot) => { const found = resolve(ref, slot), file = found && slot !== "image" ? plays.get(found.file) : undefined; return file ? { file, bytes: statSync(file).size } : found; };
}

export function allocateSectionWrapperAnchor(section: SiteSpec["pages"][number]["sections"][number], si: number, canvas: boolean, used: Set<string>): string | null {
  const top = topNodes(section.html);
  if (!section.anchor && top.length === 1 && isEl(top[0]!) && ["section", "header", "footer", "nav"].includes(top[0]!.tagName) && attrVal(top[0]!, "data-sc-act") === undefined) return null;
  let anchor = section.anchor ?? slug(section.name);
  if (!anchor || (anchor.startsWith("anchor-") && !canvas && !section.anchor)) anchor = `section-${si + 1}`;
  while (used.has(anchor)) anchor = `${anchor}-${si + 1}`;
  used.add(anchor);
  return anchor;
}

function copyOnce(src: string, dir: string, name: string, newDir?: string): number {
  const shared = join(dir, name);
  if (existsSync(shared)) return statSync(shared).size;
  const dest = join(newDir ?? dir, name);
  if (!existsSync(dest)) { mkdirSync(newDir ?? dir, { recursive: true }); copyFileSync(src, dest); }
  return statSync(dest).size;
}

export function siteMediaSink(opts: { resolveMedia: SiteBuildInput["resolveMedia"]; mediaDir: string; maxBytes: number; bindings?: SiteBindings; newMediaDir?: string; rebind?: ReadonlySet<string>; refuseOverCap?: boolean }) {
  const copied = new Map<string, string>(), bound: Record<string, string | null> = {}, sources = new Map<string, MadeFrom>();
  let bytes = 0;
  const overCap = () => new SiteBuildError(`the change would use more than ${SITE_MEDIA_MAX} media files; remove one first`);
  const record = (key: string, ref: MediaRef, name: string) => {
    bound[key] = name; copied.set(key, `media/${name}`); sources.set(refKey(ref), { itemId: ref.itemId, part: ref.part, role: "media" });
    return `media/${name}`;
  };
  const media = (ref: MediaRef, slot: MediaSlot = "any"): string | null => {
    const key = mediaBindingKey(ref, slot), done = copied.get(key);
    if (done) return done;
    const pinned = opts.bindings?.media[key];
    if (pinned === null) return (bound[key] = null);
    if (pinned && existsSync(join(opts.mediaDir, pinned))) {
      if (opts.refuseOverCap && copied.size >= SITE_MEDIA_MAX) throw overCap();
      if ((bytes += statSync(join(opts.mediaDir, pinned)).size) > opts.maxBytes) throw tooLarge(opts.maxBytes);
      return record(key, ref, pinned);
    }
    if (pinned && !opts.rebind?.has(ref.itemId)) throw new BoundMediaMissing([ref.itemId]);
    if (copied.size >= SITE_MEDIA_MAX && !opts.refuseOverCap) return (bound[key] = null);
    const found = opts.resolveMedia(ref, slot);
    if (!found) return (bound[key] = null);
    if (copied.size >= SITE_MEDIA_MAX) throw overCap();
    if (bytes + statSync(found.file).size > opts.maxBytes) throw tooLarge(opts.maxBytes);
    const name = mediaFileName(ref, found.file);
    if ((bytes += copyOnce(found.file, opts.mediaDir, name, opts.newMediaDir)) > opts.maxBytes) throw tooLarge(opts.maxBytes);
    return record(key, ref, name);
  };
  return { media, bound, sources, bytes: () => bytes };
}

function navHiddenAtPhone(html: string): boolean {
  let links = 0, visible = 0;
  const walk = (nodes: readonly HtmlNode[], inNav: boolean, hidden: boolean) => {
    for (const n of nodes) if (isEl(n)) {
      const h = hidden || (attrVal(n, "class")?.split(/\s+/) ?? []).some((c) => HIDDEN_AT_BASE.has(c)), nav = inNav || n.tagName === "nav";
      if (nav && n.tagName === "a") { links++; if (!h) visible++; }
      walk(n.childNodes, nav, h);
    }
  };
  walk(parseFragment(html).childNodes, false, false);
  return links >= 2 && visible === 0;
}

function renderShared(kind: "header" | "footer", html: string, page: string, nextId: () => string, env: RenderEnv): RenderedFragment {
  const top = topNodes(html), wrap = !(top.length === 1 && isEl(top[0]!) && top[0]!.tagName === kind);
  const wrapperId = wrap ? nextId() : null, map = new Map<string, ElementSource | null>();
  const r = sanitizeFragment(html, { nextId, pages: env.pages, media: env.media, scroll: false, popover: env.popover, noScrollReason: "the shared header and footer carry no scroll motion", currentPage: page, map });
  const warnings = r.warnings.map((w) => `${kind}: ${w}`);
  if (kind === "header" && navHiddenAtPhone(r.html)) warnings.push("nav_hidden_phone: the header hides every nav link at phone width; use a wrapping or scrolling link row");
  return { html: wrap ? `<${kind} data-stash-id="${wrapperId}">\n${r.html}\n</${kind}>` : r.html, ids: wrapperId ? [wrapperId, ...r.ids] : r.ids, wrapper: wrapperId, classes: r.classes, warnings, anchor: null, map };
}

function renderSection(section: SiteSpec["pages"][number]["sections"][number], si: number, nextId: () => string, env: RenderEnv, used: Set<string>, ids?: { taken: Set<string>; page: string }): RenderedFragment {
  const anchor = allocateSectionWrapperAnchor(section, si, env.canvas, used), wrapperId = anchor !== null ? nextId() : null;
  const map = new Map<string, ElementSource | null>();
  const r = sanitizeFragment(section.html, { nextId, pages: env.pages, media: env.media, scroll: env.scroll, popover: env.popover, pointer: env.pointer, ids, map });
  const warnings = r.warnings.map((w) => `${section.name}: ${w}`), mark = section.key ? ` ${SITE_SECTION_ATTR}="${escAttr(section.key)}"` : "";
  if (anchor === null) return { classes: r.classes, warnings, map, html: mark ? r.html.replace(/^(\s*)<([a-z]+)/, `$1<$2${mark}`) : r.html, ids: r.ids, wrapper: null, anchor: null };
  return { classes: r.classes, warnings, map, html: `<section data-stash-id="${wrapperId}"${mark} id="${escAttr(anchor)}" aria-label="${escAttr(section.name)}">\n${r.html}\n</section>`, ids: [wrapperId!, ...r.ids], wrapper: wrapperId, anchor };
}

function renderFragment(spec: SiteSpec, pi: number, slot: FragmentSlot, ids: FragmentIds, env: RenderEnv, used: Set<string>): RenderedFragment {
  const page = spec.pages[pi]!;
  const once = (nextId: () => string, usedNow: Set<string>) =>
    slot === "header" || slot === "footer" ? renderShared(slot, spec[slot]!.html, page.path, nextId, env) : renderSection(page.sections[slot]!, slot, nextId, env, usedNow);
  if ("next" in ids) return once(ids.next, used);
  let n = 0, i = 0;
  const probe = once(() => `t${n++}`, new Set(used));
  if (probe.ids.length !== ids.current.length) throw new FragmentIdsMismatch(`fragment ${String(slot)} of page ${page.path}`);
  const at = new Map(probe.ids.map((id, k) => [Number(id.slice(1)), k]));
  return once(() => { const k = at.get(i++); return k === undefined ? "s-dropped" : ids.current[k]!; }, used);
}

const applyCuts = (html: string, cuts: readonly { start: number; end: number }[], offset: number): string =>
  [...cuts].sort((a, b) => b.start - a.start).reduce((out, c) => out.slice(0, c.start - offset) + out.slice(c.end - offset), html);

export function popoverProblems(html: string, page: string): string[] {
  const out: string[] = [], ids = new Map<string, HtmlElement[]>(), panels: HtmlElement[] = [], targets: string[] = [];
  for (const el of elementsInOrder(parse(html) as unknown as HtmlNode)) {
    const id = attrVal(el, "id");
    if (id !== undefined) ids.set(id, [...(ids.get(id) ?? []), el]);
    if (attrVal(el, "popover") !== undefined) panels.push(el);
    const t = el.tagName === "button" ? attrVal(el, "popovertarget") : undefined;
    if (t !== undefined) targets.push(t);
  }
  for (const el of panels) {
    const id = attrVal(el, "id");
    if (id === undefined) addWarnings(out, [`page "${page}": a popover panel has no id; give it its own id="anchor-…"`]);
    else if (ids.get(id)!.length > 1) addWarnings(out, [`page "${page}": duplicate id "${id}": the panel shares it with ${ids.get(id)!.length - 1} other element(s); give each panel its own id`]);
  }
  for (const el of panels) {
    const id = attrVal(el, "id");
    if (id !== undefined && !targets.includes(id)) addWarnings(out, [`page "${page}": panel "${id}" has no button that opens it; keep a <button popovertarget="${id}">, or remove the panel too`]);
  }
  for (const t of targets) {
    const holders = ids.get(t) ?? [];
    if (!holders.length) addWarnings(out, [`page "${page}": a button opens panel "${t}", which is missing from this page; add <div popover="auto" id="${t}"> or fix the button`]);
    else if (holders.length > 1) addWarnings(out, [`page "${page}": a button opens "${t}", which is ambiguous: ${holders.length} elements on this page have that id`]);
    else if (attrVal(holders[0]!, "popover") === undefined) addWarnings(out, [`page "${page}": a button opens "${t}", which is a <${holders[0]!.tagName}>, not a panel; use <div popover="auto" id="${t}">`]);
  }
  return out;
}

export const popoverProbe = (spec: SiteSpec, env: Omit<RenderEnv, "media">): string[] =>
  allSpecHtmls(spec).some(mentionsPopover) ? renderSitePages(spec, { ...env, media: () => "media/probe" }, (pi) => ({ next: idAllocator(pi) })).popover : [];

export function renderSitePages(spec: SiteSpec, env: RenderEnv, idsFor: (pi: number, slot: FragmentSlot) => FragmentIds): RenderedSite {
  const warnings: string[] = [], classes = new Set<string>(), docs: RenderedSite["docs"] = [], fragments: RenderedSite["fragments"] = [], finals: RenderedSite["finals"] = [], popover: string[] = [];
  spec.pages.forEach((page, pi) => {
    const used = new Set<string>(), frags = new Map<FragmentSlot, RenderedFragment>();
    for (const slot of [...page.sections.map((_, si) => si), ...(spec.header ? (["header"] as const) : []), ...(spec.footer ? (["footer"] as const) : [])]) {
      const f = renderFragment(spec, pi, slot, idsFor(pi, slot), env, used);
      f.classes.forEach((c) => classes.add(c)); addWarnings(warnings, f.warnings); frags.set(slot, f);
    }
    const raw = pageDocument({ lang: spec.lang, siteTitle: spec.title, pageTitle: page.title, body: page.sections.map((_, si) => frags.get(si)!.html).join("\n"), scroll: env.scroll, header: frags.get("header")?.html, footer: frags.get("footer")?.html });
    if (env.popover !== false && raw.includes("popover")) popover.push(...popoverProblems(raw, page.path));
    const seen = new Set<string>(), cuts: { start: number; end: number }[] = [];
    for (const el of elementsInOrder(parse(raw, { sourceCodeLocationInfo: true }) as unknown as HtmlNode)) {
      const id = attrVal(el, "id"), loc = el.sourceCodeLocation?.attrs?.id;
      if (id === undefined) continue;
      if (!seen.has(id)) { seen.add(id); continue; }
      if (loc) { cuts.push({ start: /\s/.test(raw[loc.startOffset - 1] ?? "") ? loc.startOffset - 1 : loc.startOffset, end: loc.endOffset }); addWarnings(warnings, [duplicateIdWarning(page.path, id)]); }
    }
    docs.push({ path: page.path, title: page.title, file: pageFile(page.path), html: applyCuts(raw, cuts, 0) });
    fragments.push(frags);
    const out = new Map<FragmentSlot, string>();
    let at = 0;
    for (const slot of pageSlots(spec, pi)) {
      const f = frags.get(slot)!.html, start = raw.indexOf(f, at);
      if (start < 0) throw new Error(`fragment ${String(slot)} is not on page "${page.path}"`);
      out.set(slot, applyCuts(f, cuts.filter((c) => c.start >= start && c.end <= start + f.length), start));
      at = start + f.length;
    }
    finals.push(out);
  });
  addWarnings(warnings, linkTargetWarnings(docs));
  return { docs, fragments, finals, classes, warnings, popover };
}

function relinkFragment(html: string, from: string): string {
  const edits: { start: number; end: number; text: string }[] = [];
  for (const el of elementsInOrder(parseFragment(html, { sourceCodeLocationInfo: true }) as unknown as HtmlNode)) {
    const loc = el.tagName === "a" ? el.sourceCodeLocation?.attrs?.href : undefined, m = loc ? LOCAL_LINK.exec((attrVal(el, "href") ?? "").trim()) : null;
    if (m && m[1] === from) edits.push({ start: loc!.startOffset, end: loc!.endOffset, text: `href="index${m[2] ?? ""}"` });
  }
  return edits.sort((a, b) => b.start - a.start).reduce((out, e) => out.slice(0, e.start) + e.text + out.slice(e.end), html);
}

export function canonicalSiteSpec(spec: SiteSpec): SiteSpec {
  if (!spec.pages.length || spec.pages.some((p) => p.path === "index")) return spec;
  const from = spec.pages[0]!.path;
  return {
    ...spec,
    pages: spec.pages.map((p, i) => ({ ...p, path: i === 0 ? "index" : p.path, sections: p.sections.map((s) => ({ ...s, html: relinkFragment(s.html, from) })) })),
    ...(spec.header ? { header: { ...spec.header, html: relinkFragment(spec.header.html, from) } } : {}),
    ...(spec.footer ? { footer: { ...spec.footer, html: relinkFragment(spec.footer.html, from) } } : {}),
  };
}

export function fragmentIdCounts(frags: ReadonlyMap<FragmentSlot, { html: string }>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const f of frags.values()) for (const el of elementsInOrder(parse(f.html) as unknown as HtmlNode)) { const id = attrVal(el, "id"); if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1); }
  return counts;
}

function pageIds(html: string, skip?: { start: number; end: number }): Set<string> {
  const ids = new Set<string>();
  for (const el of elementsInOrder(parse(html, { sourceCodeLocationInfo: true }) as unknown as HtmlNode)) {
    const at = el.sourceCodeLocation?.startOffset ?? -1, id = attrVal(el, "id");
    if (id !== undefined && !(skip && at >= skip.start && at < skip.end)) ids.add(id);
  }
  return ids;
}

export function linkTargetWarnings(docs: readonly { path: string; html: string }[]): string[] {
  const ids = new Map(docs.map((d) => [d.path, pageIds(d.html)])), out: string[] = [];
  for (const d of docs) for (const el of elementsInOrder(parse(d.html) as unknown as HtmlNode)) {
    if (el.tagName !== "a") continue;
    const href = attrVal(el, "href") ?? "", m = /^(?:([a-z0-9][a-z0-9-]{0,39})\.html)?#(.+)$/.exec(href), target = m && ids.get(m[1] ?? d.path);
    if (target && !target.has(m[2]!)) addWarnings(out, [`page "${d.path}": link ${href} has no target`]);
  }
  return out;
}

/** The files of one family a site ships, and the weight each one really has. */
export const siteFontFiles = (files: SiteFontSource["files"]) => chooseFontFiles(files, 4);
export const siteFontName = (f: Pick<SiteFontSource["files"][number], "file" | "format">): string => `f-${hash(f.file)}.${f.format}`;
export const siteFontWeight = (f: SiteFontSource["files"][number]): string => f.weight ?? (f.variable ? "100 900" : "400");

export function planSiteFonts(input: Pick<SiteBuildInput, "fonts" | "defaultFont" | "mediaDir" | "bindings">): PreparedFonts {
  const bound = input.bindings?.fonts;
  if (bound) {
    if (!boundFontsOnDisk(bound, input.mediaDir)) throw new BoundMediaMissing(bound.itemIds.length ? bound.itemIds : ["fonts"]);
    return { fonts: bound, copies: new Map() };
  }
  const faces: SiteFontFace[] = [], itemIds: string[] = [], families: string[] = [], warnings: string[] = [], copies = new Map<string, string>();
  const addFace = (family: string, file: string, format: keyof typeof FORMAT, style: "normal" | "italic", weight: string) => {
    if (faces.length >= SITE_FONT_FILES_MAX) return;
    const name = siteFontName({ file, format });
    copies.set(name, file);
    faces.push({ family, src: `media/${name}`, format: FORMAT[format], style, weight });
  };
  if (input.defaultFont) addFace(input.defaultFont.family, input.defaultFont.file, "woff2", "normal", "100 900");
  for (const f of input.fonts.slice(0, 3)) {
    if (!f.files.length) { warnings.push(`font ${f.family} has no font files; the default font is used`); families.push(input.defaultFont?.family ?? "Inter Variable"); continue; }
    families.push(f.family); itemIds.push(f.itemId);
    for (const file of siteFontFiles(f.files)) addFace(f.family, file.file, file.format, file.style, siteFontWeight(file));
  }
  return { fonts: { families, faces, defaultFamily: input.defaultFont?.family ?? "Inter Variable", itemIds, ...(warnings.length ? { warnings } : {}) }, copies };
}

export const preparedFontBytes = (plan: PreparedFonts, mediaDir: string): number =>
  plan.fonts.faces.reduce((n, f) => { const name = f.src.slice(6), pinned = join(mediaDir, name); return n + statSync(existsSync(pinned) ? pinned : plan.copies.get(name) ?? pinned).size; }, 0);

/** Icons whose name is not in the icon font: they would show as cut-off words. */
export function iconNameWarnings(docs: readonly { path?: string; file: string; html: string }[]): string[] {
  const out: string[] = [];
  for (const d of docs) for (const el of elementsInOrder(parse(d.html) as unknown as HtmlNode)) {
    if (!(attrVal(el, "class")?.split(/\s+/) ?? []).some(isIosIconClass)) continue;
    const name = (elementText(el) ?? "").trim();
    if (IOS_ICON_NAMES.has(name)) continue;
    if (out.length >= 12) return out;
    const near = nearIconNames(name);
    addWarnings(out, [`page "${d.file.replace(/\.html$/, "")}": unknown icon "${name.slice(0, 40)}"${near.length ? `; close names: ${near.join(", ")}` : ""}`]);
  }
  return out;
}

const POPOVER_PLACEMENT_CSS = `
/* stash panels: open beside the button that opens them */
@layer base {
  @supports (position-area: block-end) {
    [popover] { inset: auto; margin: 0; position-area: block-end span-inline-end; position-try-fallbacks: flip-inline, flip-block, flip-block flip-inline; }
  }
}
`;

/** Classes put a panel in the middle, not a rule here: every stored page's stylesheet is checked against these words, by this release and the one before it. */
function offCentreWarnings(d: { file: string; html: string }): string[] {
  if (!d.html.includes(' popover="auto"')) return [];
  return elementsInOrder(parse(d.html) as unknown as HtmlNode)
    .filter((n) => { const c = (attrVal(n, "class") ?? "").split(/\s+/); return attrVal(n, "popover") !== undefined && c.includes("m-auto") && !c.includes("[position-area:none]"); })
    .map((n) => `page "${d.file.replace(/\.html$/, "")}": panel "${attrVal(n, "id")}" has m-auto but opens beside its button, partly off the screen if it is large. To centre it, use class="inset-0 m-auto max-h-dvh max-w-[100dvw] overflow-auto [position-area:none]"`);
}

/** The scroll stylesheet sets display and max-width on every picture and film outside the cascade layers, so these utilities do nothing there without an "!". */
const LOST_ON_MEDIA = /^(?:[^\s!]*:)?(?:hidden|inline|inline-block|max-w-(?!full$)\S*[^\s!])$/;
function lostClassWarnings(d: { file: string; html: string }): string[] {
  const lost = new Set(elementsInOrder(parse(d.html) as unknown as HtmlNode).filter((n) => n.tagName === "img" || n.tagName === "video").flatMap((n) => (attrVal(n, "class") ?? "").split(/\s+/).filter((c) => LOST_ON_MEDIA.test(c))));
  if (!lost.size) return [];
  return [`page "${d.file.replace(/\.html$/, "")}": ${[...lost].join(", ")} on a picture or a film does nothing on a page with scroll scenes: each one stays a visible block, no wider than its box. End the class with an exclamation mark, such as ${[...lost][0]}!, or put it on an element around the picture`];
}

/** The player drives one film per act, the first it finds there, so any other scroll film never moves, and may stay hidden. */
function stillFilmWarnings(d: { file: string; html: string }): string[] {
  if (!d.html.includes("data-sc-scrub")) return [];
  const all = elementsInOrder(parse(d.html) as unknown as HtmlNode), films = (els: readonly HtmlElement[]) => els.filter((n) => n.tagName === "video" && attrVal(n, "data-sc-scrub") !== undefined);
  const inActs = all.filter((n) => attrVal(n, "data-sc-act") !== undefined).map((act) => films(elementsInOrder(act).filter((n) => n !== act)));
  const moving = new Set(inActs.map((list) => list[0])), acted = new Set(inActs.flat());
  return films(all).filter((n) => !moving.has(n)).map((n) => `page "${d.file.replace(/\.html$/, "")}": film ${attrVal(n, "data-stash-id")} does not follow the scroll and may stay hidden: ${acted.has(n)
    ? "only the first data-sc-scrub film in an act follows the scroll. Give this one an act of its own, or use autoplay loop in place of data-sc-scrub"
    : "data-sc-scrub works only inside an act. Put the film in one, or use autoplay loop in place of data-sc-scrub"}`);
}

export const siteCssTail = (scroll: boolean, docs: readonly { html: string }[]): string =>
  (docs.some((d) => d.html.includes(' popover="auto"')) ? POPOVER_PLACEMENT_CSS : "") + (scroll ? SCROLL_FALLBACK_CSS : "");

export async function finishSite(
  input: Pick<SiteBuildInput, "spec" | "outDir" | "mediaDir" | "fonts" | "defaultFont" | "tailwindDir" | "maxBytes" | "bindings" | "newMediaDir"> & { preparedFonts?: PreparedFonts; previous?: readonly { html: string }[]; storedBuild?: boolean },
  classes: ReadonlySet<string>, docs: readonly { file: string; html: string }[], bytesSoFar: number, warnings: string[], sources: Map<string, MadeFrom>,
): Promise<{ bytes: number; fonts: SiteBoundFonts }> {
  const max = input.maxBytes ?? SITE_BUILD_MAX_BYTES;
  for (const [i, doc] of docs.entries()) {
    addWarnings(warnings, offCentreWarnings(doc));
    if (input.spec.mode === "scroll") addWarnings(warnings, [...lostClassWarnings(doc), ...stillFilmWarnings(doc)]);
    if (!doc.html.includes("<video") && !doc.html.includes("data-sc-")) continue;
    let previousVideos: Set<string> | undefined;
    for (const n of elementsInOrder(parse(doc.html) as unknown as HtmlNode)) {
      const act = attrVal(n, "data-sc-act"), extra = Number(attrVal(n, "data-sc-pan"));
      if (act === undefined) {
        for (const name of ["data-sc-dwell", "data-sc-drift"]) if (attrVal(n, name) !== undefined) addWarnings(warnings, [name + " only works on the act. Move it to data-sc-act."]);
      } else if (act === "flow" && attrVal(n, "data-sc-span") !== undefined) addWarnings(warnings, ["data-sc-span has no effect on a flow act. Use pin, pan or scrub for a fixed span."]);
      else if (act !== "flow" && Number(attrVal(n, "data-sc-span") ?? 1.5) <= 1) addWarnings(warnings, [`${act} act ${attrVal(n, "data-stash-id")} has a span of 1 or less, which gives no scroll travel. Progress will jump from 0 to 1 unless its own height is taller than the screen. Use data-sc-span="1.5" or more, or a flow act.`]);
      if (extra > 0) addWarnings(warnings, [`data-sc-pan="${extra}" ends at -${1 + extra} × horizontal overflow. The row can leave the stage. Use 0 to stop at the edge.`]);
      if (n.tagName !== "video" || ![n, ...n.childNodes].some((el) => isEl(el) && (el === n || el.tagName === "source") && /\.(png|jpe?g|gif|webp|avif)$/i.test(attrVal(el, "src") ?? ""))) continue;
      const msg = "A video source resolved to an image. Use stash:<itemId> for the video file without #cover. Use the poster in an image slot.";
      previousVideos ??= input.previous?.[i] ? new Set(elementsInOrder(parse(input.previous[i].html) as unknown as HtmlNode).filter((x) => x.tagName === "video").map((x) => serializeOuter(x))) : undefined;
      if (!input.storedBuild && !previousVideos?.has(serializeOuter(n))) throw new SiteBuildError(msg);
      addWarnings(warnings, [msg]);
    }
  }
  let bytes = bytesSoFar;
  const plan = input.preparedFonts ?? planSiteFonts(input), fonts = plan.fonts;
  if (bytes + preparedFontBytes(plan, input.mediaDir) > max) throw tooLarge(max);
  for (const face of fonts.faces) { const name = face.src.slice(6), file = plan.copies.get(name); bytes += file ? copyOnce(file, input.mediaDir, name, input.newMediaDir) : statSync(join(input.mediaDir, name)).size; }
  for (const id of fonts.itemIds) sources.set(`${id}#font`, { itemId: id, part: null, role: "font" });
  warnings.push(...(fonts.warnings ?? []));
  if ([...classes].some(isIosIconClass)) { bytes += copyOnce(verifiedIosIconFile(), input.mediaDir, IOS_ICON_MEDIA, input.newMediaDir); addWarnings(warnings, iconNameWarnings(docs)); }
  const scroll = input.spec.mode === "scroll";
  const css = (await compileSiteCss(classes, { palette: input.spec.palette, families: fonts.families, faces: fonts.faces, defaultFamily: fonts.defaultFamily }, input.tailwindDir)) + siteCssTail(scroll, docs);
  if (scroll) { try { bytes += copyScrollRuntime(input.outDir); } catch (e) { if (e instanceof ScrollRuntimeError) throw new SiteBuildError(e.message); throw e; } }
  for (const d of docs) { writeFileSync(join(input.outDir, d.file), d.html); bytes += Buffer.byteLength(d.html); }
  writeFileSync(join(input.outDir, "styles.css"), css);
  if ((bytes += Buffer.byteLength(css)) > max) throw tooLarge(max);
  return { bytes, fonts };
}

export async function buildSite(input: SiteBuildInput): Promise<SiteBuildOutput> {
  if (new Set(input.spec.pages.map((p) => p.path)).size !== input.spec.pages.length) throw new SiteBuildError("two pages share one path");
  const spec = canonicalSiteSpec(input.spec), scroll = spec.mode === "scroll", max = input.maxBytes ?? SITE_BUILD_MAX_BYTES;
  const authorized = authorizedResolver(spec, input.resolveMedia);
  const filmWarnings: string[] = [];
  const scrubbed = scroll ? withScrub(authorized, await scrubFiles({ encodeScrub: input.encodeScrub, resolveMedia: (ref, slot) => (boundElsewhere(input, ref, slot ?? "any") ? null : authorized(ref, slot)) }, spec.pages.flatMap((p) => p.sections.map((s) => s.html)))) : authorized;
  const resolveMedia = await withPlayable(scrubbed, specMediaUses(spec).filter(({ ref, slot }) => !boundElsewhere(input, ref, slot)), input.encodePlay, filmWarnings);
  mkdirSync(input.outDir, { recursive: true }); mkdirSync(input.mediaDir, { recursive: true });
  const sink = siteMediaSink({ resolveMedia, mediaDir: input.mediaDir, maxBytes: max, bindings: input.bindings, newMediaDir: input.newMediaDir, rebind: input.rebind });
  const envBase = { pages: new Set(spec.pages.map((p) => p.path)), scroll, canvas: input.source === "canvas" }, popover = popoverProbe(spec, envBase);
  if (popover.length && !input.popoverFallback) throw new SiteBuildError(popover.join("; "));
  const counters = spec.pages.map((_, pi) => ({ next: idAllocator(pi) }));
  const site = renderSitePages(spec, { ...envBase, media: sink.media, ...(popover.length ? { popover: false } : {}) }, (pi) => counters[pi]!);
  if (site.popover.length) throw new SiteBuildError(site.popover.join("; "));
  if (popover.length) site.warnings.push(`${POPOVER_OFF}: ${popover.join("; ")}`);
  addWarnings(site.warnings, filmWarnings);
  const done = await finishSite({ ...input, spec }, site.classes, site.docs, sink.bytes(), site.warnings, sink.sources);
  return {
    pages: site.docs.map(({ path, title, file }) => ({ path, title, file })), bytes: done.bytes, warnings: site.warnings, sources: [...sink.sources.values()],
    bindings: { media: sink.bound, fonts: done.fonts }, anchors: site.fragments.map((frags, pi) => spec.pages[pi]!.sections.map((_, si) => frags.get(si)!.anchor)),
  };
}

export function sectionRange(html: string, key: string): { start: number; end: number } | null {
  const loc = elementsInOrder(parse(html, { sourceCodeLocationInfo: true }) as unknown as HtmlNode).find((n) => attrVal(n, SITE_SECTION_ATTR) === key)?.sourceCodeLocation;
  return loc?.endTag ? { start: loc.startOffset, end: loc.endOffset } : null;
}

export function maxStashCounter(html: string, pageIndex: number): number {
  const prefix = `s${pageIndex.toString(36)}`;
  let max = -1;
  for (const el of elementsInOrder(parse(html) as unknown as HtmlNode, true)) {
    const sid = attrVal(el, "data-stash-id");
    if (!sid || !/^s[0-9a-z]+$/.test(sid) || !sid.startsWith(prefix)) continue;
    const n = parseInt(sid.slice(prefix.length), 36);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

export async function rebuildSiteSection(input: SiteSectionRebuildInput): Promise<SiteBuildOutput> {
  const { spec, key } = input, max = input.maxBytes ?? SITE_BUILD_MAX_BYTES;
  if (input.current.length !== spec.pages.length) throw new SiteBuildError("the stored spec does not match this version; rebuild the whole site");
  const pi = spec.pages.findIndex((p) => p.sections.some((s) => s.key === key));
  if (pi < 0) throw new SiteBuildError(`no section ${key} in the spec`);
  const si = spec.pages[pi]!.sections.findIndex((s) => s.key === key), section = spec.pages[pi]!.sections[si]!, page = input.current[pi]!, range = sectionRange(page.html, key);
  if (!range) throw new SiteBuildError(`section ${key} is not on this version; rebuild the whole site`);
  mkdirSync(input.outDir, { recursive: true }); mkdirSync(input.mediaDir, { recursive: true });
  const scroll = spec.mode === "scroll", authorized = authorizedResolver(spec, input.resolveMedia);
  const warnings: string[] = [], scrubbed = scroll ? withScrub(authorized, await scrubFiles({ encodeScrub: input.encodeScrub, resolveMedia: authorized }, [section.html])) : authorized;
  const resolveMedia = await withPlayable(scrubbed, sectionMediaRefs(section.html).uses, input.encodePlay, warnings);
  const sources = new Map<string, MadeFrom>(), used = pageIds(page.html, range), classes = new Set<string>();
  let bytes = 0;
  const media = (ref: MediaRef, slot: MediaSlot): string | null => {
    const found = resolveMedia(ref, slot);
    if (!found) return null;
    const name = mediaFileName(ref, found.file);
    if ((bytes += copyOnce(found.file, input.mediaDir, name)) > max) throw tooLarge(max);
    sources.set(refKey(ref), { itemId: ref.itemId, part: ref.part, role: "media" });
    return `media/${name}`;
  };
  const rendered = renderSection(section, si, idAllocator(pi, maxStashCounter(page.html, pi) + 1), { pages: new Set(input.current.map((p) => p.path)), media, scroll, canvas: false }, used, { taken: new Set([...used].filter((id) => id.startsWith("anchor-"))), page: page.path });
  addWarnings(warnings, rendered.warnings);
  const docs = input.current.map((p, i) => ({ file: p.file, html: i === pi ? page.html.slice(0, range.start) + rendered.html + page.html.slice(range.end) : p.html }));
  if (mentionsPopover(rendered.html)) { const problems = popoverProblems(docs[pi]!.html, page.path); if (problems.length) throw new SiteBuildError(problems.join("; ")); }
  for (const d of docs) for (const m of d.html.matchAll(/\sclass="([^"]*)"/g)) safeClassTokens(m[1]!, 400).kept.forEach((c) => classes.add(c));
  addWarnings(warnings, linkTargetWarnings(docs.map((d, i) => ({ path: input.current[i]!.path, html: d.html }))));
  const total = (await finishSite({ ...input, previous: input.current }, classes, docs, bytes, warnings, sources)).bytes;
  return { pages: input.current.map(({ path, title, file }) => ({ path, title, file })), bytes: total, warnings, sources: [...sources.values()], bindings: { media: {} }, anchors: [] };
}
