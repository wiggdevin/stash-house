/**
 * Spec-first site writes (S3b-1). A text, link, alt or section change is made to the stored spec first; the touched
 * fragments are then drawn again from the new spec with the ids the page already has, and every page is checked
 * against the base before anything is written. So a rev's spec always describes its pages, and "Build again" keeps
 * every change.
 *
 * Steps (brief decisions 2, 4, 6, 7, 11): verify the base (draw the stored spec with the current ids and the bound
 * media; it must equal the stored pages byte for byte), or lift older hand edits (text, href, alt) into the spec and
 * verify again; resolve every op to a source range through the element map; apply; redraw; check; write.
 */
import { parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { scrollAttrOk, allocateSiteKey, SITE_BUILD_MAX_BYTES, SITE_MEDIA_MAX, SITE_SECTIONS_MAX, SITE_NEEDS_REBUILD, SiteStoredSpecSchema, SiteWriteOpSchema, type MadeFrom, type SiteEdit, type SiteSpec, type SitePosition, type SiteWriteOp } from "@stash/schema";
import {
  FragmentIdsMismatch,
  allocateSectionWrapperAnchor,
  BoundMediaMissing,
  SiteBuildError,
  linkTargetWarnings,
  mentionsPopover,
  POPOVER_OFF,
  popoverProbe,
  siteCssTail,
  specMediaUses,
  type SiteMediaUse,
  type ResolvedMedia,
  type RenderedFragment,
  boundElsewhere,
  finishSite,
  planSiteFonts,
  preparedFontBytes,
  fragmentIdCounts,
  maxStashCounter,
  mediaBindingKey,
  mediaFileName,
  renderSitePages,
  scrubVideoRefs,
  siteMediaSink,
  type FragmentSlot,
  type RenderedSite,
  type RenderEnv,
  type SiteBindings,
  type SiteBuildInput,
} from "./build";
import { ownRuns, elementText, findByStashId } from "./edit";
import { escAttr, escText, safeHref, safeClassToken, safeClassTokens } from "./html";
import { idAllocator } from "./ids";
import { utilityProbes, competing, ruleIdentity, isClassMarker, TooManyProbes } from "./style-effects";
import { compileSiteCss, type SiteTheme } from "./tailwind";
import { targetFontPlan, prepareTargetFonts, FontBundleError } from "./target-fonts";
import { normalizedRgb, rewriteColourToken, colourBearingRules, colourToken, hexLiterals } from "./colors";
import { parseStashRef, type ElementSource, type MediaRef } from "./sanitize";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

export type SiteWriteErrorCode = "not_found" | "not_text" | "bad_value" | "bad_page" | "ambiguous" | "wrapper" | "collision" | "structure" | "no_section" | "duplicate_key" | "needs_rebuild" | "invalid_spec" | "no_effect" | "class_conflict";

export class SiteWriteError extends Error {
  constructor(
    message: string,
    readonly code: SiteWriteErrorCode,
    readonly opIndex: number | null = null,
  ) {
    super(message);
  }
}

/** The named state of decision 11 and its one action (in @stash/schema so the site UI shows the same words). */
export { SITE_NEEDS_REBUILD };

/** One change: an element's text, an href or alt, or one keyed section's html (and name). */
export type { SiteWriteOp } from "@stash/schema";

export interface SiteRevPage {
  path: string;
  title: string;
  file: string;
  html: string;
}

export type SiteBaseInput = Pick<SiteWriteInput, "spec" | "bindings" | "current">;

export interface SiteWriteInput extends Pick<SiteBuildInput, "outDir" | "mediaDir" | "resolveMedia" | "fonts" | "defaultFont" | "tailwindDir" | "encodeScrub" | "maxBytes" | "newMediaDir" | "rebind"> {
  /** The base rev's spec, or null when it has none that describes its pages (then: the named state). */
  spec: SiteSpec | null;
  /** The base rev's bindings (null: an older rev; they are read from its pages). */
  bindings: SiteBindings | null;
  current: readonly SiteRevPage[];
  ops: readonly SiteWriteOp[];
  /** The current rev stylesheet when the caller loads it; null means it is missing. */
  currentCss?: string | null;
  /** Runs only against the verified, final candidate, before resolving media or fonts. */
  prepareResources?: (spec: SiteSpec, bindings: SiteBindings, uses: readonly SiteMediaUse[], requirements: { strictImages: ReadonlySet<string>; freshFontIds: readonly string[] | null }) => Promise<Pick<SiteBuildInput, "resolveMedia" | "fonts" | "rebind"> & { bindings: SiteBindings }>;
}

export type SiteWriteResult =
  | { unchanged: true }
  | {
      unchanged: false;
      spec: SiteSpec;
      bindings: SiteBindings;
      pages: { path: string; title: string; file: string }[];
      bytes: number;
      warnings: string[];
      newLinkWarnings: string[];
      sources: MadeFrom[];
      /** Older hand edits lifted into the spec (decision 11). */
      lifted: number;
    };

/** Bound media only, never resolved and never read from disk: the base check draws what the rev was drawn with. */
const boundOnly =
  (bindings: SiteBindings): RenderEnv["media"] =>
  (ref, slot) => {
    const name = bindings.media[mediaBindingKey(ref, slot)];
    return name ? `media/${name}` : null;
  };

const needsRebuild = (why: string) => new SiteWriteError(`${SITE_NEEDS_REBUILD.message}: ${why}. ${SITE_NEEDS_REBUILD.detail}`, "needs_rebuild");
const isEl = (n: Node): n is Element => "tagName" in n;
const stashIdOf = (el: Element) => el.attrs.find((a) => a.name === "data-stash-id")?.value;
const kids = (n: Node): Node[] => ("childNodes" in n ? (n.childNodes as Node[]) : []);

/** All data-stash-ids under (and on) an element, in document order. */
function idsUnder(el: Element): string[] {
  const out: string[] = [];
  const walk = (n: Node) => {
    if (isEl(n)) {
      const id = stashIdOf(n);
      if (id) out.push(id);
    }
    kids(n).forEach(walk);
  };
  walk(el);
  return out;
}

/** The ids each fragment holds on a stored page (header, main's sections, footer), or null when the shell differs. */
export function fragmentIdsOnPage(spec: SiteSpec, pi: number, html: string): Map<FragmentSlot, string[]> | null {
  const doc = parse(html) as unknown as Node;
  const root = kids(doc).find((n) => isEl(n) && n.tagName === "html");
  const body = root && kids(root).find((n) => isEl(n) && n.tagName === "body");
  if (!body) return null;
  const els = kids(body).filter(isEl);
  const out = new Map<FragmentSlot, string[]>();
  let i = 0;
  if (spec.header) {
    if (els[i]?.tagName !== "header") return null;
    out.set("header", idsUnder(els[i++]!));
  }
  const main = els[i++];
  if (main?.tagName !== "main") return null;
  const sections = kids(main).filter(isEl);
  if (sections.length !== spec.pages[pi]!.sections.length) return null;
  sections.forEach((el, si) => out.set(si, idsUnder(el)));
  if (spec.footer) {
    if (els[i]?.tagName !== "footer") return null;
    out.set("footer", idsUnder(els[i]!));
  }
  return out;
}

/** Draw a spec with the ids of the stored pages (null when a fragment's ids cannot line up). */
function drawWithCurrentIds(spec: SiteSpec, current: readonly SiteRevPage[], env: RenderEnv): RenderedSite | null {
  if (spec.pages.length !== current.length) return null;
  const ids: Map<FragmentSlot, string[]>[] = [];
  for (let pi = 0; pi < current.length; pi++) {
    const got = fragmentIdsOnPage(spec, pi, current[pi]!.html);
    if (!got) return null;
    ids.push(got);
  }
  try {
    return renderSitePages(spec, env, (pi, slot) => ({ current: ids[pi]!.get(slot)! }));
  } catch (e) {
    if (e instanceof FragmentIdsMismatch) return null;
    throw e;
  }
}

const samePages = (site: RenderedSite | null, current: readonly SiteRevPage[]) =>
  !!site && site.docs.length === current.length && site.docs.every((d, i) => d.file === current[i]!.file && d.path === current[i]!.path && d.title === current[i]!.title && d.html === current[i]!.html);

/** Where an element's source sits: a fragment of the spec and its offsets. */
export interface Located {
  frag: FragmentSlot;
  pi: number;
  src: ElementSource;
}

/** Find a stash id on page `pi` of a drawn site: its fragment and source, refusing wrappers and repaired parses. */
export function locate(site: RenderedSite, pi: number, stashId: string): Located {
  const holders = [...site.fragments[pi]!].filter(([,f]) => f.ids.includes(stashId));
  if (holders.reduce((n,[,f]) => n + f.ids.filter(id => id === stashId).length, 0) > 1) throw new SiteWriteError("this element id is ambiguous", "ambiguous");
  for (const [frag, f] of holders) {
    if (f.wrapper === stashId) throw new SiteWriteError(`${stashId} is the generated wrapper of a section; select something inside it`, "wrapper");
    const src = f.map.get(stashId);
    if (!src) throw new SiteWriteError(`the source around ${stashId} was repaired when it was read, so the edit is ambiguous; rebuild that section instead`, "ambiguous");
    return { frag, pi, src };
  }
  throw new SiteWriteError(`no element ${stashId} on page ${site.docs[pi]?.path ?? pi}`, "not_found");
}

/** A change to one fragment's source: replace [start, end) with text. Keyed so the last op on an element wins. */
interface SourceEdit {
  key: string;
  frag: string;
  start: number;
  end: number;
  text: string;
  runEdit?: { index: number; value: string };
  scrollEdit?: { name: string; value: string | null; index: number };
  classEdit?: { value: string; before: string[]; add: string[]; remove: string[]; index: number; start: number };
  mediaEdit?: {ref: MediaRef; index: number};

}

const fragKey = (pi: number, frag: FragmentSlot) => (frag === "header" || frag === "footer" ? frag : `${pi}:${frag}`);

function textEdit(at: Located, text: string): SourceEdit {
  if (at.src.endTagStart === null) throw new SiteWriteError("this element holds no text", "not_text");
  const frag = fragKey(at.pi, at.frag);
  return { key: `${frag}@${at.src.start}#text`, frag, start: at.src.startTagEnd, end: at.src.endTagStart, text: escText(text) };
}

function attrEdit(at: Located, name: string, value: string, source: string): SourceEdit {
  const frag = fragKey(at.pi, at.frag);
  const attr = `${name}="${escAttr(value)}"`;
  const loc = at.src.attrs[name];
  if (loc) return { key: `${frag}@${at.src.start}#${name}`, frag, start: loc.start, end: loc.end, text: attr };
  // Insert before a real self-close slash, but after a slash belonging to an unquoted attribute value.
  const close = at.src.startTagEnd - 1;
  const selfClose = source[close - 1] === "/" && !Object.values(at.src.attrs).some(a => a.end > close - 1);
  const end = selfClose ? close - 1 : close;
  return { key: `${frag}@${at.src.start}#${name}`, frag, start: end, end, text: ` ${attr}` };
}

/** Reject duplicate attributes instead of trusting parse5's location for the discarded copy. */
function assertEditableTag(at: Located, source: string): void {
  let duplicate = false;
  parseFragment(source.slice(at.src.start, at.src.startTagEnd), {
    onParseError: e => { if (e.code === "duplicate-attribute") duplicate = true; },
  });
  if (duplicate) throw new SiteWriteError("the element has duplicate source attributes; rewrite the section instead", "ambiguous");
}

const attrValue = (el: Element, name: string) => el.attrs.find(a => a.name === name)?.value;
const classList = (el: Element) => safeClassTokens(attrValue(el, "class") ?? "").kept;

function classToSource(at: Located, el: Element, source: string, op: Extract<SiteWriteOp, { op: "class" }>, index: number): SourceEdit {
  const add = op.add ?? [], remove = op.remove ?? [];
  const requested = [...add, ...remove];
  for (const token of requested) {
    if (!safeClassToken(token) || requested.filter(t => t === token).length > 1)
      throw new SiteWriteError(`invalid or duplicate class token "${token}"`, "bad_value");
  }
  for (const token of requested) if (token.startsWith("sc-"))
    throw new SiteWriteError("change a scroll stage with a section op", "bad_value");
  const before = classList(el);
  const after = [...before.filter(t => !remove.includes(t)), ...add];
  if (after.length > 120) throw new SiteWriteError("an element may hold at most 120 classes", "bad_value");
  for (const token of add) if (before.includes(token)) throw new SiteWriteError(`"${token}" is already present`, "no_effect");
  for (const token of remove) if (!before.includes(token)) throw new SiteWriteError(`"${token}" is already absent`, "no_effect");
  assertEditableTag(at, source);
  const value = after.join(" ");
  return { ...attrEdit(at, "class", value, source), classEdit: {value, before, add, remove, index, start:at.src.start} };
}

function mediaToSource(at: Located, el: Element, source: string, op: Extract<SiteWriteOp, {op:"media"}>, index: number): SourceEdit {
  if (el.tagName !== "img") throw new SiteWriteError("only images can be swapped with a media op", "bad_value");
  if (classList(el).includes("sc-stage__poster")) throw new SiteWriteError("change a scroll stage with a section op", "bad_value");
  const ref = parseStashRef(op.src);
  if (!ref) throw new SiteWriteError("media must be a stash:<itemId> or stash:<itemId>#<part> reference", "bad_value");
  assertEditableTag(at,source);
  const tag = parseFragment(source.slice(at.src.start,at.src.startTagEnd)).childNodes.find(isEl);
  const prior = tag && parseStashRef(attrValue(tag,"src") ?? "");
  if (prior && mediaBindingKey(prior,"image") === mediaBindingKey(ref,"image"))
    throw new SiteWriteError("this image already uses that reference", "no_effect");
  return {...attrEdit(at,"src",`stash:${ref.itemId}${ref.part ? "#"+ref.part : ""}`,source), mediaEdit:{ref,index}};
}

const fragSource = (spec: SiteSpec, frag: string): string => {
  if (frag === "header" || frag === "footer") return spec[frag]!.html;
  const [pi, si] = frag.split(":").map(Number);
  return spec.pages[pi!]!.sections[si!]!.html;
};

/** Apply source edits to a copy of the spec (descending offsets per fragment; overlaps are refused). */
function applySourceEdits(spec: SiteSpec, edits: readonly SourceEdit[]): SiteSpec {
  const last = new Map<string, SourceEdit>();
  for (const e of edits) last.set(e.key, e);
  const byFrag = new Map<string, SourceEdit[]>();
  for (const e of last.values()) byFrag.set(e.frag, [...(byFrag.get(e.frag) ?? []), e]);
  const out: SiteSpec = structuredClone(spec);
  for (const [frag, list] of byFrag) {
    const html = applyFragmentEdits(fragSource(out, frag), list);
    if (frag === "header" || frag === "footer") out[frag] = { html };
    else {
      const [pi, si] = frag.split(":").map(Number);
      out.pages[pi!]!.sections[si!]!.html = html;
    }
  }
  return out;
}

export const NEVER_TEXT: ReadonlySet<string> = new Set(["html", "head", "body", "main", "img", "video", "source", "br", "hr", "picture"]);

/** One edit_site op as a source edit, with the checks the old in-page path made. */
function editToSource(at: Located, current: readonly SiteRevPage[], spec: SiteSpec, edit: SiteEdit, pages: ReadonlySet<string>): SourceEdit {
  const pi = at.pi;
  const el = findByStashId(current[pi]!.html, edit.stashId);
  if (!el) throw new SiteWriteError(`no element ${edit.stashId} on page ${edit.page}`, "not_found");
  if (edit.op === "text") {
    if (NEVER_TEXT.has(el.tagName)) throw new SiteWriteError(`<${el.tagName}> holds no text`, "not_text");
    if (/[\u0000\r]/.test(edit.text)) throw new SiteWriteError("text has control characters", "bad_value");
    if (edit.run !== undefined) {
      const change = textEdit(at, edit.text);
      const source = fragSource(spec, change.frag);
      const raw = parseFragment(source.slice(at.src.start, at.src.end), { sourceCodeLocationInfo: true }).childNodes.find(isEl);
      const node = raw && ownRuns(raw)[edit.run];
      const loc = node?.sourceCodeLocation;
      if (!loc || raw?.tagName !== el.tagName || elementText(el) !== null || node.value !== ownRuns(el)[edit.run]?.value)
        throw new SiteWriteError("read textRuns again and choose a listed run", "not_text");
      return { ...change, key: change.key + ":" + edit.run, start: at.src.start + loc.startOffset,
        end: at.src.start + loc.endOffset, runEdit: { index: edit.run, value: edit.text } };
    }
    if (elementText(el) === null) throw new SiteWriteError(`${edit.stashId} has nested elements; choose a textRuns index or select a child`, "not_text");
    return textEdit(at, edit.text);
  }
  if (edit.name === "href") {
    if (el.tagName !== "a") throw new SiteWriteError("only links have an href", "bad_value");
    const href = safeHref(edit.value, pages);
    if (!href) throw new SiteWriteError("links may go to a page of this site, an #anchor, mailto:, tel: or http(s)", "bad_value");
    return attrEdit(at, "href", href, fragSource(spec, fragKey(at.pi, at.frag)));
  }
  if (el.tagName !== "img") throw new SiteWriteError("only images have alt text", "bad_value");
  if (/[\u0000\r]/.test(edit.value)) throw new SiteWriteError("alt text has control characters", "bad_value");
  return attrEdit(at, "alt", edit.value.slice(0, 500), fragSource(spec, fragKey(at.pi, at.frag)));
}

const PLACEHOLDER = /^media\/ref-(\d+)$/;

/**
 * Decision 11: an older rev whose pages differ from its spec. Draw the spec with placeholder media and the current
 * ids, then walk both trees: a media placeholder gives a binding, a differing text, href or alt gives a lift, anything
 * else refuses. The lifted spec must then draw every page byte for byte.
 */
function liftLegacy(spec: SiteSpec, current: readonly SiteRevPage[], base: Pick<RenderEnv, "pages" | "scroll" | "canvas" | "popover">, stored: SiteBindings | null): { spec: SiteSpec; bindings: SiteBindings; lifted: number } {
  const keys: string[] = [];
  const placeholder: RenderEnv["media"] = (ref, slot) => {
    const k = mediaBindingKey(ref, slot);
    if (!keys.includes(k)) keys.push(k);
    return `media/ref-${keys.indexOf(k)}`;
  };
  const drawn = drawWithCurrentIds(spec, current, { ...base, media: placeholder });
  if (!drawn) throw needsRebuild("its pages do not have the structure of its stored description");
  const derived = new Map<string, string>();
  const edits: SourceEdit[] = [];
  const values = new Map<string, string>();
  const fail = (why: string) => needsRebuild(why);
  for (let pi = 0; pi < current.length; pi++) {
    const walk = (r: Node, s: Node): void => {
      if (r.nodeName !== s.nodeName) throw fail("its pages differ from its stored description beyond text, links and alt text");
      if (!isEl(r) || !isEl(s)) {
        if ("value" in r && "value" in s && r.value !== s.value) throw fail("its pages differ from its stored description beyond text, links and alt text");
        const rk = kids(r);
        const sk = kids(s);
        if (rk.length !== sk.length) throw fail("its pages differ from its stored description beyond text, links and alt text");
        rk.forEach((c, i) => walk(c, sk[i]!));
        return;
      }
      if (r.tagName !== s.tagName || r.attrs.length !== s.attrs.length) throw fail("its pages differ from its stored description beyond text, links and alt text");
      const id = stashIdOf(r);
      r.attrs.forEach((a, i) => {
        const b = s.attrs[i]!;
        if (a.name !== b.name) throw fail("its pages differ from its stored description beyond text, links and alt text");
        if (a.value === b.value) return;
        const ph = PLACEHOLDER.exec(a.value);
        if (ph && (a.name === "src" || a.name === "poster") && b.value.startsWith("media/")) {
          const key = keys[Number(ph[1])]!;
          const name = b.value.slice("media/".length);
          if (derived.has(key) && derived.get(key) !== name) throw fail("one media item shows two different files");
          derived.set(key, name);
          return;
        }
        if ((a.name === "href" || a.name === "alt") && id) {
          const at = locate(drawn, pi, id);
          const e = attrEdit(at, a.name, b.value, fragSource(spec, fragKey(pi, at.frag)));
          if (values.has(e.key) && values.get(e.key) !== e.text) throw fail("the shared header or footer differs between pages");
          values.set(e.key, e.text);
          edits.push(e);
          return;
        }
        throw fail("its pages differ from its stored description beyond text, links and alt text");
      });
      const rk = kids(r);
      const sk = kids(s);
      const rText = rk.some(isEl) ? null : rk.map((c) => ("value" in c ? String(c.value) : "")).join("");
      const sText = sk.some(isEl) ? null : sk.map((c) => ("value" in c ? String(c.value) : "")).join("");
      if (rText !== null && sText !== null && id) {
        if (rText === sText) return;
        let at: Located;
        try {
          at = locate(drawn, pi, id);
        } catch (e) {
          if (e instanceof SiteWriteError) throw fail(e.message);
          throw e;
        }
        const ed = textEdit(at, sText);
        if (values.has(ed.key) && values.get(ed.key) !== ed.text) throw fail("the shared header or footer differs between pages");
        values.set(ed.key, ed.text);
        edits.push(ed);
        return;
      }
      if (rk.length !== sk.length) throw fail("its pages differ from its stored description beyond text, links and alt text");
      rk.forEach((c, i) => walk(c, sk[i]!));
    };
    // Any mapping or apply ambiguity while lifting (an unmapped link or image, a moved element) is the named state
    // of decision 11, never a plain 400 (fix batch, WARN 4).
    try {
      walk(parse(drawn.docs[pi]!.html) as unknown as Node, parse(current[pi]!.html) as unknown as Node);
    } catch (e) {
      if (e instanceof SiteWriteError && e.code !== "needs_rebuild") throw fail(e.message);
      throw e;
    }
  }
  let lifted: SiteSpec;
  try {
    lifted = applySourceEdits(spec, edits);
  } catch (e) {
    if (e instanceof SiteWriteError) throw fail(e.message);
    throw e;
  }
  const bindings: SiteBindings = { media: { ...(stored?.media ?? {}), ...Object.fromEntries(derived) }, ...(stored?.fonts ? { fonts: stored.fonts } : {}) };
  const check = drawWithCurrentIds(lifted, current, { ...base, media: boundOnly(bindings) });
  // Every page is checked, not only the touched one (stricter than the brief; see the S3b-1 report).
  if (!samePages(check, current)) throw fail("its pages still differ from its stored description once text, links and alt text are read back");
  return { spec: lifted, bindings, lifted: new Set(edits.map((e) => e.key)).size };
}

/**
 * The base rev, verified (or lifted, then verified), drawn with its current ids. An older canvas-source rev named its
 * wrappers the canvas way and stored no anchors, so when the plain naming does not draw its pages, the canvas naming
 * is tried; the write then stores every anchor, so later writes need neither.
 */
function prepareBase(input: SiteBaseInput, envBase: Pick<RenderEnv, "pages" | "scroll">): ReturnType<typeof prepareBaseNamed> & { popover?: false } {
  try {
    return prepareBaseNamed(input, envBase);
  } catch (e) {
    // W5-E5: a spec stored before panels may hold popover attributes its pages were drawn without. Such a base is
    // verified, and changed, the way it was drawn: popovers off (until a Build again turns them on).
    if (!(e instanceof SiteWriteError && e.code === "needs_rebuild") || !specMentionsPopover(input.spec)) throw e;
    try {
      return { ...prepareBaseNamed(input, { ...envBase, popover: false }), popover: false };
    } catch {
      throw e;
    }
  }
}

const specMentionsPopover = (spec: SiteSpec | null) =>
  !!spec && [spec.header?.html, spec.footer?.html, ...spec.pages.flatMap((p) => p.sections.map((s) => s.html))].some((h) => h !== undefined && mentionsPopover(h));

function prepareBaseNamed(input: SiteBaseInput, envBase: Pick<RenderEnv, "pages" | "scroll" | "popover">) {
  try {
    return { ...prepareBaseAs(input, { ...envBase, canvas: false }), canvas: false };
  } catch (e) {
    if (!(e instanceof SiteWriteError && e.code === "needs_rebuild") || !input.spec) throw e;
    try {
      return { ...prepareBaseAs(input, { ...envBase, canvas: true }), canvas: true };
    } catch {
      throw e;
    }
  }
}

function prepareBaseAs(input: SiteBaseInput, envBase: Pick<RenderEnv, "pages" | "scroll" | "canvas" | "popover">) {
  if (!input.spec) throw needsRebuild("it has no stored description of its pages");
  let spec = input.spec;
  let bindings: SiteBindings = input.bindings ?? { media: {} };
  let lifted = 0;
  let site = input.bindings ? drawWithCurrentIds(spec, input.current, { ...envBase, media: boundOnly(bindings) }) : null;
  if (!samePages(site, input.current)) {
    const lift = liftLegacy(spec, input.current, envBase, input.bindings);
    spec = lift.spec;
    bindings = lift.bindings;
    lifted = lift.lifted;
    site = drawWithCurrentIds(spec, input.current, { ...envBase, media: boundOnly(bindings) });
    if (!samePages(site, input.current)) throw needsRebuild("its pages differ from its stored description");
  }
  return { spec, bindings, lifted, site: site! };
}

/** Whole-base verification/lift, reusable by a pinned read. No resolver, filesystem writes or encodes. */
export function verifySiteBase(input: SiteBaseInput) {
  if (new Set(input.current.map(p => p.path)).size !== input.current.length) throw needsRebuild("its page paths are ambiguous");
  return prepareBase(input, { pages: new Set(input.current.map(p => p.path)), scroll: input.spec?.mode === "scroll" });
}

const stableJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : x));

