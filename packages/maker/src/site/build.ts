/**
 * Site build (Maker-D): SiteSpec -> one folder per rev (`<page>.html` + `styles.css`) plus a shared `media/` folder.
 * Pure engine: the caller passes the folders (inside makePath) and resolvers for library media and fonts, so nothing
 * here knows the data home. Canvas-to-site rules (sections in order, percent positions, cqw type) come in as section
 * HTML from apps/web/src/maker/site/from-canvas.ts.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { SITE_BUILD_MAX_BYTES, SITE_FONT_FILES_MAX, SITE_MEDIA_MAX, SITE_SECTION_ATTR, type MadeFrom, type SitePageInfo, type SiteSpec } from "@stash/schema";
import { pageDocument } from "./document";
import { escAttr, pageFile, safeClassTokens } from "./html";
import { idAllocator } from "./ids";
import { duplicateIdWarning, parseStashRef, sanitizeFragment, type MediaRef, type MediaSlot } from "./sanitize";
import { copyScrollRuntime, SCROLL_FALLBACK_CSS, ScrollRuntimeError } from "./scroll";
import { compileSiteCss, type SiteFontFace } from "./tailwind";

export class SiteBuildError extends Error {}

type ChildNode = DefaultTreeAdapterMap["node"];

export interface ResolvedMedia {
  /** Absolute local file (already contained by the caller's realpath check). */
  file: string;
  bytes: number;
}

export interface SiteFontSource {
  itemId: string;
  family: string;
  files: { file: string; format: "ttf" | "otf" | "woff" | "woff2"; style: "normal" | "italic"; variable: boolean; weight?: number }[];
}

export interface SiteBuildInput {
  spec: SiteSpec;
  /** Empty folder for this rev's pages and CSS. */
  outDir: string;
  /** Shared media folder of the site (files are copied once, named by content key). */
  mediaDir: string;
  /** A local file for a `stash:` ref; slot "image" asks for an image (a video item answers its poster). */
  resolveMedia: (ref: MediaRef, slot?: MediaSlot) => ResolvedMedia | null;
  fonts: readonly SiteFontSource[];
  defaultFont: { family: string; file: string } | null;
  tailwindDir?: string;
  maxBytes?: number;
  /**
   * Scroll mode: a scrub-ready copy (short GOP, no audio, fast start) of a video file that a `data-sc-scrub` video
   * uses, with its frame-0 poster, or null to copy the original. Called once per video before the pages are written.
   */
  encodeScrub?: (file: string) => Promise<{ video: string; poster: string } | null>;
  /** "canvas": a build from canvas frames, whose wrapper ids keep the branch-point naming (decision 7). */
  source?: "spec" | "canvas";
}

export interface SiteBuildOutput {
  pages: SitePageInfo[];
  bytes: number;
  warnings: string[];
  sources: MadeFrom[];
}

const FORMAT = { ttf: "truetype", otf: "opentype", woff: "woff", woff2: "woff2" } as const;
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

/**
 * Media named by item part and by the bytes behind it (a hash of the source file): the same part with the same bytes
 * lands on the same file, a replaced source gets a new name instead of the stale copy (audit 2026-12-09 #28). The
 * caller checks the size first, so only a file inside the site byte limit is read.
 */
export function mediaFileName(ref: MediaRef, file: string): string {
  const ext = extname(file).toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 6) || ".bin";
  let content = "";
  try {
    content = `#${createHash("sha256").update(readFileSync(file)).digest("hex")}`;
  } catch {
    // an unreadable source fails at the copy with a clear error
  }
  return `m-${hash(`${ref.itemId}#${ref.part ?? ""}${content}`)}${ext}`;
}

const refKey = (r: MediaRef) => `${r.itemId}#${r.part ?? ""}`;
const PLACEHOLDER = /^media\/ref-(\d+)$/;

/**
 * The one reader of `stash:` refs in section HTML (review 2z B2). It runs the sanitizer itself, so it sees exactly the
 * refs a build would use: a ref the sanitizer drops (inside <svg>, nested too deep, past the node limit) is never
 * listed. `refs` is every ref kept; `scrub` the refs of kept `<video data-sc-scrub>` elements (their src or <source>s).
 * Authorization (specMediaRefs) and the scrub encoder both read from here.
 */
