/**
 * Site build (Maker-D): SiteSpec -> one folder per rev (`<page>.html` + `styles.css`) plus a shared `media/` folder.
 * Pure engine: the caller passes the folders (inside makePath) and resolvers for library media and fonts, so nothing
 * here knows the data home. Canvas-to-site rules (sections in order, percent positions, cqw type) come in as section
 * HTML from apps/web/src/maker/site/from-canvas.ts.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { parse, serializeOuter, parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { SITE_BUILD_MAX_BYTES, SITE_FONT_FILES_MAX, SITE_MEDIA_MAX, SITE_SECTION_ATTR, type MadeFrom, type SitePageInfo, type SiteSpec } from "@stash/schema";
import { pageDocument } from "./document";
import { escAttr, pageFile, safeClassTokens } from "./html";
import { idAllocator } from "./ids";
import { duplicateIdWarning, sanitizeFragment, type ElementSource, type MediaRef, type MediaSlot } from "./sanitize";
import { copyScrollRuntime, SCROLL_FALLBACK_CSS, ScrollRuntimeError } from "./scroll";
import { compileSiteCss, type SiteFontFace } from "./tailwind";

export class SiteBuildError extends Error {}

/**
 * A ref or font the rev binds whose file is gone from media/ (S3b-1 ruling 4). It is never resolved again silently:
 * only when the caller authorized the item first (`rebind`).
 */
export class BoundMediaMissing extends SiteBuildError {
  constructor(readonly itemIds: string[]) {
    super(`a file this version uses is gone from the site's media folder (${itemIds.join(", ")}); allow the item again or rebuild the site`);
  }
}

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
  /**
   * W5-E5: the stored spec sent back unchanged (Build again). A page whose panels fail popoverProblems is then drawn
   * as before W5-E5 (popover attributes dropped) with a warning, never refused: a spec stored by an older build may
   * hold attributes that build dropped. New input is refused instead.
   */
  popoverFallback?: boolean;
  /** Rebuilding the identical stored spec may retain pre-validation video slots. */
  storedBuild?: boolean;
  /** The rev's bindings when the stored spec is built again unchanged (S3b-1 decision 5). */
  bindings?: SiteBindings;
  /**
   * Where new media and font files go (the rev's staging folder, fix batch BLOCK 4). The caller moves each one into
   * mediaDir at commit, only when absent there, so a failed write never deletes a shared file. Absent: mediaDir.
   */
  newMediaDir?: string;
  /** Item ids the caller authorized: a bound ref of one of them whose file is gone may be resolved again (ruling 4). */
  rebind?: ReadonlySet<string>;
}