/** The whole spec must parse as a stored spec (fix batch, BLOCK 1), or the write is refused as invalid_spec. */
function checkStoredSpec(spec: SiteSpec): void {
  const parsed = SiteStoredSpecSchema.safeParse(spec);
  if (parsed.success) return;
  const issue = parsed.error.issues[0]!;
  throw new SiteWriteError(`the change would make the stored description invalid (${issue.path.join(".")}: ${issue.message}); make it shorter`, "invalid_spec");
}

/** Section identity is its verified base slot (not its candidate ordinal); insertions get their own identity. */
type Section = SiteSpec["pages"][number]["sections"][number];
type CandidatePosition = { at: "start" | "end" } | { target: FragmentChange; after: boolean };
interface FragmentChange {
  id: string;
  pi: number;
  slot: FragmentSlot;
  section?: Section;
  edits: Map<string, SourceEdit>;
  removed: boolean;
  replaced: boolean;
  fresh: boolean;
  /** The insertion or last replacement operation, for anchor allocation/refusal attribution. */
  opIndex?: number;
  /** Recolor edits are based on the intermediate candidate, not the base source offsets. */
  recolors?: Map<number, { edit: SourceEdit; before: string[]; after: string[]; pairs: { before: string; after: string; supported: boolean }[] }>;
}