export function sectionMediaRefs(html: string): { refs: MediaRef[]; scrub: MediaRef[] } {
  const seen: MediaRef[] = [];
  const kept = sanitizeFragment(html, { nextId: () => "s0", pages: new Set(), scroll: true, media: (r) => (seen.push(r), `media/ref-${seen.length - 1}`) });
  const refs = new Map<string, MediaRef>();
  for (const r of seen) refs.set(refKey(r), r);
  const scrub = new Map<string, MediaRef>();
  const add = (n: ChildNode) => {
    const src = "attrs" in n ? n.attrs.find((a) => a.name === "src")?.value : undefined;
    const m = src ? PLACEHOLDER.exec(src) : null;
    const ref = m ? seen[Number(m[1])] : undefined;
    if (ref) scrub.set(refKey(ref), ref);
  };
  const stack: ChildNode[] = [...(parseFragment(kept.html).childNodes as ChildNode[])].reverse();
  while (stack.length) {
    const n = stack.pop()!;
    if ("tagName" in n && n.tagName === "video" && n.attrs.some((a) => a.name === "data-sc-scrub")) {
      add(n);
      for (const c of n.childNodes as ChildNode[]) if ("tagName" in c && c.tagName === "source") add(c);
    }
    if ("childNodes" in n) stack.push(...[...(n.childNodes as ChildNode[])].reverse()); // document order
  }
  return { refs: [...refs.values()], scrub: [...scrub.values()] };
}

/** Every `stash:` ref the spec would use (the caller checks them against the run's allowed set before building). */
export function specMediaRefs(spec: SiteSpec): MediaRef[] {
  const refs = new Map<string, MediaRef>();
  for (const page of spec.pages) for (const s of page.sections) for (const r of sectionMediaRefs(s.html).refs) refs.set(refKey(r), r);
  for (const shared of [spec.header, spec.footer]) if (shared) for (const r of sectionMediaRefs(shared.html).refs) refs.set(refKey(r), r);
  return [...refs.values()];
}

/** `stash:` refs of every kept `<video data-sc-scrub>` (its src or its <source>s) in a section fragment. */
export function scrubVideoRefs(html: string): MediaRef[] {
  return sectionMediaRefs(html).scrub;
}

/**
 * The caller's resolver, answering only refs of this spec (review 2z B2): the route authorized specMediaRefs(spec), so
 * anything else (a ref only a raw parse would find, a stale scrub key) resolves to nothing and is never read or encoded.
 */
function authorizedResolver(spec: SiteSpec, resolve: SiteBuildInput["resolveMedia"]): SiteBuildInput["resolveMedia"] {
  const allowed = new Set(specMediaRefs(spec).map(refKey));
  return (ref, slot) => (allowed.has(refKey(ref)) ? resolve(ref, slot) : null);
}

/** Scrub-ready files for the scrub videos of these fragments (scroll mode with an encoder only). */
async function scrubFiles(input: Pick<SiteBuildInput, "encodeScrub" | "resolveMedia">, htmls: readonly string[]): Promise<Map<string, { video: string; poster: string }>> {
  const out = new Map<string, { video: string; poster: string }>();
  if (!input.encodeScrub) return out;
  for (const html of htmls)
    for (const ref of scrubVideoRefs(html)) {
      if (out.has(refKey(ref))) continue;
      const found = input.resolveMedia(ref, "any");
      if (!found || !/\.(mp4|webm|mov|m4v)$/i.test(found.file)) continue;
      const encoded = await input.encodeScrub(found.file);
      if (encoded) out.set(refKey(ref), encoded);
    }
  return out;
}

/**
 * The resolver with scrub-ready files in place of the originals: the video slot answers the encode, the image slot
 * (an <img> poster or a video poster attribute) answers its frame 0, so poster and first frame are one picture.
 */
function withScrub(resolve: SiteBuildInput["resolveMedia"], scrub: ReadonlyMap<string, { video: string; poster: string }>): SiteBuildInput["resolveMedia"] {
  if (!scrub.size) return resolve;
  return (ref, slot) => {
    const hit = scrub.get(refKey(ref));
    const file = hit ? (slot === "image" ? hit.poster : hit.video) : undefined;
    return file ? { file, bytes: statSync(file).size } : resolve(ref, slot);
  };
}