export interface SiteBuildOutput {
  pages: SitePageInfo[];
  bytes: number;
  warnings: string[];
  sources: MadeFrom[];
  /** What media and fonts resolved to (provenance `bindings`). */
  bindings: SiteBindings;
  /** The anchor each wrapped section took, per page and section (null: not wrapped). */
  anchors: (string | null)[][];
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
export function sectionMediaRefs(html: string): { refs: MediaRef[]; scrub: MediaRef[]; uses: SiteMediaUse[] } {
  const used: SiteMediaUse[] = [];
  const kept = sanitizeFragment(html, { nextId: () => "s0", pages: new Set(), scroll: true, media: (r, slot) => (used.push({ ref: r, slot }), `media/ref-${used.length - 1}`) });
  const seen = used.map((u) => u.ref);
  const refs = new Map<string, MediaRef>();
  for (const r of seen) refs.set(refKey(r), r);
  const uses = new Map<string, SiteMediaUse>();
  for (const u of used) uses.set(mediaBindingKey(u.ref, u.slot), u);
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
  return { refs: [...refs.values()], scrub: [...scrub.values()], uses: [...uses.values()] };
}

/** One media use: a ref and the slot it is drawn in (S3b-1 decision 5: bindings and authorization are per slot). */
export interface SiteMediaUse {
  ref: MediaRef;
  slot: MediaSlot;
}

/** Every media use (ref and slot) the spec would draw: what a write must authorize unless the rev binds it. */
export function specMediaUses(spec: Pick<SiteSpec, "pages" | "header" | "footer">): SiteMediaUse[] {
  const uses = new Map<string, SiteMediaUse>();
  const htmls = [...spec.pages.flatMap((p) => p.sections.map((s) => s.html)), ...[spec.header, spec.footer].flatMap((f) => (f ? [f.html] : []))];
  for (const html of htmls) for (const u of sectionMediaRefs(html).uses) uses.set(mediaBindingKey(u.ref, u.slot), u);
  return [...uses.values()];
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

/**
 * True when a use is bound and keeps its bound file: a bound use is never resolved or encoded again, unless its file
 * is gone and the caller authorized the item again (ruling 4, WARN 6).
 */
export function boundElsewhere(input: Pick<SiteBuildInput, "bindings" | "mediaDir" | "rebind">, ref: MediaRef, slot: MediaSlot): boolean {
  const name = input.bindings?.media[mediaBindingKey(ref, slot)];
  if (name === undefined) return false;
  return !(typeof name === "string" && !existsSync(join(input.mediaDir, name)) && input.rebind?.has(ref.itemId));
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

/** The wrapper/anchor decision shared by the renderer and structural-write anchor reservation. */
export function allocateSectionWrapperAnchor(section: SiteSpec["pages"][number]["sections"][number], si: number, canvas: boolean, used: Set<string>): string | null {
  if (singleRoot(section.html) && !section.anchor) return null;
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
  if (!existsSync(dest)) {
    mkdirSync(newDir ?? dir, { recursive: true });
    copyFileSync(src, dest);
  }
  return statSync(dest).size;
}

/** The binding key of one media use: item part and slot (S3b-1 decision 5). */
export const mediaBindingKey = (ref: MediaRef, slot: MediaSlot) => `${ref.itemId}#${ref.part ?? ""}@${slot}`;

/** Fonts as a build used them: the CSS faces (files in media/) and the family slots (S3b-1 decision 5). */
export interface SiteBoundFonts {
  families: string[];
  faces: SiteFontFace[];
  defaultFamily: string;
  /** Font items that gave files (madeFrom role "font"). */
  itemIds: string[];
  /** Font warnings of the build that bound them (kept with every redraw). */
  warnings?: string[];
}

/**
 * What a rev's media and fonts resolved to (provenance `bindings`). A bound ref is never resolved again: a redraw of
 * the same spec writes the same media names, even when the library file changed since.
 */
export interface SiteBindings {
  /** mediaBindingKey -> file name in media/, or null when the ref had no usable media. */
  media: Record<string, string | null>;
  fonts?: SiteBoundFonts;
}

/** True when every face file of bound fonts is still in media/. */
export const boundFontsOnDisk = (fonts: SiteBoundFonts, mediaDir: string) => fonts.faces.every((f) => existsSync(join(mediaDir, f.src.slice("media/".length))));

/** Shared media handling of one render: bindings first, then the resolver; copies tracked for clean-up. */
export function siteMediaSink(opts: {
  resolveMedia: SiteBuildInput["resolveMedia"];
  mediaDir: string;
  maxBytes: number;
  bindings?: SiteBindings;
  newMediaDir?: string;
  rebind?: ReadonlySet<string>;
  /** A targeted write: a use past SITE_MEDIA_MAX is refused, never dropped (WARN 2). A full build drops fresh ones. */
  refuseOverCap?: boolean;
}) {
  const copied = new Map<string, string>();
  const bound: Record<string, string | null> = {};
  const sources = new Map<string, MadeFrom>();
  let bytes = 0;
  const tooLarge = () => new SiteBuildError(`the site is larger than ${Math.round(opts.maxBytes / 1048576)} MB`);
  const overCap = () => new SiteBuildError(`the change would use more than ${SITE_MEDIA_MAX} media files; remove one first`);
  const media = (ref: MediaRef, slot: MediaSlot = "any"): string | null => {
    const key = mediaBindingKey(ref, slot);
    const done = copied.get(key);
    if (done) return done;
    const pinned = opts.bindings?.media[key];
    if (pinned === null) return (bound[key] = null);
    if (pinned && existsSync(join(opts.mediaDir, pinned))) {
      // Every final use counts, pinned too; a bound use is never dropped (WARN 2).
      if (opts.refuseOverCap && copied.size >= SITE_MEDIA_MAX) throw overCap();
      bytes += statSync(join(opts.mediaDir, pinned)).size;
      if (bytes > opts.maxBytes) throw tooLarge();
      bound[key] = pinned;
      copied.set(key, `media/${pinned}`);
      sources.set(`${ref.itemId}#${ref.part ?? ""}`, { itemId: ref.itemId, part: ref.part, role: "media" });
      return `media/${pinned}`;
    }
    if (pinned && !opts.rebind?.has(ref.itemId)) throw new BoundMediaMissing([ref.itemId]);
    if (copied.size >= SITE_MEDIA_MAX && !opts.refuseOverCap) return (bound[key] = null);
    const found = opts.resolveMedia(ref, slot);
    if (!found) return (bound[key] = null);
    if (copied.size >= SITE_MEDIA_MAX) throw overCap();
    // Check the size before the hash and the copy: an oversized source must not stay behind in the shared media folder (audit #27).
    if (bytes + statSync(found.file).size > opts.maxBytes) throw tooLarge();
    const name = mediaFileName(ref, found.file);
    bytes += copyOnce(found.file, opts.mediaDir, name, opts.newMediaDir);
    if (bytes > opts.maxBytes) throw tooLarge();
    const src = `media/${name}`;
    copied.set(key, src);
    bound[key] = name;
    sources.set(`${ref.itemId}#${ref.part ?? ""}`, { itemId: ref.itemId, part: ref.part, role: "media" });
    return src;
  };
  return { media, bound, sources, bytes: () => bytes };
}

/** How one fragment takes its ids: a page-wide counter, or the ids it already has (two passes, see renderFragment). */
export type FragmentIds = { next: () => string } | { current: readonly string[] };

/** One rendered fragment of one page. `ids` in document order; `wrapper` the builder wrapper's id, if any. */
export interface RenderedFragment {
  html: string;
  ids: string[];
  wrapper: string | null;
  classes: Set<string>;
  warnings: string[];
  anchor: string | null;
  map: Map<string, ElementSource | null>;
}

/** The ids of a fragment do not match the ones the page holds (a hand-changed or older page). */
export class FragmentIdsMismatch extends Error {}

export interface RenderEnv {
  pages: ReadonlySet<string>;
  media: (ref: MediaRef, slot: MediaSlot) => string | null;
  scroll: boolean;
  canvas: boolean;
  /** W5-E5: false draws as before W5-E5 (no popover attributes kept); absent or true keeps them. */
  popover?: boolean;
}

/** A page's fragments: `${si}` for body sections, "header", "footer". */
export type FragmentSlot = number | "header" | "footer";

/**
 * Render one fragment. With `current` ids it renders twice: once with throwaway ids to learn which allocations reach
 * the output (a dropped image still takes one), then with those allocations mapped onto the current ids in order.
 */
export function renderFragment(spec: SiteSpec, pi: number, slot: FragmentSlot, ids: FragmentIds, env: RenderEnv, used: Set<string>): RenderedFragment {
  const page = spec.pages[pi]!;
  const once = (nextId: () => string, usedNow: Set<string>): RenderedFragment =>
    slot === "header" || slot === "footer"
      ? renderShared(slot, spec[slot]!.html, page.path, nextId, env)
      : renderSection(page.sections[slot]!, slot, nextId, env, usedNow);
  if ("next" in ids) return once(ids.next, used);
  let n = 0;
  const probe = once(() => `t${n++}`, new Set(used));
  if (probe.ids.length !== ids.current.length) throw new FragmentIdsMismatch(`fragment ${String(slot)} of page ${page.path}`);
  const at = new Map(probe.ids.map((id, k) => [Number(id.slice(1)), k]));
  let i = 0;
  return once(() => {
    const k = at.get(i++);
    return k === undefined ? "s-dropped" : ids.current[k]!;
  }, used);
}

/** The fragments of one page in id order (body, then header and footer, decision 6 of S3a-1). */
export const pageSlots = (spec: SiteSpec, pi: number): FragmentSlot[] => [
  ...spec.pages[pi]!.sections.map((_, si) => si),
  ...(spec.header ? (["header"] as const) : []),
  ...(spec.footer ? (["footer"] as const) : []),
];

export interface RenderedSite {
  docs: { path: string; title: string; file: string; html: string }[];
  fragments: Map<FragmentSlot, RenderedFragment>[];
  /** Each fragment's bytes as they stand on the final page, after the id dedupe (verify N1). */
  finals: Map<FragmentSlot, string>[];
  classes: Set<string>;
  warnings: string[];
  /** W5-E5: popoverProblems of each assembled page, before the id dedupe (empty when env.popover is false). */
  popover: string[];
}

/** W5-E5: the warning of a Build again whose panels do not check (they stay plain, always-open blocks). */
export const POPOVER_OFF = "open and close buttons are off on this build (their panels show as plain blocks) until the panels are fixed";

/** Every page of a spec: fragments, shell, id dedupe, then the site-wide link warnings. */
export function renderSitePages(spec: SiteSpec, env: RenderEnv, idsFor: (pi: number, slot: FragmentSlot) => FragmentIds): RenderedSite {
  const warnings: string[] = [];
  const classes = new Set<string>();
  const docs: RenderedSite["docs"] = [];
  const fragments: RenderedSite["fragments"] = [];
  const finals: RenderedSite["finals"] = [];
  const popover: string[] = [];
  spec.pages.forEach((page, pi) => {
    const used = new Set<string>();
    const frags = new Map<FragmentSlot, RenderedFragment>();
    for (const slot of pageSlots(spec, pi)) {
      const f = renderFragment(spec, pi, slot, idsFor(pi, slot), env, used);
      f.classes.forEach((c) => classes.add(c));
      addWarnings(warnings, f.warnings);
      frags.set(slot, f);
    }
    const body = page.sections.map((_, si) => frags.get(si)!.html);
    const file = pageFile(page.path);
    const raw = pageDocument({ lang: spec.lang, siteTitle: spec.title, pageTitle: page.title, body: body.join("\n"), scroll: env.scroll, header: frags.get("header")?.html, footer: frags.get("footer")?.html });
    if (env.popover !== false && raw.includes("popover")) popover.push(...popoverProblems(raw, page.path));
    const cuts = dedupeCuts(raw, page.path, warnings);
    docs.push({ path: page.path, title: page.title, file, html: applyCuts(raw, cuts, 0) });
    fragments.push(frags);
    // Fragments sit verbatim in the raw page in document order: header, sections, footer.
    const out = new Map<FragmentSlot, string>();
    let at = 0;
    for (const slot of [...(frags.has("header") ? (["header"] as const) : []), ...page.sections.map((_, si) => si), ...(frags.has("footer") ? (["footer"] as const) : [])]) {
      const f = frags.get(slot)!.html;
      const start = raw.indexOf(f, at);
      if (start < 0) throw new Error(`fragment ${String(slot)} is not on page "${page.path}"`);
      out.set(slot, applyCuts(f, cuts.filter((c) => c.start >= start && c.end <= start + f.length), start));
      at = start + f.length;
    }
    finals.push(out);
  });
  addWarnings(warnings, linkTargetWarnings(docs));
  return { docs, fragments, finals, classes, warnings, popover };
}

/**
 * W5-E5: the panels of one assembled page, read before the id dedupe (after it a duplicate is invisible). Each
 * `<button popovertarget>` must name exactly one element on the page, and that element must be a popover panel; each
 * panel needs an id used once and at least one button that opens it. Every problem is named; a caller refuses the write when there is one.
 */
export function popoverProblems(html: string, page: string): string[] {
  const out: string[] = [];
  const add = (w: string) => {
    if (!out.includes(w)) out.push(w);
  };
  const ids = new Map<string, Located[]>();
  const panels: Located[] = [];
  const targets: string[] = [];
  for (const el of elementsInOrder(parse(html) as unknown as ChildNode)) {
    const id = el.attrs.find((a) => a.name === "id")?.value;
    if (id !== undefined) ids.set(id, [...(ids.get(id) ?? []), el]);
    if (el.attrs.some((a) => a.name === "popover")) panels.push(el);
    const t = el.tagName === "button" ? el.attrs.find((a) => a.name === "popovertarget")?.value : undefined;
    if (t !== undefined) targets.push(t);
  }
  for (const el of panels) {
    const id = el.attrs.find((a) => a.name === "id")?.value;
    if (id === undefined) add(`page "${page}": a popover panel has no id; give it its own id="anchor-…"`);
    else if (ids.get(id)!.length > 1) add(`page "${page}": duplicate id "${id}": the panel shares it with ${ids.get(id)!.length - 1} other element(s); give each panel its own id`);
  }
  for (const el of panels) {
    const id = el.attrs.find((a) => a.name === "id")?.value;
    if (id !== undefined && !targets.includes(id)) add(`page "${page}": panel "${id}" has no button that opens it; keep a <button popovertarget="${id}">, or remove the panel too`);
  }
  for (const t of targets) {
    const holders = ids.get(t) ?? [];
    if (!holders.length) add(`page "${page}": a button opens panel "${t}", which is missing from this page; add <div popover="auto" id="${t}"> or fix the button`);
    else if (holders.length > 1) add(`page "${page}": a button opens "${t}", which is ambiguous: ${holders.length} elements on this page have that id`);
    else if (!holders[0]!.attrs.some((a) => a.name === "popover")) add(`page "${page}": a button opens "${t}", which is a <${holders[0]!.tagName}>, not a panel; use <div popover="auto" id="${t}">`);
  }
  return out;
}

/** W5-E5: any case (parse5 lower-cases attribute names, so `POPOVERTARGET` is kept too). */
export const mentionsPopover = (html: string): boolean => /popover/i.test(html);

/** W5-E5: the popover problems of a site's pages, or [] when no fragment mentions a popover (the common case). */
export function popoverProbe(spec: SiteSpec, env: Omit<RenderEnv, "media">): string[] {
  const all = [spec.header?.html, spec.footer?.html, ...spec.pages.flatMap((p) => p.sections.map((s) => s.html))];
  if (!all.some((h) => h !== undefined && mentionsPopover(h))) return [];
  const site = renderSitePages(spec, { ...env, media: () => "media/probe" }, (pi) => ({ next: idAllocator(pi) }));
  return site.popover;
}

export async function buildSite(input: SiteBuildInput): Promise<SiteBuildOutput> {
  // Checked before any media is resolved or encoded (decision 4).
  const paths = input.spec.pages.map((p) => p.path);
  if (new Set(paths).size !== paths.length) throw new SiteBuildError("two pages share one path");
  const spec = canonicalSiteSpec(input.spec);
  const scroll = spec.mode === "scroll";
  const max = input.maxBytes ?? SITE_BUILD_MAX_BYTES;
  const authorized = authorizedResolver(spec, input.resolveMedia);
  // A bound scrub video is never encoded again: its bound files are used (S3b-1 decision 17). One whose bound file is
  // gone and that the caller authorized again goes through the same encode and frame-0 poster as a new one (WARN 6).
  const unbound: SiteBuildInput["resolveMedia"] = (ref, slot) => (boundElsewhere(input, ref, slot ?? "any") ? null : authorized(ref, slot));
  const resolveMedia = scroll ? withScrub(authorized, await scrubFiles({ encodeScrub: input.encodeScrub, resolveMedia: unbound }, spec.pages.flatMap((p) => p.sections.map((s) => s.html)))) : authorized;
  mkdirSync(input.outDir, { recursive: true });
  mkdirSync(input.mediaDir, { recursive: true });
  const sink = siteMediaSink({ resolveMedia, mediaDir: input.mediaDir, maxBytes: max, bindings: input.bindings, newMediaDir: input.newMediaDir, rebind: input.rebind });
  const envBase = { pages: new Set(spec.pages.map((p) => p.path)), scroll, canvas: input.source === "canvas" };
  // W5-E5: panels are checked before any media is copied. Build again of a stored spec draws an unchecked one as before.
  const popover = popoverProbe(spec, envBase);
  if (popover.length && !input.popoverFallback) throw new SiteBuildError(popover.join("; "));
  const env: RenderEnv = { ...envBase, media: sink.media, ...(popover.length ? { popover: false } : {}) };
  const counters = spec.pages.map((_, pi) => ({ next: idAllocator(pi) }));
  const site = renderSitePages(spec, env, (pi) => counters[pi]!);
  // The rule holds on what is stored, whatever the probe saw.
  if (site.popover.length) throw new SiteBuildError(site.popover.join("; "));
  if (popover.length) site.warnings.push(`${POPOVER_OFF}: ${popover.join("; ")}`);
  const sources = sink.sources;
  const done = await finishSite({ ...input, spec }, site.classes, site.docs, sink.bytes(), site.warnings, sources);
  return {
    pages: site.docs.map((d) => ({ path: d.path, title: d.title, file: d.file })),
    bytes: done.bytes,
    warnings: site.warnings,
    sources: [...sources.values()],
    bindings: { media: sink.bound, fonts: done.fonts },
    anchors: site.fragments.map((frags, pi) => spec.pages[pi]!.sections.map((_, si) => frags.get(si)!.anchor)),
  };
}

const addWarnings = (warnings: string[], more: readonly string[]) => {
  for (const w of more) if (!warnings.includes(w)) warnings.push(w);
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

/** Ids unique on a page (decision 5): the first use in document order stays, a later one is cut and named. */
function dedupeCuts(html: string, page: string, warnings: string[]): { start: number; end: number }[] {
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
  return cuts;
}

/** `html` (which starts at `offset` of the page) with the dedupe cuts that fall inside it removed. */
function applyCuts(html: string, cuts: readonly { start: number; end: number }[], offset: number): string {
  let out = html;
  for (const c of [...cuts].sort((a, b) => b.start - a.start)) out = out.slice(0, c.start - offset) + out.slice(c.end - offset);
  return out;
}

/**
 * How often each id occurs across a page's fragments before the page dedupe (fix batch, BLOCK 2): uncapped, so a
 * write can refuse a new collision however many warnings the page already has.
 */
export function fragmentIdCounts(frags: ReadonlyMap<FragmentSlot, { html: string }>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const f of frags.values())
    for (const el of elementsInOrder(parse(f.html) as unknown as ChildNode)) {
      const id = el.attrs.find((a) => a.name === "id")?.value;
      if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  return counts;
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

/** S4a-1 decision 5: a warning only; every write redraws the header, so it never blocks. */
const NAV_HIDDEN_PHONE = "nav_hidden_phone: the header hides every nav link at phone width; use a wrapping or scrolling link row";
const HIDDEN_AT_BASE = new Set(["hidden", "invisible", "sr-only"]);
// Known limits (review N1): exact unprefixed tokens only, so `max-md:hidden`, `hidden max-md:flex`, `invisible visible`
// and `sr-only not-sr-only` are misread. Exact visibility is S4a-3's measure.

/**
 * True when the sanitized header has two or more links inside <nav> elements and none is visible at base width: the
 * link or an ancestor inside the header has an unprefixed hidden, invisible or sr-only. Other header links (the brand,
 * a call to action) do not count; a header with no <nav> is left to the measured check.
 */
function navHiddenAtPhone(html: string): boolean {
  let links = 0;
  let visible = 0;
  const walk = (nodes: readonly DefaultTreeAdapterMap["node"][], inNav: boolean, hidden: boolean) => {
    for (const n of nodes) {
      if (!("tagName" in n)) continue;
      const cls = n.attrs.find((a) => a.name === "class")?.value.split(/\s+/) ?? [];
      const h = hidden || cls.some((c) => HIDDEN_AT_BASE.has(c));
      const nav = inNav || n.tagName === "nav";
      if (nav && n.tagName === "a") {
        links++;
        if (!h) visible++;
      }
      walk(n.childNodes, nav, h);
    }
  };
  walk(parseFragment(html).childNodes, false, false);
  return links >= 2 && visible === 0;
}

/**
 * The shared header or footer for one page (decision 6): sanitized like a section but with no scroll motion, wrapped
 * in a <header>/<footer> unless its single root already is one, with aria-current on the nav link to this page.
 */
function renderShared(kind: "header" | "footer", html: string, page: string, nextId: () => string, env: RenderEnv): RenderedFragment {
  const top = parseFragment(html).childNodes.filter((n) => "tagName" in n || (n.nodeName === "#text" && (n as { value: string }).value.trim() !== ""));
  const wrap = !(top.length === 1 && "tagName" in top[0]! && (top[0] as { tagName: string }).tagName === kind);
  const wrapperId = wrap ? nextId() : null;
  const map = new Map<string, ElementSource | null>();
  const r = sanitizeFragment(html, {
    nextId,
    pages: env.pages,
    media: env.media,
    scroll: false,
    popover: env.popover,
    noScrollReason: "the shared header and footer carry no scroll motion",
    currentPage: page,
    map,
  });
  const warnings = r.warnings.map((w) => `${kind}: ${w}`);
  if (kind === "header" && navHiddenAtPhone(r.html)) warnings.push(NAV_HIDDEN_PHONE);
  const ids = wrapperId ? [wrapperId, ...r.ids] : r.ids;
  return { html: wrap ? `<${kind} data-stash-id="${wrapperId}">\n${r.html}\n</${kind}>` : r.html, ids, wrapper: wrapperId, classes: r.classes, warnings, anchor: null, map };
}

/** Sanitize one section; wrap it unless it is a single section/header/footer/nav; mark a keyed root. */
function renderSection(section: SiteSpec["pages"][number]["sections"][number], si: number, nextId: () => string, env: RenderEnv, used: Set<string>, ids?: { taken: Set<string>; page: string }): RenderedFragment {
  // A section that owns a stored anchor keeps its generated wrapper, so its link target survives new html (WARN 1).
  const anchor = allocateSectionWrapperAnchor(section, si, env.canvas, used);
  const wrapperId = anchor !== null ? nextId() : null;
  const map = new Map<string, ElementSource | null>();
  const r = sanitizeFragment(section.html, { nextId, pages: env.pages, media: env.media, scroll: env.scroll, popover: env.popover, ids, map });
  const warnings = r.warnings.map((w) => `${section.name}: ${w}`);
  const mark = section.key ? ` ${SITE_SECTION_ATTR}="${escAttr(section.key)}"` : "";
  const base = { classes: r.classes, warnings, map };
  if (anchor === null) return { ...base, html: mark ? r.html.replace(/^(\s*)<([a-z]+)/, `$1<$2${mark}`) : r.html, ids: r.ids, wrapper: null, anchor: null };
  return { ...base, html: `<section data-stash-id="${wrapperId}"${mark} id="${escAttr(anchor)}" aria-label="${escAttr(section.name)}">\n${r.html}\n</section>`, ids: [wrapperId!, ...r.ids], wrapper: wrapperId, anchor };
}

/** A face plan holds source paths until the final byte/utility checks pass. */
export interface PreparedFonts {
  fonts: SiteBoundFonts;
  copies: Map<string,string>;
}
type FontInput = Pick<SiteBuildInput,"fonts"|"defaultFont"|"mediaDir"|"bindings">;

/** The existing build font selection, without copying files yet. */
export function planSiteFonts(input: FontInput): PreparedFonts {
  const bound = input.bindings?.fonts;
  if (bound) {
    if (!boundFontsOnDisk(bound,input.mediaDir)) throw new BoundMediaMissing(bound.itemIds.length ? bound.itemIds : ["fonts"]);
    return {fonts:bound,copies:new Map()};
  }
  const faces: SiteFontFace[] = [], itemIds: string[] = [], families: string[] = [], warnings: string[] = [];
  const copies = new Map<string,string>();
  const addFace = (family: string, file: string, format: keyof typeof FORMAT, style: "normal" | "italic", weight: string) => {
    if (faces.length >= SITE_FONT_FILES_MAX) return;
    const name = `f-${hash(file)}.${format}`;
    copies.set(name,file);
    faces.push({family,src:`media/${name}`,format:FORMAT[format],style,weight});
  };
  if (input.defaultFont) addFace(input.defaultFont.family,input.defaultFont.file,"woff2","normal","100 900");
  for (const f of input.fonts.slice(0,3)) {
    if (!f.files.length) {
      warnings.push(`font ${f.family} has no font files; the default font is used`);
      families.push(input.defaultFont?.family ?? "Inter Variable");
      continue;
    }
    families.push(f.family); itemIds.push(f.itemId);
    for (const file of f.files.slice(0,4)) addFace(f.family,file.file,file.format,file.style,file.variable ? "100 900" : String(file.weight ?? 400));
  }
  return {fonts:{families,faces,defaultFamily:input.defaultFont?.family ?? "Inter Variable",itemIds,...(warnings.length ? {warnings} : {})},copies};
}

export function preparedFontBytes(plan: PreparedFonts, mediaDir: string): number {
  return plan.fonts.faces.reduce((n,f) => {
    const name = f.src.slice("media/".length), pinned = join(mediaDir,name);
    return n + statSync(existsSync(pinned) ? pinned : plan.copies.get(name) ?? pinned).size;
  },0);
}

/**
 * W5-E5: where an open panel sits. The browser's default centres it in the viewport, where on a narrow screen it can
 * cover the button that opens it, and a second press then lands on the panel. Anchored to its button (the implicit
 * anchor of popovertarget), it opens below the button, flipped to the other side or above when it does not fit. In
 * the base layer, so a panel's own utilities still win; a browser without anchor positioning keeps its default.
 */
export const POPOVER_PLACEMENT_CSS = `
/* stash panels: open beside the button that opens them */
@layer base {
  @supports (position-area: block-end) {
    [popover] { inset: auto; margin: 0; position-area: block-end span-inline-end; position-try-fallbacks: flip-inline, flip-block, flip-block flip-inline; }
  }
}
`;

/** W5-E5: what follows the compiled Tailwind CSS. A site with no kept panel gets exactly the stylesheet it had before. */
export const siteCssTail = (scroll: boolean, docs: readonly { html: string }[]): string =>
  (docs.some((d) => d.html.includes(' popover="auto"')) ? POPOVER_PLACEMENT_CSS : "") + (scroll ? SCROLL_FALLBACK_CSS : "");

/** Fonts (copied into media, or the bound faces), the compiled CSS and every page file. Returns the new byte total. */
export async function finishSite(
  input: Pick<SiteBuildInput, "spec" | "outDir" | "mediaDir" | "fonts" | "defaultFont" | "tailwindDir" | "maxBytes" | "bindings" | "newMediaDir"> & {preparedFonts?: PreparedFonts; previous?: readonly {html:string}[]; storedBuild?: boolean},
  classes: ReadonlySet<string>,
  docs: readonly { file: string; html: string }[],
  bytesSoFar: number,
  warnings: string[],
  sources: Map<string, MadeFrom>,
): Promise<{ bytes: number; fonts: SiteBoundFonts }> {
  const max = input.maxBytes ?? SITE_BUILD_MAX_BYTES;
  for (const [i, doc] of docs.entries()) {
    if (!doc.html.includes("<video") && !doc.html.includes("data-sc-")) continue;
    let previousVideos: Set<string> | undefined;
    const stack: ChildNode[] = [parse(doc.html)];
    while (stack.length) {
      const n = stack.pop()!;
      if ("childNodes" in n) stack.push(...n.childNodes);
      if (!("tagName" in n)) continue;
      const get = (name: string) => n.attrs.find(a => a.name === name)?.value;
      const act = get("data-sc-act");
      if (act === undefined) {
        for (const name of ["data-sc-dwell", "data-sc-drift"]) if (get(name) !== undefined)
          addWarnings(warnings, [name + " only works on the act. Move it to data-sc-act."]);
      } else if (act === "flow" && get("data-sc-span") !== undefined)
        addWarnings(warnings, ["data-sc-span has no effect on a flow act. Use pin, pan or scrub for a fixed span."]);
      else if (act !== "flow" && Number(get("data-sc-span") ?? 1.5) <= 1)
        addWarnings(warnings, [`${act} act ${get("data-stash-id")} has a span of 1 or less, which gives no scroll travel. Progress will jump from 0 to 1 unless its own height is taller than the screen. Use data-sc-span="1.5" or more, or a flow act.`]);
      const extra = Number(get("data-sc-pan"));
      if (extra > 0) addWarnings(warnings, [`data-sc-pan="${extra}" ends at -${1 + extra} × horizontal overflow. The row can leave the stage. Use 0 to stop at the edge.`]);
      if (n.tagName !== "video") continue;
      const bad = [n, ...n.childNodes].some(el => "tagName" in el && (el === n || el.tagName === "source") &&
        /\.(png|jpe?g|gif|webp|avif)$/i.test(el.attrs.find(a => a.name === "src")?.value ?? ""));
      if (!bad) continue;
      const message = "A video source resolved to an image. Use stash:<itemId> for the video file without #cover. Use the poster in an image slot.";
      // Compare parsed videos including page-local stash ids, boolean attributes and nested sources.
      if (!previousVideos && input.previous?.[i]) {
        previousVideos = new Set();
        const old: ChildNode[] = [parse(input.previous[i].html)];
        while (old.length) {
          const node = old.pop()!;
          if ("childNodes" in node) old.push(...node.childNodes);
          if ("tagName" in node && node.tagName === "video") previousVideos.add(serializeOuter(node));
        }
      }
      if (!input.storedBuild && !previousVideos?.has(serializeOuter(n))) throw new SiteBuildError(message);
      addWarnings(warnings, [message]);
    }
  }
  let bytes = bytesSoFar;
  const plan = input.preparedFonts ?? planSiteFonts(input);
  const fonts = plan.fonts;
  if (bytes + preparedFontBytes(plan,input.mediaDir) > max) throw new SiteBuildError(`the site is larger than ${Math.round(max / 1048576)} MB`);
  for (const face of fonts.faces) {
    const name = face.src.slice("media/".length), file = plan.copies.get(name);
    bytes += file ? copyOnce(file,input.mediaDir,name,input.newMediaDir) : statSync(join(input.mediaDir,name)).size;
  }
  for (const id of fonts.itemIds) sources.set(`${id}#font`,{itemId:id,part:null,role:"font"});
  warnings.push(...(fonts.warnings ?? []));

  const scroll = input.spec.mode === "scroll";
  const compiled = await compileSiteCss(classes, { palette: input.spec.palette, families: fonts.families, faces: fonts.faces, defaultFamily: fonts.defaultFamily }, input.tailwindDir);
  const css = compiled + siteCssTail(scroll, docs);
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
  return { bytes, fonts };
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
  const env: RenderEnv = { pages: new Set(input.current.map((p) => p.path)), media, scroll, canvas: false };
  const rendered = renderSection(section, si, idAllocator(pi, maxStashCounter(page.html, pi) + 1), env, used, {
    taken: new Set([...used].filter((id) => id.startsWith("anchor-"))),
    page: page.path,
  });
  addWarnings(warnings, rendered.warnings);
  const html = rendered.html;
  const docs = input.current.map((p, i) => ({ file: p.file, html: i === pi ? page.html.slice(0, range.start) + html + page.html.slice(range.end) : p.html }));
  // W5-E5: the sanitizer keeps panels by default, so the rebuilt page is held to the panel rule like a full build.
  if (mentionsPopover(html)) {
    const problems = popoverProblems(docs[pi]!.html, page.path);
    if (problems.length) throw new SiteBuildError(problems.join("; "));
  }
  // Every class of the final pages (escaped attribute values, so a quote never appears inside one).
  for (const d of docs) for (const m of d.html.matchAll(/\sclass="([^"]*)"/g)) safeClassTokens(m[1]!, 400).kept.forEach((c) => classes.add(c));
  addWarnings(warnings, linkTargetWarnings(docs.map((d, i) => ({ path: input.current[i]!.path, html: d.html }))));
  const total = (await finishSite({ ...input, previous: input.current }, classes, docs, bytes, warnings, sources)).bytes;
  return { pages: input.current.map((p) => ({ path: p.path, title: p.title, file: p.file })), bytes: total, warnings, sources: [...sources.values()], bindings: { media: {} }, anchors: [] };
}