function indexed<T>(i: number, fn: () => T): T {
  try { return fn(); }
  catch (e) {
    if (e instanceof SiteWriteError) throw new SiteWriteError(e.message, e.code, i);
    throw e;
  }
}
const invalidated = () => new SiteWriteError("the target was removed or replaced earlier in this batch", "not_found");
const structural = (message = "the change would add, remove or reparent unrequested elements; replace the section instead") => new SiteWriteError(message, "structure");

/**
 * Where an element remove_element may delete sits, or the refusal it gets before anything is drawn: a generated section
 * wrapper, an ambiguous or repaired source (locate), or an authored fragment root, which must stay. The read projection
 * (read.ts) uses the same rule; `records` lets it parse each fragment once.
 */
export function locateRemovable(site: RenderedSite, pi: number, stashId: string, records: (frag: FragmentSlot) => ReturnType<typeof elementRecords> = (frag) => elementRecords(site.fragments[pi]!.get(frag)!.html)): Located {
  const wrapper = [...site.fragments[pi]!].find(([, r]) => r.wrapper === stashId);
  if (wrapper) throw new SiteWriteError(typeof wrapper[0] === "number" ? "remove the section instead" : "select an element inside it", "wrapper");
  const at = locate(site, pi, stashId);
  const rec = records(at.frag).get(stashId);
  if (!rec || !rec.parent) throw structural(typeof at.frag === "number" ? "remove the section instead of its authored root" : "select an element inside the shared fragment; its authored root must stay");
  return at;
}

export function elementRecords(html: string): Map<string, { el: Element; parent: string | null }> {
  const out = new Map<string, { el: Element; parent: string | null }>();
  const walk = (n: Node, parent: string | null) => {
    const id = isEl(n) ? stashIdOf(n) : undefined;
    if (id && isEl(n)) out.set(id, { el: n, parent });
    kids(n).forEach(c => walk(c, id ?? parent));
  };
  walk(parse(html) as unknown as Node, null);
  return out;
}