function singleRoot(html: string): boolean {
  const top = parseFragment(html).childNodes.filter((n) => "tagName" in n || (n.nodeName === "#text" && (n as { value: string }).value.trim() !== ""));
  if (top.length !== 1 || !("tagName" in top[0]!)) return false;
  const root = top[0] as { tagName: string; attrs: { name: string }[] };
  // A scroll act root is still wrapped, so it gets the section's anchor and aria-label like any other section.
  return ["section", "header", "footer", "nav"].includes(root.tagName) && !root.attrs.some((a) => a.name === "data-sc-act");
}

function copyOnce(src: string, dir: string, name: string): number {
  const dest = join(dir, name);
  if (!existsSync(dest)) copyFileSync(src, dest);
  return statSync(dest).size;
}

export async function buildSite(input: SiteBuildInput): Promise<SiteBuildOutput> {
  // Checked before any media is resolved or encoded (decision 4).
  const paths = input.spec.pages.map((p) => p.path);
  if (new Set(paths).size !== paths.length) throw new SiteBuildError("two pages share one path");
  const spec = canonicalSiteSpec(input.spec);
  const scroll = spec.mode === "scroll";
  const max = input.maxBytes ?? SITE_BUILD_MAX_BYTES;
  const authorized = authorizedResolver(spec, input.resolveMedia);
  const resolveMedia = scroll ? withScrub(authorized, await scrubFiles({ encodeScrub: input.encodeScrub, resolveMedia: authorized }, spec.pages.flatMap((p) => p.sections.map((s) => s.html)))) : authorized;
  const pagesOut = spec.pages;
  const pageSet = new Set(pagesOut.map((p) => p.path));
  mkdirSync(input.outDir, { recursive: true });
  mkdirSync(input.mediaDir, { recursive: true });

  const warnings: string[] = [];
  const classes = new Set<string>();
  const sources = new Map<string, MadeFrom>();
  const copied = new Map<string, string>();
  let bytes = 0;
  const media = (ref: MediaRef, slot: MediaSlot = "any"): string | null => {
    const key = `${ref.itemId}#${ref.part ?? ""}@${slot}`;
    const done = copied.get(key);
    if (done) return done;
    if (copied.size >= SITE_MEDIA_MAX) return null;
    const found = resolveMedia(ref, slot);
    if (!found) return null;
    // Check the size before the hash and the copy: an oversized source must not stay behind in the shared media folder (audit #27).
    if (bytes + statSync(found.file).size > max) throw new SiteBuildError(`the site is larger than ${Math.round(max / 1048576)} MB`);
    const name = mediaFileName(ref, found.file);
    bytes += copyOnce(found.file, input.mediaDir, name);
    if (bytes > max) throw new SiteBuildError(`the site is larger than ${Math.round(max / 1048576)} MB`);
    const src = `media/${name}`;
    copied.set(key, src);
    sources.set(`${ref.itemId}#${ref.part ?? ""}`, { itemId: ref.itemId, part: ref.part, role: "media" });
    return src;
  };

  const docs: { file: string; html: string; info: SitePageInfo }[] = [];
  pagesOut.forEach((page, pi) => {
    const nextId = idAllocator(pi);
    const used = new Set<string>();
    const ctx = { nextId, pages: pageSet, media, used, classes, warnings, scroll, canvas: input.source === "canvas" };
    const body = page.sections.map((section, si) => renderSection(section, si, ctx));
    // Shared fragments take their ids after the body, so a body keeps its ids with or without them (decision 6).
    const header = spec.header ? renderShared("header", spec.header.html, page.path, ctx) : undefined;
    const footer = spec.footer ? renderShared("footer", spec.footer.html, page.path, ctx) : undefined;
    const file = pageFile(page.path);
    const html = dedupeIds(pageDocument({ lang: spec.lang, siteTitle: spec.title, pageTitle: page.title, body: body.join("\n"), scroll, header, footer }), page.path, warnings);
    docs.push({ file, html, info: { path: page.path, title: page.title, file } });
  });
  addWarnings(warnings, linkTargetWarnings(docs.map((d) => ({ path: d.info.path, html: d.html }))));

  const done = await finishSite({ ...input, spec }, classes, docs, bytes, warnings, sources);
  return { pages: docs.map((d) => d.info), bytes: done, warnings, sources: [...sources.values()] };
}

const addWarnings = (warnings: string[], more: readonly string[]) => {
  for (const w of more) if (warnings.length < 50 && !warnings.includes(w)) warnings.push(w);
};

type Located = DefaultTreeAdapterMap["element"];
const isEl = (n: ChildNode): n is Located => "tagName" in n;

/** Every element of a parsed tree in document order. */
function elementsInOrder(root: ChildNode): Located[] {
  const out: Located[] = [];
  const stack: ChildNode[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (isEl(n)) out.push(n);
    const kids = "childNodes" in n ? (n.childNodes as ChildNode[]) : [];
    const content = isEl(n) && n.tagName === "template" ? [] : kids;
    stack.push(...[...content].reverse());
  }
  return out;
}

const LOCAL_LINK = /^(?:\.?\/)?([a-z0-9][a-z0-9-]{0,39})(?:\.html)?(#[A-Za-z][A-Za-z0-9_-]{0,79})?$/;

/** Rewrite local links to page `from` as links to index, splicing only the href attributes. */
function relinkFragment(html: string, from: string): string {
  const doc = parseFragment(html, { sourceCodeLocationInfo: true }) as unknown as ChildNode;
  const edits: { start: number; end: number; text: string }[] = [];
  for (const el of elementsInOrder(doc)) {
    if (el.tagName !== "a") continue;
    const href = el.attrs.find((a) => a.name === "href");
    const loc = el.sourceCodeLocation?.attrs?.href;
    const m = href ? LOCAL_LINK.exec(href.value.trim()) : null;
    if (!m || m[1] !== from || !loc) continue;
    edits.push({ start: loc.startOffset, end: loc.endOffset, text: `href="index${m[2] ?? ""}"` });
  }
  let out = html;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/**
 * The one canonical spec (decision 3): when no page is `index`, the first page becomes `index` and every local link
 * to its old path (sections, shared header and footer, with or without a fragment) points at `index`. Page order is
 * kept. A spec that has an index page is returned as it is.
 */
export function canonicalSiteSpec(spec: SiteSpec): SiteSpec {
  if (!spec.pages.length || spec.pages.some((p) => p.path === "index")) return spec;
  const from = spec.pages[0]!.path;
  const shared = (f: SiteSpec["header"]) => (f ? { ...f, html: relinkFragment(f.html, from) } : f);
  const out: SiteSpec = {
    ...spec,
    pages: spec.pages.map((p, i) => ({ ...p, path: i === 0 ? "index" : p.path, sections: p.sections.map((s) => ({ ...s, html: relinkFragment(s.html, from) })) })),
  };
  if (spec.header) out.header = shared(spec.header);
  if (spec.footer) out.footer = shared(spec.footer);
  return out;
}

/** Ids unique on a page (decision 5): the first use in document order stays, a later one is removed and named. */
function dedupeIds(html: string, page: string, warnings: string[]): string {
  const doc = parse(html, { sourceCodeLocationInfo: true }) as unknown as ChildNode;
  const seen = new Set<string>();
  const cuts: { start: number; end: number }[] = [];
  for (const el of elementsInOrder(doc)) {
    const id = el.attrs.find((a) => a.name === "id")?.value;
    if (id === undefined) continue;
    if (!seen.has(id)) {
      seen.add(id);
      continue;
    }
    const loc = el.sourceCodeLocation?.attrs?.id;
    if (!loc) continue;
    cuts.push({ start: /\s/.test(html[loc.startOffset - 1] ?? "") ? loc.startOffset - 1 : loc.startOffset, end: loc.endOffset });
    addWarnings(warnings, [duplicateIdWarning(page, id)]);
  }
  let out = html;
  for (const c of cuts.sort((a, b) => b.start - a.start)) out = out.slice(0, c.start) + out.slice(c.end);
  return out;
}

/** The ids of a page, optionally leaving out the elements that start inside [skip.start, skip.end). */
function pageIds(html: string, skip?: { start: number; end: number }): Set<string> {
  const doc = parse(html, { sourceCodeLocationInfo: true }) as unknown as ChildNode;
  const ids = new Set<string>();
  for (const el of elementsInOrder(doc)) {
    const at = el.sourceCodeLocation?.startOffset ?? -1;
    if (skip && at >= skip.start && at < skip.end) continue;
    const id = el.attrs.find((a) => a.name === "id")?.value;
    if (id !== undefined) ids.add(id);
  }
  return ids;
}

/**
 * In-page and cross-page link targets across the final pages: a `#x` or `page.html#x` link whose page has no element
 * with id x is reported. The link is kept (decision 5).
 */
export function linkTargetWarnings(docs: readonly { path: string; html: string }[]): string[] {
  const ids = new Map(docs.map((d) => [d.path, pageIds(d.html)]));
  const out: string[] = [];
  for (const d of docs) {
    const doc = parse(d.html) as unknown as ChildNode;
    for (const el of elementsInOrder(doc)) {
      if (el.tagName !== "a") continue;
      const href = el.attrs.find((a) => a.name === "href")?.value ?? "";
      const m = /^(?:([a-z0-9][a-z0-9-]{0,39})\.html)?#(.+)$/.exec(href);
      if (!m) continue;
      const target = ids.get(m[1] ?? d.path);
      if (!target || target.has(m[2]!)) continue;
      const w = `page "${d.path}": link ${href} has no target`;
      if (!out.includes(w)) out.push(w);
    }
  }
  return out;
}

/**
 * The shared header or footer for one page (decision 6): sanitized like a section but with no scroll motion, wrapped
 * in a <header>/<footer> unless its single root already is one, with aria-current on the nav link to this page.
 */
function renderShared(kind: "header" | "footer", html: string, page: string, ctx: SectionCtx): string {
  const top = parseFragment(html).childNodes.filter((n) => "tagName" in n || (n.nodeName === "#text" && (n as { value: string }).value.trim() !== ""));
  const wrap = !(top.length === 1 && "tagName" in top[0]! && (top[0] as { tagName: string }).tagName === kind);
  const wrapperId = wrap ? ctx.nextId() : null;
  const r = sanitizeFragment(html, {
    nextId: ctx.nextId,
    pages: ctx.pages,
    media: ctx.media,
    scroll: false,
    noScrollReason: "the shared header and footer carry no scroll motion",
    currentPage: page,
  });
  r.classes.forEach((c) => ctx.classes.add(c));
  addWarnings(ctx.warnings, r.warnings.map((w) => `${kind}: ${w}`));
  return wrap ? `<${kind} data-stash-id="${wrapperId}">\n${r.html}\n</${kind}>` : r.html;
}

interface SectionCtx {
  nextId: () => string;
  pages: ReadonlySet<string>;
  media: (ref: MediaRef, slot: MediaSlot) => string | null;
  /** Anchors already used on the page. */
  used: Set<string>;
  classes: Set<string>;
  warnings: string[];
  /** Scroll mode: keep allowed data-sc-* attributes. */
  scroll?: boolean;
  /** Section rebuild: the author ids used outside the section on this page. */
  ids?: { taken: Set<string>; page: string };
  /** A canvas build: canvas HTML has no author ids, so wrapper ids keep the naming they had (decision 7). */
  canvas?: boolean;
}

/** Sanitize one section; wrap it unless it is a single section/header/footer/nav; mark a keyed root. */
function renderSection(section: SiteSpec["pages"][number]["sections"][number], si: number, ctx: SectionCtx): string {
  const wrap = !singleRoot(section.html);
  const wrapperId = wrap ? ctx.nextId() : null;
  const r = sanitizeFragment(section.html, { nextId: ctx.nextId, pages: ctx.pages, media: ctx.media, scroll: ctx.scroll, ids: ctx.ids });
  r.classes.forEach((c) => ctx.classes.add(c));
  for (const w of r.warnings) if (ctx.warnings.length < 50 && !ctx.warnings.includes(`${section.name}: ${w}`)) ctx.warnings.push(`${section.name}: ${w}`);
  const mark = section.key ? ` ${SITE_SECTION_ATTR}="${escAttr(section.key)}"` : "";
  if (!wrap) return mark ? r.html.replace(/^(\s*)<([a-z]+)/, `$1<$2${mark}`) : r.html;
  // Builder ids never enter the author namespace (anchor-...), so the two never collide (decision 5).
  let anchor = slug(section.name);
  if (!anchor || (anchor.startsWith("anchor-") && !ctx.canvas)) anchor = `section-${si + 1}`;
  while (ctx.used.has(anchor)) anchor = `${anchor}-${si + 1}`;
  ctx.used.add(anchor);
  return `<section data-stash-id="${wrapperId}"${mark} id="${escAttr(anchor)}" aria-label="${escAttr(section.name)}">\n${r.html}\n</section>`;
}

/** Fonts (copied into media), the compiled CSS and every page file. Returns the new byte total. */
async function finishSite(
  input: Pick<SiteBuildInput, "spec" | "outDir" | "mediaDir" | "fonts" | "defaultFont" | "tailwindDir" | "maxBytes">,
  classes: ReadonlySet<string>,
  docs: readonly { file: string; html: string }[],
  bytesSoFar: number,
  warnings: string[],
  sources: Map<string, MadeFrom>,
): Promise<number> {
  const max = input.maxBytes ?? SITE_BUILD_MAX_BYTES;
  let bytes = bytesSoFar;
  // Fonts: the default text font, then the spec's families (f1 display, f2 text, f3).
  const faces: SiteFontFace[] = [];
  let fontFiles = 0;
  const addFace = (family: string, file: string, format: keyof typeof FORMAT, style: "normal" | "italic", weight: string) => {
    if (fontFiles >= SITE_FONT_FILES_MAX) return;
    const name = `f-${hash(file)}.${format}`;
    bytes += copyOnce(file, input.mediaDir, name);
    fontFiles++;
    faces.push({ family, src: `media/${name}`, format: FORMAT[format], style, weight });
  };
  if (input.defaultFont) addFace(input.defaultFont.family, input.defaultFont.file, "woff2", "normal", "100 900");
  const families: string[] = [];
  for (const f of input.fonts.slice(0, 3)) {
    if (!f.files.length) {
      // Keep the slot so font-f2 still means the second family the spec named.
      warnings.push(`font ${f.family} has no font files; the default font is used`);
      families.push(input.defaultFont?.family ?? "Inter Variable");
      continue;
    }
    families.push(f.family);
    sources.set(`${f.itemId}#font`, { itemId: f.itemId, part: null, role: "font" });
    for (const file of f.files.slice(0, 4)) addFace(f.family, file.file, file.format, file.style, file.variable ? "100 900" : String(file.weight ?? 400));
  }
  if (bytes > max) throw new SiteBuildError(`the site is larger than ${Math.round(max / 1048576)} MB`);

  const scroll = input.spec.mode === "scroll";
  const compiled = await compileSiteCss(classes, { palette: input.spec.palette, families, faces, defaultFamily: input.defaultFont?.family ?? "Inter Variable" }, input.tailwindDir);
  const css = scroll ? compiled + SCROLL_FALLBACK_CSS : compiled;
  if (scroll) {
    try {
      bytes += copyScrollRuntime(input.outDir);
    } catch (e) {
      if (e instanceof ScrollRuntimeError) throw new SiteBuildError(e.message);
      throw e;
    }
  }
  for (const d of docs) {
    writeFileSync(join(input.outDir, d.file), d.html);
    bytes += Buffer.byteLength(d.html);
  }
  writeFileSync(join(input.outDir, "styles.css"), css);
  bytes += Buffer.byteLength(css);
  if (bytes > max) throw new SiteBuildError(`the site is larger than ${Math.round(max / 1048576)} MB`);
  return bytes;
}

export interface SiteSectionRebuildInput extends Omit<SiteBuildInput, "spec"> {
  /** The spec with the section already replaced (its key, name and new html). */
  spec: SiteSpec;
  key: string;
  /** The current version's pages, in spec order, with their HTML. */
  current: readonly { path: string; title: string; file: string; html: string }[];
}

/** Where a keyed section root sits in a page: [start, end) of its element in the source. */
export function sectionRange(html: string, key: string): { start: number; end: number } | null {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const stack: ChildNode[] = [doc as unknown as ChildNode];
  while (stack.length) {
    const n = stack.pop()!;
    if ("tagName" in n && n.attrs.some((a) => a.name === SITE_SECTION_ATTR && a.value === key)) {
      const loc = n.sourceCodeLocation;
      return loc?.endTag ? { start: loc.startOffset, end: loc.endOffset } : null;
    }
    if ("childNodes" in n) stack.push(...(n.childNodes as ChildNode[]));
  }
  return null;
}

/** The highest data-stash-id counter of one page (ids are `s` + page digit + base-36 counter), or -1. */
export function maxStashCounter(html: string, pageIndex: number): number {
  const prefix = `s${pageIndex.toString(36)}`;
  let max = -1;
  for (const m of html.matchAll(/data-stash-id="(s[0-9a-z]+)"/g)) {
    const id = m[1]!;
    if (!id.startsWith(prefix)) continue;
    const n = parseInt(id.slice(prefix.length), 36);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

/**
 * Rebuild one keyed section: render it with ids past the page's highest one, splice it over the old section root and
 * copy every other byte of every page unchanged (text edits in other sections survive). CSS is compiled again over
 * the classes of the final pages, so the new section's utilities exist and the others stay.
 */
export async function rebuildSiteSection(input: SiteSectionRebuildInput): Promise<SiteBuildOutput> {
  const { spec, key } = input;
  const max = input.maxBytes ?? SITE_BUILD_MAX_BYTES;
  if (input.current.length !== spec.pages.length) throw new SiteBuildError("the stored spec does not match this version; rebuild the whole site");
  const pi = spec.pages.findIndex((p) => p.sections.some((s) => s.key === key));
  if (pi < 0) throw new SiteBuildError(`no section ${key} in the spec`);
  const si = spec.pages[pi]!.sections.findIndex((s) => s.key === key);
  const section = spec.pages[pi]!.sections[si]!;
  const page = input.current[pi]!;
  const range = sectionRange(page.html, key);
  if (!range) throw new SiteBuildError(`section ${key} is not on this version; rebuild the whole site`);
  mkdirSync(input.outDir, { recursive: true });
  mkdirSync(input.mediaDir, { recursive: true });
  const scroll = spec.mode === "scroll";
  const authorized = authorizedResolver(spec, input.resolveMedia);
  const resolveMedia = scroll ? withScrub(authorized, await scrubFiles({ encodeScrub: input.encodeScrub, resolveMedia: authorized }, [section.html])) : authorized;

  const warnings: string[] = [];
  const sources = new Map<string, MadeFrom>();
  let bytes = 0;
  const media = (ref: MediaRef, slot: MediaSlot): string | null => {
    const found = resolveMedia(ref, slot);
    if (!found) return null;
    const name = mediaFileName(ref, found.file);
    bytes += copyOnce(found.file, input.mediaDir, name);
    if (bytes > max) throw new SiteBuildError(`the site is larger than ${Math.round(max / 1048576)} MB`);
    sources.set(`${ref.itemId}#${ref.part ?? ""}`, { itemId: ref.itemId, part: ref.part, role: "media" });
    return `media/${name}`;
  };
  // The real ids outside the section, read from the parsed page (header and footer included), never a text match.
  const used = pageIds(page.html, range);
  const classes = new Set<string>();
  const html = renderSection(section, si, {
    nextId: idAllocator(pi, maxStashCounter(page.html, pi) + 1),
    pages: new Set(input.current.map((p) => p.path)),
    media,
    used,
    classes,
    warnings,
    scroll,
    ids: { taken: new Set([...used].filter((id) => id.startsWith("anchor-"))), page: page.path },
  });
  const docs = input.current.map((p, i) => ({ file: p.file, html: i === pi ? page.html.slice(0, range.start) + html + page.html.slice(range.end) : p.html }));
  // Every class of the final pages (escaped attribute values, so a quote never appears inside one).
  for (const d of docs) for (const m of d.html.matchAll(/\sclass="([^"]*)"/g)) safeClassTokens(m[1]!, 400).kept.forEach((c) => classes.add(c));
  addWarnings(warnings, linkTargetWarnings(docs.map((d, i) => ({ path: input.current[i]!.path, html: d.html }))));
  const total = await finishSite(input, classes, docs, bytes, warnings, sources);
  return { pages: input.current.map((p) => ({ path: p.path, title: p.title, file: p.file })), bytes: total, warnings, sources: [...sources.values()] };
}