function applyFragmentEdits(html: string, edits: readonly SourceEdit[]): string {
  let floor = Infinity;
  for (const e of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
    if (e.end > floor) throw new SiteWriteError("two changes overlap in one element; send them separately", "bad_value");
    html = html.slice(0, e.start) + e.text + html.slice(e.end);
    floor = e.start;
  }
  return html;
}
const deletions = (f: FragmentChange) => [...f.edits.values()].filter(e => e.key.endsWith("#remove"));
const within = (r: { start: number; end: number }, outer: { start: number; end: number }) => r.start >= outer.start && r.end <= outer.end;

/** Collect the source ranges and rendered subtree ids deleted by this fragment's operations. */
function keptIds(f: FragmentChange, b: RenderedFragment): string[] {
  const removed = deletions(f);
  if (!removed.length) return b.ids;
  const gone = new Set<string>();
  const records = elementRecords(b.html);
  for (const e of removed) {
    const root = [...b.map].find(([, src]) => src?.start === e.start && src.end === e.end)?.[0];
    if (!root || !records.has(root)) throw structural();
    const subtree = new Set(idsUnder(records.get(root)!.el));
    for (const id of subtree) gone.add(id);
    // Source removal must describe exactly the rendered subtree, including repaired descendants.
    for (const [id, src] of b.map) {
      if (src && within(src, e) && !gone.has(id)) throw structural();
      if (src && subtree.has(id) && !within(src, e)) throw structural();
    }
  }
  return b.ids.filter(id => !gone.has(id));
}

/** Prepare against the verified base without consulting the library or writing anything. */
function prepareCandidate(base: ReturnType<typeof prepareBase>, input: SiteWriteInput, pages: ReadonlySet<string>) {
  const spec = structuredClone(base.spec);
  const fragments = new Map<string, FragmentChange>();
  const order: FragmentChange[][] = spec.pages.map((p, pi) => p.sections.map((section, si) => {
    const id = fragKey(pi, si);
    const anchor = base.site.fragments[pi]!.get(si)!.anchor;
    const f = { id, pi, slot: si, section: anchor && !section.anchor ? { ...section, anchor } : section, edits: new Map(), removed: false, replaced: false, fresh: false };
    fragments.set(id, f);
    return f;
  }));
  for (const slot of ["header", "footer"] as const) if (spec[slot]) fragments.set(slot, { id: slot, pi: 0, slot, edits: new Map(), removed: false, replaced: false, fresh: false });
  const usedKeys = new Set(spec.pages.flatMap(p => p.sections.flatMap(s => s.key ? [s.key] : [])));
  const usedAnchors = base.site.fragments.map(f => new Set(fragmentIdCounts(f).keys()));
  const labels = new Map<string, FragmentChange>();
  const seenLabels = new Set<string>();
  let fonts: {op:Extract<SiteWriteOp,{op:"fonts"}>; index:number} | undefined;
  let palette: { op: Extract<SiteWriteOp,{op:"palette"}>; index: number; mapping: Map<string,string> } | undefined;
  const find = (key: string) => {
    const holders = [...fragments.values()].filter(f => f.section?.key === key);
    if (holders.length > 1) {
      const paths = [...new Set(holders.map(h => spec.pages[h.pi]!.path))].map(p => `"${p}"`).join(", ");
      throw new SiteWriteError(`key "${key}" is used by ${holders.length} sections (pages ${paths}); rebuild the whole site to give each section its own key`, "duplicate_key");
    }
    if (!holders.length) throw new SiteWriteError(`no section ${key} in this site; build the whole site with it first`, "no_section");
    return holders[0]!;
  };
  const pageIndex = (path: string) => {
    const pi = spec.pages.findIndex(p => p.path === path);
    if (pi < 0) throw new SiteWriteError(`no page ${path}`, "bad_page");
    return pi;
  };
  const position = (p: SitePosition, pi: number): (() => CandidatePosition) => {
    if ("at" in p) return () => ({ at: p.at });
    const label = "afterLabel" in p ? p.afterLabel : "beforeLabel" in p ? p.beforeLabel : null;
    const key = "after" in p ? p.after : "before" in p ? p.before : null;
    const after = "after" in p || "afterLabel" in p;
    const target = key === null ? null : find(key);
    if (target && target.pi !== pi) throw new SiteWriteError("the position is on a different page", "bad_page");
    return () => {
      const f = target ?? labels.get(label!);
      if (!f) throw new SiteWriteError(`no earlier insertion label "${label}"`, "no_section");
      if (f.pi !== pi) throw new SiteWriteError("the position is on a different page", "bad_page");
      if (f.removed) throw invalidated();
      return { target: f, after } as const;
    };
  };
  const place = (f: FragmentChange, pos: CandidatePosition) => {
    if ("target" in pos && pos.target === f) return;
    const arr = order[f.pi]!;
    const old = arr.indexOf(f);
    if (old >= 0) arr.splice(old, 1);
    const at = "at" in pos ? pos.at === "start" ? 0 : arr.length : arr.indexOf(pos.target) + (pos.after ? 1 : 0);
    arr.splice(at, 0, f);
  };

  // Resolve every ordinary address on the verified base before applying anything.
  const resolved = input.ops.map((raw, i) => indexed(i, () => {
    const parsed = SiteWriteOpSchema.safeParse(raw);
    if (!parsed.success) throw new SiteWriteError(parsed.error.issues[0]!.message, "bad_value");
    const op = parsed.data;
    if (op.op === "fonts") {
      if (fonts) throw new SiteWriteError("two fonts operations", "collision");
      fonts = {op,index:i};
      if (new Set(op.itemIds).size !== op.itemIds.length) throw new SiteWriteError("font ids must be distinct","bad_value");
      if (stableJson(op.itemIds) === stableJson(base.spec.fontItemIds)) throw new SiteWriteError("the font list is unchanged","no_effect");
      return () => {spec.fontItemIds=op.itemIds;};
    }
    if (op.op === "palette") {
      if (palette) throw new SiteWriteError("two palette operations", "collision");
      const mapping = new Map<string,string>();
      for (const {from,to} of op.recolor ?? []) {
        const rgb = normalizedRgb(from);
        if (mapping.has(rgb)) throw new SiteWriteError(`duplicate recolor from "${from}"`, "bad_value");
        if (rgb === normalizedRgb(to)) throw new SiteWriteError(`"${from}" already equals "${to}"`, "no_effect");
        mapping.set(rgb,to);
      }
      palette = {op,index:i,mapping};
      return () => { if (op.colors) spec.palette = op.colors; };
    }
    if (op.op === "insert") {
      const pi = pageIndex(op.page);
      const pos = position(op.position, pi);
      if (op.label && seenLabels.has(op.label)) throw new SiteWriteError(`duplicate insertion label "${op.label}"`, "bad_value");
      if (op.label) seenLabels.add(op.label);
      return () => {
        const name = op.name ?? "Section";
        const key = allocateSiteKey(name, usedKeys);
        // The key is allocated in op order. Anchor allocation waits until final replacements and positions are known.
        const f: FragmentChange = { id: `new:${i}`, pi, slot: -1, section: { name, key, html: op.html }, edits: new Map(), removed: false, replaced: false, fresh: true, opIndex: i };
        place(f, pos());
        if (op.label) labels.set(op.label, f);
      };
    }
    if (op.op === "section" || op.op === "remove_section" || op.op === "move") {
      const f = find(op.key);
      const pos = op.op === "move" ? position(op.position, f.pi) : null;
      return () => {
        if (f.removed) throw invalidated();
        if (op.op === "section") {
          f.section = { ...f.section!, html: op.html, name: op.name ?? f.section!.name };
          f.replaced = true;
          f.opIndex = i;
          f.edits.clear();
        } else if (op.op === "remove_section") {
          const arr = order[f.pi]!;
          if (arr.length === 1) throw new SiteWriteError("a page must keep at least one body section; insert first", "bad_value");
          arr.splice(arr.indexOf(f), 1);
          f.removed = true;
        } else place(f, pos!());
      };
    }
    const pi = pageIndex(op.page);
    const b = base.site.fragments[pi]!;
    const at = op.op === "remove_element" ? locateRemovable(base.site, pi, op.stashId) : locate(base.site, pi, op.stashId);
    const f = fragments.get(fragKey(pi, at.frag))!;
    const original = fragSource(base.spec, f.id);
    let edit: SourceEdit | undefined;
    if (op.op === "remove_element") {
      edit = { key: `${f.id}@${at.src.start}#remove`, frag: f.id, start: at.src.start, end: at.src.end, text: "" };
      // Prove this source range describes the selected subtree, including each shared alias, at resolution time.
      const deletion = { ...f, edits: new Map([[edit.key, edit]]) };
      for (const page of typeof at.frag === "number" ? [b] : base.site.fragments) keptIds(deletion, page.get(at.frag)!);
    } else if (op.op === "scroll") {
      assertEditableTag(at, original);
      const value = op.value === null ? null : op.value.trim();
      if (base.spec.mode !== "scroll" || (value !== null && !scrollAttrOk(op.name, value)))
        throw new SiteWriteError("use an allowed scroll attribute and value on a scroll site", "bad_value");
      const el = findByStashId(input.current[pi]!.html, op.stashId)!;
      if ((attrValue(el, op.name) ?? null) === value) throw new SiteWriteError("scroll attribute unchanged", "no_effect");
      edit = attrEdit(at, op.name, value ?? "", original);
      if (value === null) {
        edit.text = "";
        if (original[edit.start - 1] === " ") edit.start--;
      }
      edit.scrollEdit = { name: op.name, value, index: i };
    } else if (op.op === "text" || op.op === "attr") edit = editToSource(at, input.current, base.spec, op, pages);
    return () => {
      if (f.removed || f.replaced || deletions(f).some(e => within(at.src, e))) throw invalidated();
      if (op.op === "class" || op.op === "media") {
        const key = `${f.id}@${at.src.start}#${op.op === "class" ? "class" : "src"}`;
        if (f.edits.has(key)) throw new SiteWriteError(`two ${op.op} operations address the same source element`, "collision");
        const el = findByStashId(input.current[pi]!.html,op.stashId)!;
        edit = op.op === "class" ? classToSource(at,el,original,op,i) : mediaToSource(at,el,original,op,i);
      }
      if (!edit) throw structural();
      if (op.op === "remove_element") {
        for (const [k, e] of f.edits) if (within(e, edit)) f.edits.delete(k);
      }
      f.edits.set(edit.key, edit);
      // Refuse an overlapping range at the operation that introduced it.
      const html = applyFragmentEdits(original, [...f.edits.values()]);
      if (!html.trim()) throw structural("the fragment must not become empty");
    };
  }));
  resolved.forEach((apply, i) => indexed(i, apply));
  // Reserve final newly wrapped replacements before allocating any insert anchors, regardless of op order.
  // The same wrapper decision/name slug as renderSection is used, with every base page id already reserved.
  const assignedAnchors = order.map((arr, pi) => {
    const used = usedAnchors[pi]!;
    const assignments: { slot: number; opIndex: number }[] = [];
    for (const [slot, f] of arr.entries()) {
      if (!f.replaced || f.section!.anchor) continue;
      const anchor = allocateSectionWrapperAnchor(f.section!, slot, base.canvas, used);
      if (anchor !== null) {
        f.section = { ...f.section!, anchor };
        assignments.push({ slot, opIndex: f.opIndex! });
      }
    }
    const inserts = arr.map((f, slot) => ({ f, slot })).filter(({ f }) => f.fresh).sort((a, b) => a.f.opIndex! - b.f.opIndex!);
    for (const { f, slot } of inserts) {
      const key = f.section!.key!;
      const stem = key.startsWith("anchor-") ? `section-${key}` : key;
      let anchor = stem;
      for (let n = 2; used.has(anchor); n++) anchor = `${stem}-${n}`;
      used.add(anchor);
      f.section = { ...f.section!, anchor };
      assignments.push({ slot, opIndex: f.opIndex! });
    }
    return assignments;
  });
  const update = (f: FragmentChange, html: string) => applyFragmentEdits(html, [...f.edits.values()]);
  spec.pages.forEach((p, pi) => {
    p.sections = order[pi]!.map(f => ({ ...f.section!, html: update(f, f.section!.html) }));
  });
  for (const slot of ["header", "footer"] as const) if (spec[slot]) spec[slot] = { html: update(fragments.get(slot)!, spec[slot]!.html) };
  const correspondence = spec.pages.map((_, pi) => new Map<FragmentSlot, FragmentChange>([
    ...order[pi]!.map((f, si) => [si, f] as const),
    ...(["header", "footer"] as const).flatMap(slot => fragments.has(slot) ? [[slot, fragments.get(slot)!] as const] : []),
  ]));
  return { spec, correspondence, assignedAnchors, palette, fonts };
}

const shifted = (start: number, edits: Iterable<SourceEdit>) => start + [...edits].filter(e => e.end <= start).reduce((n,e) => n + e.text.length - (e.end - e.start), 0);
const recolorEdits = (f: FragmentChange) => [...(f.recolors?.values() ?? [])].map(r => r.edit);
type PaletteChange = NonNullable<ReturnType<typeof prepareCandidate>["palette"]>;

/** Recolor the intermediate rendered sources once, on every final fragment (shared source only once). */
/** Recolor refusals say what the agent text says (review V5): leave the colour out, never rebuild for it. */
const LEAVE_COLOUR = "leave that colour out of the recolor and tell the user it stays";

async function applyRecolor(spec: SiteSpec, site: RenderedSite, correspondence: Map<FragmentSlot, FragmentChange>[], palette: PaletteChange, probe: ReturnType<typeof utilityProbes>) {
  const used = new Set<string>();
  for (const [pi, fragments] of correspondence.entries()) for (const [slot,f] of fragments) {
    if (typeof slot !== "number" && pi !== 0) continue;
    const fragment = site.fragments[pi]!.get(slot)!;
    const source = typeof slot === "number" ? spec.pages[pi]!.sections[slot]!.html : spec[slot]!.html;
    const label = typeof slot === "number" ? spec.pages[pi]!.sections[slot]!.key : `@${slot}`;
    for (const [id,{el}] of elementRecords(fragment.html)) {
      const before = classList(el);
      const pairs: (ReturnType<typeof rewriteColourToken> & {before:string})[] = [];
      for (const t of before) {
        const p = rewriteColourToken(t,palette.mapping);
        const rules = p.matches.length ? await probe(t) : [];
        if (rules.length) {
          // Review B3: a matched colour in emitted CSS that is not a colour property (a shadow fallback) refuses, never skips.
          if (!p.supported || !colourBearingRules(rules).length) throw new SiteWriteError(`cannot safely recolor "${t}" in ${label}; ${LEAVE_COLOUR}`,"bad_value");
          pairs.push({before:t,...p});
        }
        // Review V2: a mapped colour the token still holds after the rewrite (a shadow, a selector, text) refuses the call.
        const rewritten = new Set(rules.length ? colourToken(t).literals.filter(l => palette.mapping.has(l.rgb)).map(l => l.start) : []);
        const kept = hexLiterals(t).find(h => palette.mapping.has(h.rgb) && !rewritten.has(h.start));
        if (kept) throw new SiteWriteError(`cannot safely recolor ${kept.rgb} in "${t}" in ${label}; ${LEAVE_COLOUR}`,"bad_value");
      }
      if (!pairs.length) continue;
      const at = fragment.map.get(id);
      if (!at) throw new SiteWriteError(`colour in ${label} has ambiguous source; ${LEAVE_COLOUR}`, "ambiguous");
      const located = {frag:slot, pi, src:at};
      assertEditableTag(located,source);
      const after = before.map(t => pairs.find(p=>p.before===t)?.token ?? t);
      for (const t of after) if (!safeClassToken(t)) throw new SiteWriteError(`invalid rewritten class "${t}" in ${label}`, "bad_value");
      if (new Set(after).size !== after.length) throw new SiteWriteError(`recolor would collapse duplicate classes in ${label}`, "class_conflict");
      for (const p of pairs) p.matches.forEach(x=>used.add(x));
      (f.recolors ??= new Map()).set(at.start, { edit: attrEdit(located,"class",after.join(" "),source), before, after, pairs:pairs.map(p=>({before:p.before,after:p.token,supported:p.supported})) });
    }
    if (f.recolors?.size) {
      const html = applyFragmentEdits(source,recolorEdits(f));
      if (typeof slot === "number") spec.pages[pi]!.sections[slot]!.html = html;
      else spec[slot]!.html = html;
    }
  }
  for (const from of palette.mapping.keys()) if (!used.has(from)) throw new SiteWriteError(`recolor "${from}" is not used by any literal hex colour class. Named utilities such as bg-white need a class op. The revision did not move.`, "no_effect");
}

function verifyRecolor(f: FragmentChange, a: RenderedFragment) {
  if (!f.recolors?.size) return;
  const records = elementRecords(a.html);
  for (const [start,r] of f.recolors) {
    const finalStart = shifted(start,recolorEdits(f));
    const id = [...a.map].find(([,src])=>src?.start===finalStart)?.[0];
    if (!id || classList(records.get(id)!.el).join(" ") !== r.after.join(" "))
      throw structural("the recolored source does not emit the expected class list");
  }
}

/** Recolor is an attribute-only pass even on newly inserted or replaced fragments. */
function verifyRecolorPass(before: RenderedSite, after: RenderedSite, correspondence: Map<FragmentSlot,FragmentChange>[]) {
  for (const [pi,fragments] of correspondence.entries()) for (const [slot,f] of fragments) {
    const b=before.fragments[pi]!.get(slot)!, a=after.fragments[pi]!.get(slot)!;
    if (!f.recolors?.size) {
      if (before.finals[pi]!.get(slot)! !== after.finals[pi]!.get(slot)!) throw structural("recolor altered an unrelated fragment");
      continue;
    }
    if (b.ids.join(",") !== a.ids.join(",") || b.wrapper!==a.wrapper) throw structural("recolor changed the fragment's identity");
    const old=elementRecords(before.finals[pi]!.get(slot)!), next=elementRecords(after.finals[pi]!.get(slot)!);
    for (const id of b.ids) {
      const x=old.get(id), y=next.get(id), src=b.map.get(id), now=a.map.get(id);
      if (!x || !y || x.parent!==y.parent || x.el.tagName!==y.el.tagName) throw structural();
      const changed=src && f.recolors.get(src.start);
      const attrs=(el:Element)=>el.attrs.filter(attr=>!(changed && attr.name==="class"));
      const directText=(el:Element)=>kids(el).map(c=>c.nodeName==="#text" && "value" in c ? c.value : "").join("");
      if (stableJson(attrs(x.el))!==stableJson(attrs(y.el)) || directText(x.el)!==directText(y.el))
        throw structural("recolor changed an unrequested attribute or text");
      if (Boolean(src)!==Boolean(now) || (src && now && now.start!==shifted(src.start,recolorEdits(f)))) throw structural();
    }
  }
}

/**
 * A kept source element must map to the same start tag after splicing, not merely occupy the same ordinal.
 * Compare final parsed parents, tags, anchors and unrequested attributes/text too. Unmapped survivors in a
 * deletion's fragment cannot be proved by their source ranges, so fail closed rather than reassign ids.
 */
function verifyKept(f: FragmentChange, b: RenderedFragment, a: RenderedFragment, before: string, after: string, media: RenderEnv["media"]) {
  const ids = keptIds(f, b);
  if (ids.join(",") !== a.ids.join(",") || b.wrapper !== a.wrapper) throw structural();
  const old = elementRecords(before);
  const next = elementRecords(after);
  const edits = [...f.edits.values()];
  for (const id of ids) {
    const x = old.get(id), y = next.get(id);
    if (!x || !y || x.el.tagName !== y.el.tagName || x.parent !== y.parent) throw structural();
    // Dedupe must never transfer an author id to an unrequested surviving element, even in a touched fragment.
    const anchor = (el: Element) => el.attrs.find(a => a.name === "id")?.value;
    if (anchor(x.el) !== anchor(y.el)) throw structural("the change would alter other sections of the page; rebuild the whole site");
    const src = b.map.get(id), now = a.map.get(id);
    const edited = (property: string) => src && f.edits.has(`${f.id}@${src.start}#${property}`);
    const expectedClass = src ? f.edits.get(`${f.id}@${src.start}#class`)?.classEdit : undefined;
    const recolored = src ? f.recolors?.get(shifted(src.start, edits)) : undefined;
    const classValue = recolored?.after.join(" ") ?? expectedClass?.value;
    if (classValue !== undefined && (attrValue(y.el, "class") ?? "") !== classValue) throw structural("the emitted class list differs from the requested classes");
    const swap = src ? f.edits.get(`${f.id}@${src.start}#src`)?.mediaEdit : undefined;
    if (swap && (attrValue(y.el,"src") !== media(swap.ref,"image") || classList(y.el).includes("sc-stage__poster")))
      throw new SiteWriteError("the image swap does not emit the expected source or targets a scroll stage","bad_value",swap.index);
    for (const edit of f.edits.values()) {
      const change = edit.scrollEdit;
      if (change && src && edit.key === `${f.id}@${src.start}#${change.name}` && (attrValue(y.el, change.name) ?? null) !== change.value)
        throw new SiteWriteError("the scroll setting was removed by the sanitizer; check the element and companion attributes", "bad_value", change.index);
    }
    const attrs = (el: Element) => el.attrs.filter(attr => !(attr.name.startsWith("data-sc-") && edited(attr.name)) && !(swap && attr.name === "src") && !(classValue !== undefined && attr.name === "class") && !(edited("href") && ["href", "rel", "aria-current"].includes(attr.name)) && !(edited("alt") && attr.name === "alt"));
    const directText = (el: Element) => kids(el).map(c => c.nodeName === "#text" && "value" in c ? c.value : "").join("");
    if (stableJson(attrs(x.el)) !== stableJson(attrs(y.el))) throw structural();
    const runs = edits.filter(e => e.runEdit && src && e.key.startsWith(`${f.id}@${src.start}#text:`));
    if (runs.length) {
      const expected = ownRuns(x.el).map(r => r.value);
      for (const { runEdit } of runs) expected[runEdit!.index] = runEdit!.value;
      if (stableJson(expected.filter(v => v.trim())) !== stableJson(ownRuns(y.el).map(r => r.value))) throw structural();
    } else if (!edited("text") && directText(x.el) !== directText(y.el)) throw structural();
    if (!src || !now) {
      if (Boolean(src) !== Boolean(now) || (id !== b.wrapper && deletions(f).length)) throw structural();
      continue;
    }
    const start = shifted(shifted(src.start, edits), recolorEdits(f));
    if (now.start !== start) throw structural();
  }
  if (deletions(f).length && ids.length === (b.wrapper ? 1 : 0)) {
    const root = b.wrapper ? next.get(b.wrapper)?.el : undefined;
    if (!root || !kids(root).some(n => n.nodeName === "#text" && "value" in n && n.value.trim())) throw structural("the fragment must not become empty");
  }
}

const themeOf = (spec: SiteSpec, bindings: SiteBindings): SiteTheme => ({
  palette: spec.palette, families: bindings.fonts?.families ?? [], faces: bindings.fonts?.faces ?? [],
  defaultFamily: bindings.fonts?.defaultFamily ?? "Inter Variable",
});

async function checkStyle(index: number, fn: () => Promise<void>) {
  try { await fn(); }
  catch (e) {
    if (e instanceof TooManyProbes) throw new SiteWriteError("too many class changes in one call", "bad_value", index);
    if (e instanceof SiteWriteError) throw new SiteWriteError(e.message, e.code, index);
    throw e;
  }
}

/** Test only surviving changes, after final resource authorization. */
async function verifyStyleEffects(
  base: ReturnType<typeof prepareBase>, baseTheme: SiteTheme, finalTheme: SiteTheme,
  correspondence: Map<FragmentSlot, FragmentChange>[], site: RenderedSite, palette: PaletteChange | undefined, fontIndex: number | undefined,
  probe: ReturnType<typeof utilityProbes>, tailwindDir?: string,
) {
  const classes=site.classes;
  let removedPaletteSlot = false;
  const paletteUtility = (t:string) => /(?:^|[-:])p(?:[1-9]|1[0-2])(?:\/|!|$)/.test(t);
  const sameTokens = (before:string[],after:string[]) => before.length === after.length && before.every(t=>after.includes(t));
  const conflict = async (t: string, other: string, prior: string[], from: string, otherFrom: string) => {
    if (!competing(t,await probe(t),other,await probe(other))) return;
    if (prior.includes(from) && prior.includes(otherFrom) && competing(from,await probe(from,"base"),otherFrom,await probe(otherFrom,"base"))) return;
    throw new SiteWriteError(`"${t}" conflicts with "${other}"; remove the competing class explicitly`, "class_conflict");
  };
  for (const [pi, fragments] of correspondence.entries()) for (const [slot, f] of fragments) {
    if (typeof slot !== "number" && pi !== 0) continue;
    for (const edit of f.edits.values()) {
      const c = edit.classEdit;
      if (!c) continue;
      const r = f.recolors?.get(shifted(c.start,f.edits.values()));
      const tokens = r?.after ?? c.value.split(/\s+/).filter(Boolean);
      const rewrite = (t:string) => r?.pairs.find(p=>p.before===t)?.after ?? t;
      await checkStyle(c.index, async () => {
        if (sameTokens(c.before,tokens)) throw new SiteWriteError("the final class list is unchanged","no_effect");
        for (const t of c.add) if (!isClassMarker(t) && !(await probe(rewrite(t))).length)
          throw new SiteWriteError(`"${t}" makes no CSS on this site`, "no_effect");
        for (const t of c.remove) {
          if (isClassMarker(t)) continue;
          const prior = await probe(t,"base"), later = await probe(t);
          if (!prior.length && !later.length) throw new SiteWriteError(`"${t}" makes no CSS on this site`, "no_effect");
          if (palette && paletteUtility(t) && prior.length && !later.length) removedPaletteSlot = true;
        }
        for (const t of c.add) for (const other of tokens) if (other !== rewrite(t))
          await conflict(rewrite(t),other,[],t,other);
      });
    }
    for (const r of f.recolors?.values() ?? []) await checkStyle(palette!.index,async () => {
      for (const p of r.pairs) {
        const before = colourBearingRules(await probe(p.before));
        const after = colourBearingRules(await probe(p.after));
        if (!before.length || !p.supported || !after.length ||
            stableJson(before.map(r=>ruleIdentity(p.before,r)).sort()) !== stableJson(after.map(r=>ruleIdentity(p.after,r)).sort()))
          throw new SiteWriteError(`cannot safely recolor "${p.before}" in ${f.section?.key ?? f.id}; ${LEAVE_COLOUR}`, "bad_value");
        for (const other of r.after) if (other !== p.after)
          await conflict(p.after,other,r.before,p.before,r.pairs.find(x=>x.after===other)?.before ?? other);
      }
    });
  }
  // A newly enabled slot can compete with an already effective utility even if no class op addressed that element.
  const checkThemeCompetitors = async (matches:(t:string)=>boolean) => {
    for (const [pi,fragments] of site.fragments.entries()) for (const [slot,fragment] of fragments) {
      if (typeof slot !== "number" && pi!==0) continue;
      for (const {el} of elementRecords(fragment.html).values()) {
        const tokens=classList(el);
        for (const t of tokens) if (matches(t) && !(await probe(t,"base")).length && (await probe(t)).length)
          for (const other of tokens) if (other!==t) await conflict(t,other,[],t,other);
      }
    }
  };
  const fontUtility = (t:string) => /(?:^|:)!?font-f[1-3](?:!|$)/.test(t);
  if (fontIndex !== undefined) await checkStyle(fontIndex,async () => {
    await checkThemeCompetitors(fontUtility);
    const before = await compileSiteCss(classes,{...baseTheme,palette:finalTheme.palette},tailwindDir);
    const after = await compileSiteCss(classes,finalTheme,tailwindDir);
    if (before===after) throw new SiteWriteError("the requested font bundle produces no CSS change","no_effect");
    for (const t of classes) if (fontUtility(t) && (await probe(t,"base")).length && !(await probe(t)).length)
      throw new SiteWriteError(`"${t}" would lose its font slot; remove or replace it in this batch`,"no_effect");
  });
  if (palette) await checkStyle(palette.index,async () => {
    const same = stableJson(base.spec.palette.map(t=>t.toUpperCase())) === stableJson(finalTheme.palette.map(t=>t.toUpperCase()));
    await checkThemeCompetitors(paletteUtility);
    if (palette.mapping.size && !correspondence.some(arr=>[...arr.values()].some(f=>[...(f.recolors?.values() ?? [])].some(r=>!sameTokens(r.before,r.after)))))
      throw new SiteWriteError("recolor did not change the emitted colour token sets","no_effect");
    if (!palette.mapping.size) {
      if (same) throw new SiteWriteError("the palette is already set to these colours", "no_effect");
      const before = await compileSiteCss(classes,{...finalTheme,palette:base.spec.palette},tailwindDir);
      const after = await compileSiteCss(classes,finalTheme,tailwindDir);
      // A related removal of a now-unavailable palette-slot utility is the explicit slot-shrink exception.
      if (before === after && !removedPaletteSlot) throw new SiteWriteError("this site uses literal colours; send recolor with the colours read_site lists", "no_effect");
    }
    for (const t of classes) if (paletteUtility(t) && (await probe(t,"base")).length && !(await probe(t)).length)
      throw new SiteWriteError(`"${t}" would lose its palette colour; remove or replace it in this batch`, "no_effect");
  });
}

/** The rev's stylesheet is exactly what the verified base compiles to (the writer's drift check, shared with the read). */
export async function cssMatchesBase(base: ReturnType<typeof verifySiteBase>, css: string | null, scroll: boolean, tailwindDir?: string): Promise<boolean> {
  const expected = await compileSiteCss(base.site.classes, themeOf(base.spec, base.bindings), tailwindDir);
  return css === expected + siteCssTail(scroll, base.site.docs);
}

/** Resolve, apply, redraw, check, write; one engine for old edits and structural batches. */
export async function writeSiteChange(input: SiteWriteInput): Promise<SiteWriteResult> {
  const max = input.maxBytes ?? SITE_BUILD_MAX_BYTES;
  const scroll = input.spec?.mode === "scroll";
  const pages = new Set(input.current.map(p => p.path));
  const base = verifySiteBase(input);
  // Decision 12: Build again would key old unkeyed sections. Do not silently change their identity or output.
  if (input.ops.some(op => op.op !== "text" && op.op !== "attr" && op.op !== "section") &&
    base.spec.pages.some(page => page.sections.some(section => !section.key))) {
    throw needsRebuild("its stored description has unkeyed sections");
  }
  const envBase = { pages, scroll, canvas: base.canvas, ...(base.popover === false ? { popover: false } : {}) };
  if (input.currentCss !== undefined && base.bindings.fonts && input.ops.some(op=>["class","palette","fonts","media"].includes(op.op))) {
    if (!(await cssMatchesBase(base, input.currentCss, scroll, input.tailwindDir))) throw needsRebuild("its stylesheet differs from the verified bound theme");
  }
  if (!input.ops.length || input.ops.length > 50) throw new SiteWriteError("send 1 to 50 operations", "bad_value");
  const { spec, correspondence, assignedAnchors, palette, fonts } = prepareCandidate(base, input, pages);
  checkStoredSpec(spec);
  const shared = Number(!!spec.header) + Number(!!spec.footer);
  if (spec.pages.some(p => p.sections.length + shared > SITE_SECTIONS_MAX)) throw new SiteWriteError(`a page may hold at most ${SITE_SECTIONS_MAX} sections including header and footer`, "invalid_spec");

  // Same section identity and description: no new ids just to rewrite identical HTML.
  const unchanged = correspondence.every((arr, pi) => arr.size === base.site.fragments[pi]!.size &&
    [...arr].every(([slot, f]) => !f.fresh && f.slot === slot &&
      stableJson(typeof slot === "number" ? { ...spec.pages[pi]!.sections[slot], anchor: base.spec.pages[pi]!.sections[slot]?.anchor } : spec[slot]) ===
      stableJson(typeof slot === "number" ? base.spec.pages[pi]!.sections[slot] : base.spec[slot])));
  if (unchanged && !palette && !fonts) return { unchanged: true };

  const draw = (media: RenderEnv["media"]) => {
    const fresh = input.current.map((p, pi) => ({ next: idAllocator(pi, maxStashCounter(p.html, pi) + 1) }));
    try {
      return renderSitePages(spec, { ...envBase, media }, (pi, slot) => {
        const f = correspondence[pi]!.get(slot)!;
        return f.fresh || f.replaced ? fresh[pi]! : { current: keptIds(f, base.site.fragments[pi]!.get(f.slot)!) };
      });
    } catch (e) {
      if (e instanceof FragmentIdsMismatch) throw structural();
      throw e;
    }
  };
  const verify = (next: RenderedSite, media: RenderEnv["media"]) => {
    for (let pi = 0; pi < spec.pages.length; pi++) {
      const before = base.site.fragments[pi]!, after = next.fragments[pi]!;
      // Only anchors allocated by this batch are subject to this new invariant. Do not reject an unrelated
      // edit of a verified legacy page merely because it already held duplicate stored anchors.
      const assigned = assignedAnchors[pi]!;
      if (assigned.length) {
        const sections = spec.pages[pi]!.sections;
        const assignedSlots = new Set(assigned.map(a => a.slot));
        const seen = new Set(sections.flatMap((s, slot) => s.anchor && !assignedSlots.has(slot) ? [s.anchor] : []));
        for (const { slot, opIndex } of assigned) {
          const anchor = sections[slot]!.anchor;
          if (!anchor || seen.has(anchor)) throw new SiteWriteError("the change would give two sections one stored anchor", "structure", opIndex);
          seen.add(anchor);
        }
        for (const { slot, opIndex } of assigned) {
          if (after.get(slot)!.anchor !== sections[slot]!.anchor) throw new SiteWriteError("the rendered section anchor differs from its stored anchor", "structure", opIndex);
        }
      }
      const was = fragmentIdCounts(before);
      for (const [id, n] of fragmentIdCounts(after))
        if (n > 1 && n > (was.get(id) ?? 0)) throw new SiteWriteError(`id "${id}" is already used on page "${spec.pages[pi]!.path}"; choose another anchor id`, "collision");
      for (const [slot, f] of correspondence[pi]!) {
        const a = after.get(slot)!;
        if (palette) indexed(palette.index, () => verifyRecolor(f,a));
        if (f.fresh || f.replaced) continue;
        const b = before.get(f.slot)!;
        const oldFinal = base.site.finals[pi]!.get(f.slot)!, newFinal = next.finals[pi]!.get(slot)!;
        if (!f.edits.size && !f.recolors?.size) {
          if (a.html !== b.html || oldFinal !== newFinal) throw structural("the change would alter other sections of the page; rebuild the whole site");
        } else verifyKept(f, b, a, oldFinal, newFinal, media);
      }
      const oldPage = elementRecords(input.current[pi]!.html);
      const newPage = elementRecords(next.docs[pi]!.html);
      for (const [, f] of correspondence[pi]!) {
        if (f.fresh || f.replaced) continue;
        for (const id of keptIds(f, before.get(f.slot)!)) {
          const x = oldPage.get(id), y = newPage.get(id);
          if (!x || !y || x.parent !== y.parent || x.el.tagName !== y.el.tagName) throw structural();
        }
      }
      const ids = [...next.docs[pi]!.html.matchAll(/data-stash-id="([^"]+)"/g)].map(m => m[1]!);
      if (new Set(ids).size !== ids.length) throw structural("the change would give two elements one id");
    }
  };
  // Preflight catches known structural refusals (including cap-hidden nodes) before any resolver or scrub encoder.
  const swaps = new Map<string, NonNullable<SourceEdit["mediaEdit"]>>();
  for (const arr of correspondence) for (const f of arr.values()) for (const e of f.edits.values()) {
    if (e.mediaEdit) {
      const key=mediaBindingKey(e.mediaEdit.ref,"image");
      if (!swaps.has(key) || swaps.get(key)!.index > e.mediaEdit.index) swaps.set(key,e.mediaEdit);
    }
  }
  const requireImage = (file: string | null | undefined, key: string) => {
    const swap = swaps.get(key);
    if (swap && (!file || !/\.(png|jpe?g|webp|gif|avif)$/i.test(file)))
      throw new SiteWriteError(`"${swap.ref.itemId}${swap.ref.part ? "#"+swap.ref.part : ""}" is not an available local image`,"bad_value",swap.index);
  };
  for (const [key] of swaps) {
    const pinned = base.bindings.media[key];
    if (pinned !== undefined) requireImage(pinned,key);
  }
  const placeholderMedia: RenderEnv["media"] = (ref, slot) => {
    const pinned = base.bindings.media[mediaBindingKey(ref, slot)];
    return pinned === undefined ? "media/ref-probe" : pinned ? `media/${pinned}` : null;
  };

  const preflight = draw(placeholderMedia);
  verify(preflight, placeholderMedia);
  // W5-E5: every panel and its button on the assembled candidate pages (a refusal names each problem).
  if (preflight.popover.length) throw new SiteWriteError(preflight.popover.join("; "), "bad_value");
  // A base drawn before panels is changed with panels off, so the check above sees none. The candidate is checked with
  // panels on; only problems the base did not already have refuse (untouched old content keeps its compatibility path).
  if (base.popover === false && specMentionsPopover(spec)) {
    const on = { pages, scroll, canvas: base.canvas };
    const had = new Set(popoverProbe(base.spec, on));
    const added = popoverProbe(spec, on).filter(w => !had.has(w));
    if (added.length) throw new SiteWriteError(added.join("; "), "bad_value");
  }
  const htmlBytes = preflight.docs.reduce((n, d) => n + Buffer.byteLength(d.html), 0);
  if (htmlBytes > max) throw new SiteBuildError("the site is larger than its byte limit");
  const uses = specMediaUses(spec);
  const pinnedFiles = uses.flatMap(({ ref, slot }) => {
    const name = base.bindings.media[mediaBindingKey(ref, slot)];
    return name && existsSync(join(input.mediaDir, name)) ? [join(input.mediaDir, name)] : [];
  });
  if (pinnedFiles.length > SITE_MEDIA_MAX) throw new SiteBuildError(`the change would use more than ${SITE_MEDIA_MAX} media files; remove one first`);
  const boundFontBytes = (fonts ? [] : base.bindings.fonts?.faces ?? []).reduce((n, f) => {
    const file = join(input.mediaDir, f.src.slice("media/".length));
    return n + (existsSync(file) ? statSync(file).size : 0);
  }, 0);
  if (htmlBytes + boundFontBytes + pinnedFiles.reduce((n, file) => n + statSync(file).size, 0) > max) throw new SiteBuildError("the site is larger than its byte limit");
  let fontPlan: ReturnType<typeof targetFontPlan> | null = null;
  if (fonts) {
    try { fontPlan = targetFontPlan(base.spec.fontItemIds,spec.fontItemIds,base.bindings.fonts,input.mediaDir); }
    catch (e) { if (e instanceof FontBundleError) throw new SiteWriteError(needsRebuild(e.message).message,"needs_rebuild",fonts.index); throw e; }
  }
  const resources = input.prepareResources ? await input.prepareResources(spec, base.bindings, uses, {strictImages:new Set(swaps.keys()),freshFontIds:fontPlan?.freshIds ?? null}) : { resolveMedia: input.resolveMedia, fonts: input.fonts, rebind: input.rebind, bindings: base.bindings };
  let preparedFonts: ReturnType<typeof planSiteFonts>;
  try {
    preparedFonts = fontPlan ? prepareTargetFonts(fontPlan,resources.fonts,input)
      : planSiteFonts({...input,fonts:resources.fonts,bindings:resources.bindings});
  } catch (e) {
    if (e instanceof FontBundleError) throw new SiteWriteError(e.message,"bad_value",fonts!.index);
    throw e;
  }
  const fontBytes = preparedFontBytes(preparedFonts,input.mediaDir);
  if (htmlBytes + fontBytes > max) throw new SiteBuildError("the site is larger than its byte limit");
  const bindingInput = { bindings: resources.bindings, mediaDir: input.mediaDir, rebind: resources.rebind };
  // Resolve only final exact slots, after authorization, and count before running any scrub encoder.
  const missing = uses.filter(({ ref, slot }) => {
    const name = resources.bindings.media[mediaBindingKey(ref, slot)];
    return name && !existsSync(join(input.mediaDir, name)) && !resources.rebind?.has(ref.itemId);
  }).map(u => u.ref.itemId);
  if (missing.length) throw new BoundMediaMissing([...new Set(missing)]);
  const resolved = new Map<string, ResolvedMedia | null>();
  const scrubRefs = new Set(scroll && input.encodeScrub ? spec.pages.flatMap(p => p.sections).flatMap(sec => scrubVideoRefs(sec.html)).map(ref => `${ref.itemId}#${ref.part ?? ""}`) : []);
  let count = 0, bytes = htmlBytes + fontBytes;
  for (const { ref, slot } of uses) {
    const key = mediaBindingKey(ref, slot);
    const name = resources.bindings.media[key];
    if (name === null) { requireImage(name,key); continue; }
    if (name && existsSync(join(input.mediaDir, name))) {
      requireImage(name,key);
      if (swaps.has(key) && !statSync(join(input.mediaDir,name)).isFile()) throw new SiteWriteError("the requested image file is missing","bad_value",swaps.get(key)!.index);
      count++; bytes += statSync(join(input.mediaDir, name)).size;
    } else {
      if (name && !resources.rebind?.has(ref.itemId)) throw new BoundMediaMissing([ref.itemId]);
      const found = resources.resolveMedia(ref, slot);
      requireImage(found?.file,key);
      if (swaps.has(key) && (!found || !existsSync(found.file) || !statSync(found.file).isFile()))
        throw new SiteWriteError("the requested image file is missing","bad_value",swaps.get(key)!.index);
      resolved.set(key, found);
      if (found) {
        count++;
        // A scrub encode may shrink its source or replace its poster. Those sizes are only known after encoding.
        if (!scrubRefs.has(`${ref.itemId}#${ref.part ?? ""}`)) bytes += statSync(found.file).size;
      }
    }
    if (count > SITE_MEDIA_MAX) throw new SiteBuildError(`the change would use more than ${SITE_MEDIA_MAX} media files; remove one first`);
    if (bytes > max) throw new SiteBuildError("the site is larger than its byte limit");
  }
  let resolveMedia: SiteBuildInput["resolveMedia"] = (ref, slot = "any") => resolved.get(mediaBindingKey(ref, slot)) ?? null;
  if (scroll && input.encodeScrub) {
    const scrub = new Map<string, { video: string; poster: string ;}>();
    for (const [pi, p] of spec.pages.entries()) for (const [si, sec] of p.sections.entries()) for (const ref of scrubVideoRefs(sec.html)) {
      const k = `${ref.itemId}#${ref.part ?? ""}`;
      const f = correspondence[pi]!.get(si)!;
      const bound = base.bindings.media[mediaBindingKey(ref, "any")] !== undefined;
      if (scrub.has(k) || (!bound && !f.fresh && !f.replaced) || boundElsewhere(bindingInput, ref, "any")) continue;
      const found = resolveMedia(ref, "any");
      if (!found || !/\.(mp4|webm|mov|m4v)$/i.test(found.file)) continue;
      const encoded = await input.encodeScrub(found.file);
      if (encoded) scrub.set(k, encoded);
    }
    const raw = resolveMedia;
    resolveMedia = (ref, slot = "any") => {
      const key = mediaBindingKey(ref, slot);
      if (!resolved.has(key)) return null;
      const hit = scrub.get(`${ref.itemId}#${ref.part ?? ""}`);
      const file = hit ? slot === "image" ? hit.poster : hit.video : undefined;
      return file ? { file, bytes: statSync(file).size } : raw(ref, slot);
    };
  }
  // Compute the exact final media names without copying. Recolor and utility effects must see the actual
  // surviving emitted elements, not placeholder images that a section resolver might drop.
  const finalMedia = new Map<string,string | null>();
  let finalMediaBytes = 0;
  for (const {ref,slot} of uses) {
    const key = mediaBindingKey(ref,slot), pinned = resources.bindings.media[key];
    if (pinned === null || (pinned && existsSync(join(input.mediaDir,pinned)))) {
      if (pinned) finalMediaBytes += statSync(join(input.mediaDir,pinned)).size;
      finalMedia.set(key,pinned);
    }
    else {
      const found = resolveMedia(ref,slot);
      if (found) finalMediaBytes += statSync(found.file).size;
      if (htmlBytes + fontBytes + finalMediaBytes > max) throw new SiteBuildError("the site is larger than its byte limit");
      finalMedia.set(key,found ? mediaFileName(ref,found.file) : null);
    }
  }
  const plannedMedia: RenderEnv["media"] = (ref,slot) => {
    const name=finalMedia.get(mediaBindingKey(ref,slot));
    return name ? `media/${name}` : null;
  };
  const beforeRecolor = draw(plannedMedia);
  verify(beforeRecolor, plannedMedia);
  const baseTheme = themeOf(base.spec,base.bindings.fonts || fonts ? base.bindings : {...base.bindings,fonts:preparedFonts.fonts});
  const finalTheme = themeOf(spec,{...resources.bindings,fonts:preparedFonts.fonts});
  const utilityProbe = utilityProbes(baseTheme,finalTheme,input.tailwindDir);
  if (palette?.mapping.size) await checkStyle(palette.index,() => applyRecolor(spec,beforeRecolor,correspondence,palette,utilityProbe));
  checkStoredSpec(spec);
  const planned = draw(plannedMedia);
  if (palette?.mapping.size) indexed(palette.index,()=>verifyRecolorPass(beforeRecolor,planned,correspondence));
  verify(planned,plannedMedia);
  if (planned.docs.reduce((n,d)=>n+Buffer.byteLength(d.html),0) + fontBytes + finalMediaBytes > max)
    throw new SiteBuildError("the site is larger than its byte limit");
  await verifyStyleEffects(base, baseTheme, finalTheme, correspondence, planned, palette, fonts?.index, utilityProbe, input.tailwindDir);
  const sink = siteMediaSink({ resolveMedia, mediaDir: input.mediaDir, maxBytes: max, bindings: resources.bindings, newMediaDir: input.newMediaDir, rebind: resources.rebind, refuseOverCap: true });
  const next = draw(sink.media);
  verify(next, plannedMedia);
  if (!samePages(next,planned.docs)) throw structural("the final draw differs from the verified candidate");
  if (!palette && !fonts && !swaps.size && next.docs.every((d, i) => d.html === input.current[i]!.html)) return { unchanged: true };
  // Preserve the actual verified legacy anchor; newly wrapped replacements acquire their rendered anchor.
  spec.pages.forEach((p, pi) => p.sections.forEach((sec, si) => {
    const a = next.fragments[pi]!.get(si)!.anchor;
    if (a && !sec.anchor) sec.anchor = a;
  }));
  checkStoredSpec(spec);
  mkdirSync(input.outDir, { recursive: true });
  const sources = sink.sources;
  const linkWarnings = linkTargetWarnings(next.docs);
  const warnings = [...new Set([...linkWarnings, ...next.warnings, ...(base.popover === false && specMentionsPopover(spec) ? [POPOVER_OFF] : [])])];
  const oldLinks = new Set(linkTargetWarnings(base.site.docs));
  const newLinkWarnings = linkWarnings.filter(w => !oldLinks.has(w));
  const done = await finishSite({ ...input, spec, fonts: resources.fonts, bindings: resources.bindings, preparedFonts, previous: input.current }, next.classes, next.docs, sink.bytes(), warnings, sources);
  return { unchanged: false, spec, bindings: { media: sink.bound, fonts: done.fonts }, pages: next.docs.map(({ path, title, file }) => ({ path, title, file })), bytes: done.bytes, warnings, newLinkWarnings, sources: [...sources.values()], lifted: base.lifted };
}
