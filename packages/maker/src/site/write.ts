import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse, parseFragment } from "parse5";
import { allocateSiteKey, scrollAttrOk, SITE_BUILD_MAX_BYTES, SITE_MEDIA_MAX, SITE_NEEDS_REBUILD, SITE_SECTIONS_MAX, SiteStoredSpecSchema, SiteWriteOpSchema, type MadeFrom, type SiteEdit, type SitePosition, type SiteSpec, type SiteWriteOp } from "@stash/schema";
import {
  allocateSectionWrapperAnchor, boundElsewhere, BoundMediaMissing, finishSite, fragmentIdCounts, FragmentIdsMismatch,
  linkTargetWarnings, maxStashCounter, mediaBindingKey, mediaFileName, mentionsPopover, planSiteFonts, POPOVER_OFF,
  popoverProbe, preparedFontBytes, refKey, renderSitePages, scrubVideoRefs, SiteBuildError, siteCssTail, siteMediaSink, specMediaUses, storedPointer,
  withPlayable, type FragmentSlot, type RenderedFragment, type RenderedSite, type RenderEnv, type ResolvedMedia, type SiteBindings, type SiteBuildInput, type SiteMediaUse,
} from "./build";
import { colourBearingRules, colourToken, hexLiterals, normalizedRgb, rewriteColourToken } from "./colors";
import { attrVal, elementRecords, elementsInOrder, elementText, escAttr, escText, findByStashId, idAllocator, idsUnder, isEl, kids, ownRuns, classRefusal, safeClassToken, safeClassTokens, safeHref, stashIdOf, type HtmlElement, type HtmlNode } from "./html";
import { moveClash, MOVES, parseStashRef, pointerKey, type ElementSource, type MediaRef } from "./sanitize";
import { SCENE_START_CSS, SCROLL_FONT_CSS } from "./scroll";
import { compileSiteCss, competing, isClassMarker, ruleIdentity, TooManyProbes, utilityProbes, type SiteTheme } from "./tailwind";
import { FontBundleError, prepareTargetFonts, targetFontPlan } from "./target-fonts";

export { elementRecords, SITE_NEEDS_REBUILD };
export type { SiteWriteOp } from "@stash/schema";
export type SiteWriteErrorCode = "not_found" | "not_text" | "bad_value" | "bad_page" | "ambiguous" | "wrapper" | "collision" | "structure" | "no_section" | "duplicate_key" | "needs_rebuild" | "invalid_spec" | "no_effect" | "class_conflict";
export class SiteWriteError extends Error { constructor(message: string, readonly code: SiteWriteErrorCode, readonly opIndex: number | null = null) { super(message); } }
export interface SiteRevPage { path: string; title: string; file: string; html: string; }
export type SiteBaseInput = Pick<SiteWriteInput, "spec" | "bindings" | "current">;
export interface SiteWriteInput extends Pick<SiteBuildInput, "outDir" | "mediaDir" | "resolveMedia" | "fonts" | "defaultFont" | "tailwindDir" | "encodeScrub" | "encodePlay" | "maxBytes" | "newMediaDir" | "rebind"> {
  spec: SiteSpec | null; bindings: SiteBindings | null; current: readonly SiteRevPage[]; ops: readonly SiteWriteOp[]; currentCss?: string | null;
  prepareResources?: (spec: SiteSpec, bindings: SiteBindings, uses: readonly SiteMediaUse[], requirements: { strictImages: ReadonlySet<string>; freshFontIds: readonly string[] | null }) => Promise<Pick<SiteBuildInput, "resolveMedia" | "fonts" | "rebind"> & { bindings: SiteBindings }>;
}
export type SiteWriteResult = { unchanged: true } | { unchanged: false; spec: SiteSpec; bindings: SiteBindings; pages: { path: string; title: string; file: string }[]; bytes: number; warnings: string[]; newLinkWarnings: string[]; sources: MadeFrom[]; lifted: number };
export interface Located { frag: FragmentSlot; pi: number; src: ElementSource; }
export const NEVER_TEXT: ReadonlySet<string> = new Set(["html", "head", "body", "main", "img", "video", "source", "br", "hr", "picture"]);

const PLACEHOLDER = /^media\/ref-(\d+)$/, LEAVE_COLOUR = "leave that colour out of the recolor and tell the user it stays";
function fail(msg: string, code: SiteWriteErrorCode, i: number | null = null): never { throw new SiteWriteError(msg, code, i); }
const LISTED_MAX = 30;
const quotedList = (names: readonly string[]) => names.map((n) => `"${n}"`).join(", ");
/** For a refusal: the page paths this site has. */
export const pagesListed = (spec: SiteSpec) => `the site has ${quotedList(spec.pages.map((p) => p.path))}`;
/** For a refusal: the section keys these pages have, so the caller can pick the right one instead of guessing again. 30 at most in all; past that a page gives its count. */
export function sectionsListed(pages: SiteSpec["pages"], extra: readonly string[] = []): string {
  let left = LISTED_MAX;
  return pages.map((p) => {
    const keys = [...extra, ...p.sections.flatMap((s) => (s.key ? [s.key] : []))], shown = keys.slice(0, left), more = keys.length - shown.length;
    left -= shown.length;
    if (!keys.length) return `page "${p.path}" has no section keys`;
    return `page "${p.path}" has ${shown.length ? quotedList(shown) + (more ? ` and ${more} more` : "") : `${more} more`}`;
  }).join("; ");
}
function tooBig(): never { throw new SiteBuildError("the site is larger than its byte limit"); }
function tooManyMedia(): never { throw new SiteBuildError(`the change would use more than ${SITE_MEDIA_MAX} media files; remove one first`); }
const needsRebuild = (why: string) => new SiteWriteError(`${SITE_NEEDS_REBUILD.message}: ${why}. ${SITE_NEEDS_REBUILD.detail}`, "needs_rebuild");
const structural = (msg = "the change would add, remove or reparent unrequested elements; replace the section instead") => new SiteWriteError(msg, "structure");
const invalidated = () => new SiteWriteError("the target was removed or replaced earlier in this batch", "not_found");
const boundOnly = (bindings: SiteBindings): RenderEnv["media"] => (ref, slot) => { const n = bindings.media[mediaBindingKey(ref, slot)]; return n ? `media/${n}` : null; };
const fragKey = (pi: number, frag: FragmentSlot) => (frag === "header" || frag === "footer" ? frag : `${pi}:${frag}`);
const classList = (el: HtmlElement) => safeClassTokens(attrVal(el, "class") ?? "").kept;
const directText = (el: HtmlElement) => kids(el).map((c) => (c.nodeName === "#text" && "value" in c ? c.value : "")).join("");
const stableJson = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : x));
export const fragHtml = (spec: SiteSpec, pi: number, slot: FragmentSlot): string => (slot === "header" || slot === "footer" ? spec[slot]!.html : spec.pages[pi]!.sections[slot]!.html);
const setFragHtml = (spec: SiteSpec, frag: string, html: string) => { if (frag === "header" || frag === "footer") spec[frag] = { html }; else { const [pi, si] = frag.split(":").map(Number); spec.pages[pi!]!.sections[si!]!.html = html; } };
const fragSource = (spec: SiteSpec, frag: string): string => (frag === "header" || frag === "footer" ? spec[frag]!.html : (() => { const [pi, si] = frag.split(":").map(Number); return spec.pages[pi!]!.sections[si!]!.html; })());
const eachUniqueFrag = <T>(list: readonly Map<FragmentSlot, T>[]) => list.flatMap((frags, pi) => [...frags].filter(([slot]) => typeof slot === "number" || pi === 0).map(([slot, val]) => [pi, slot, val] as const));

function fragmentIdsOnPage(spec: SiteSpec, pi: number, html: string): Map<FragmentSlot, string[]> | null {
  const root = kids(parse(html) as unknown as HtmlNode).find((n) => isEl(n) && n.tagName === "html");
  const body = root && kids(root).find((n) => isEl(n) && n.tagName === "body");
  if (!body) return null;
  const els = kids(body).filter(isEl), out = new Map<FragmentSlot, string[]>();
  let i = 0;
  if (spec.header) { if (els[i]?.tagName !== "header") return null; out.set("header", idsUnder(els[i++]!)); }
  const main = els[i++];
  if (main?.tagName !== "main") return null;
  const sections = kids(main).filter(isEl);
  if (sections.length !== spec.pages[pi]!.sections.length) return null;
  sections.forEach((el, si) => out.set(si, idsUnder(el)));
  if (spec.footer) { if (els[i]?.tagName !== "footer") return null; out.set("footer", idsUnder(els[i]!)); }
  return out;
}

function drawWithCurrentIds(spec: SiteSpec, current: readonly SiteRevPage[], env: RenderEnv): RenderedSite | null {
  if (spec.pages.length !== current.length) return null;
  const ids = current.map((p, pi) => fragmentIdsOnPage(spec, pi, p.html));
  if (ids.some((x) => !x)) return null;
  try { return renderSitePages(spec, env, (pi, slot) => ({ current: ids[pi]!.get(slot)! })); }
  catch (e) { if (e instanceof FragmentIdsMismatch) return null; throw e; }
}

const samePages = (site: RenderedSite | null, current: readonly SiteRevPage[]) =>
  !!site && site.docs.length === current.length && site.docs.every((d, i) => d.file === current[i]!.file && d.path === current[i]!.path && d.title === current[i]!.title && d.html === current[i]!.html);

export function locate(site: RenderedSite, pi: number, stashId: string): Located {
  const holders = [...site.fragments[pi]!].filter(([, f]) => f.ids.includes(stashId));
  if (holders.reduce((n, [, f]) => n + f.ids.filter((id) => id === stashId).length, 0) > 1) fail("this element id is ambiguous", "ambiguous");
  for (const [frag, f] of holders) {
    if (f.wrapper === stashId) fail(`${stashId} is the generated wrapper of a section; select something inside it`, "wrapper");
    const src = f.map.get(stashId);
    if (!src) fail(`the source around ${stashId} was repaired when it was read, so the edit is ambiguous; rebuild that section instead`, "ambiguous");
    return { frag, pi, src };
  }
  fail(`no element ${stashId} on page ${site.docs[pi]?.path ?? pi}`, "not_found");
}

export function locateRemovable(site: RenderedSite, pi: number, stashId: string, records: (frag: FragmentSlot) => ReturnType<typeof elementRecords> = (frag) => elementRecords(site.fragments[pi]!.get(frag)!.html)): Located {
  const wrapper = [...site.fragments[pi]!].find(([, r]) => r.wrapper === stashId);
  if (wrapper) fail(typeof wrapper[0] === "number" ? "remove the section instead" : "select an element inside it", "wrapper");
  const at = locate(site, pi, stashId);
  if (!records(at.frag).get(stashId)?.parent) throw structural(typeof at.frag === "number" ? "remove the section instead of its authored root" : "select an element inside the shared fragment; its authored root must stay");
  return at;
}

interface SourceEdit {
  key: string; frag: string; start: number; end: number; text: string;
  runEdit?: { index: number; value: string };
  scrollEdit?: { name: string; value: string | null; index: number };
  classEdit?: { value: string; before: string[]; add: string[]; remove: string[]; index: number; start: number };
  mediaEdit?: { ref: MediaRef; index: number };
}

function textEdit(at: Located, text: string): SourceEdit {
  if (at.src.endTagStart === null) fail("this element holds no text", "not_text");
  const frag = fragKey(at.pi, at.frag);
  return { key: `${frag}@${at.src.start}#text`, frag, start: at.src.startTagEnd, end: at.src.endTagStart, text: escText(text) };
}

function attrEdit(at: Located, name: string, value: string, source: string): SourceEdit {
  const frag = fragKey(at.pi, at.frag), attr = `${name}="${escAttr(value)}"`, loc = at.src.attrs[name];
  if (loc) return { key: `${frag}@${at.src.start}#${name}`, frag, start: loc.start, end: loc.end, text: attr };
  const close = at.src.startTagEnd - 1, end = source[close - 1] === "/" && !Object.values(at.src.attrs).some((a) => a.end > close - 1) ? close - 1 : close;
  return { key: `${frag}@${at.src.start}#${name}`, frag, start: end, end, text: ` ${attr}` };
}

function assertEditableTag(at: Located, source: string): void {
  let dup = false;
  parseFragment(source.slice(at.src.start, at.src.startTagEnd), { onParseError: (e) => { if (e.code === "duplicate-attribute") dup = true; } });
  if (dup) fail("the element has duplicate source attributes; rewrite the section instead", "ambiguous");
}

function applyFragmentEdits(html: string, edits: readonly SourceEdit[]): string {
  let floor = Infinity;
  for (const e of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
    if (e.end > floor) fail("two changes overlap in one element; send them separately", "bad_value");
    html = html.slice(0, e.start) + e.text + html.slice(e.end); floor = e.start;
  }
  return html;
}

function applySourceEdits(spec: SiteSpec, edits: readonly SourceEdit[]): SiteSpec {
  const byFrag = new Map<string, SourceEdit[]>(), out: SiteSpec = structuredClone(spec);
  for (const e of new Map(edits.map((x) => [x.key, x])).values()) byFrag.set(e.frag, [...(byFrag.get(e.frag) ?? []), e]);
  for (const [frag, list] of byFrag) setFragHtml(out, frag, applyFragmentEdits(fragSource(out, frag), list));
  return out;
}

function classToSource(at: Located, el: HtmlElement, source: string, op: Extract<SiteWriteOp, { op: "class" }>, index: number): SourceEdit {
  // Swapping one list of classes for another often names the ones they share in both: those stay as they are.
  const before = classList(el), both = new Set((op.add ?? []).filter((t) => op.remove?.includes(t) && before.includes(t)));
  const once = (list: readonly string[] = []) => [...new Set(list)].filter((t) => !both.has(t));
  const add = once(op.add), remove = once(op.remove);
  for (const t of [...(op.add ?? []), ...(op.remove ?? [])]) {
    const why = classRefusal(t);
    if (why) fail(`refused ${why}`, "bad_value");
    if (t.startsWith("sc-")) fail("change a scroll stage with a section op", "bad_value");
  }
  if (!add.length && !remove.length) fail(`"${[...both][0] ?? ""}" is in both add and remove, so nothing changes`, "no_effect");
  const after = [...before.filter((t) => !remove.includes(t)), ...add];
  if (after.length > 120) fail("an element may hold at most 120 classes", "bad_value");
  for (const t of add) if (before.includes(t)) fail(`"${t}" is already present`, "no_effect");
  for (const t of remove) if (!before.includes(t)) fail(`"${t}" is already absent`, "no_effect");
  assertEditableTag(at, source);
  const value = after.join(" ");
  return { ...attrEdit(at, "class", value, source), classEdit: { value, before, add, remove, index, start: at.src.start } };
}

function mediaToSource(at: Located, el: HtmlElement, source: string, op: Extract<SiteWriteOp, { op: "media" }>, index: number): SourceEdit {
  if (el.tagName !== "img") fail("only images can be swapped with a media op", "bad_value");
  if (classList(el).includes("sc-stage__poster")) fail("change a scroll stage with a section op", "bad_value");
  const ref = parseStashRef(op.src);
  if (!ref) fail("media must be a stash:<itemId> or stash:<itemId>#<part> reference", "bad_value");
  assertEditableTag(at, source);
  const tag = parseFragment(source.slice(at.src.start, at.src.startTagEnd)).childNodes.find(isEl);
  const prior = tag && parseStashRef(attrVal(tag, "src") ?? "");
  if (prior && mediaBindingKey(prior, "image") === mediaBindingKey(ref, "image")) fail("this image already uses that reference", "no_effect");
  return { ...attrEdit(at, "src", `stash:${ref.itemId}${ref.part ? "#" + ref.part : ""}`, source), mediaEdit: { ref, index } };
}

function editToSource(at: Located, current: readonly SiteRevPage[], spec: SiteSpec, edit: SiteEdit, pages: ReadonlySet<string>): SourceEdit {
  const el = findByStashId(current[at.pi]!.html, edit.stashId);
  if (!el) fail(`no element ${edit.stashId} on page ${edit.page}`, "not_found");
  if (edit.op === "text") {
    if (NEVER_TEXT.has(el.tagName)) fail(`<${el.tagName}> holds no text`, "not_text");
    if (/[\u0000\r]/.test(edit.text)) fail("text has control characters", "bad_value");
    if (edit.run !== undefined) {
      const change = textEdit(at, edit.text), raw = parseFragment(fragSource(spec, change.frag).slice(at.src.start, at.src.end), { sourceCodeLocationInfo: true }).childNodes.find(isEl);
      const node = raw && ownRuns(raw)[edit.run], loc = node?.sourceCodeLocation;
      if (!loc || raw?.tagName !== el.tagName || elementText(el) !== null || node.value !== ownRuns(el)[edit.run]?.value) fail("read textRuns again and choose a listed run", "not_text");
      return { ...change, key: `${change.key}:${edit.run}`, start: at.src.start + loc.startOffset, end: at.src.start + loc.endOffset, runEdit: { index: edit.run, value: edit.text } };
    }
    if (elementText(el) === null) fail(`${edit.stashId} has nested elements; choose a textRuns index or select a child`, "not_text");
    return textEdit(at, edit.text);
  }
  if (edit.name === "href") {
    if (el.tagName !== "a") fail("only links have an href", "bad_value");
    const href = safeHref(edit.value, pages);
    if (!href) fail("links may go to a page of this site, an #anchor, mailto:, tel: or http(s)", "bad_value");
    return attrEdit(at, "href", href, fragSource(spec, fragKey(at.pi, at.frag)));
  }
  if (el.tagName !== "img") fail("only images have alt text", "bad_value");
  if (/[\u0000\r]/.test(edit.value)) fail("alt text has control characters", "bad_value");
  return attrEdit(at, "alt", edit.value.slice(0, 500), fragSource(spec, fragKey(at.pi, at.frag)));
}

function liftLegacy(spec: SiteSpec, current: readonly SiteRevPage[], base: Pick<RenderEnv, "pages" | "scroll" | "canvas" | "popover" | "pointer">, stored: SiteBindings | null) {
  const keys: string[] = [], derived = new Map<string, string>(), edits: SourceEdit[] = [], values = new Map<string, string>();
  const diffMsg = "its pages differ from its stored description beyond text, links and alt text";
  const drawn = drawWithCurrentIds(spec, current, { ...base, media: (ref, slot) => { const k = mediaBindingKey(ref, slot); if (!keys.includes(k)) keys.push(k); return `media/ref-${keys.indexOf(k)}`; } });
  if (!drawn) throw needsRebuild("its pages do not have the structure of its stored description");
  const recordEdit = (e: SourceEdit) => { if (values.has(e.key) && values.get(e.key) !== e.text) throw needsRebuild("the shared header or footer differs between pages"); values.set(e.key, e.text); edits.push(e); };
  for (let pi = 0; pi < current.length; pi++) {
    const walk = (r: HtmlNode, s: HtmlNode): void => {
      if (r.nodeName !== s.nodeName) throw needsRebuild(diffMsg);
      if (!isEl(r) || !isEl(s)) {
        if ("value" in r && "value" in s && r.value !== s.value) throw needsRebuild(diffMsg);
        const rk = kids(r), sk = kids(s);
        if (rk.length !== sk.length) throw needsRebuild(diffMsg);
        return rk.forEach((c, i) => walk(c, sk[i]!));
      }
      if (r.tagName !== s.tagName || r.attrs.length !== s.attrs.length) throw needsRebuild(diffMsg);
      const id = stashIdOf(r);
      r.attrs.forEach((a, i) => {
        const b = s.attrs[i]!;
        if (a.name !== b.name) throw needsRebuild(diffMsg);
        if (a.value === b.value) return;
        const ph = PLACEHOLDER.exec(a.value);
        if (ph && (a.name === "src" || a.name === "poster") && b.value.startsWith("media/")) {
          const key = keys[Number(ph[1])]!, name = b.value.slice(6);
          if (derived.has(key) && derived.get(key) !== name) throw needsRebuild("one media item shows two different files");
          return void derived.set(key, name);
        }
        if ((a.name === "href" || a.name === "alt") && id) { const at = locate(drawn, pi, id); return recordEdit(attrEdit(at, a.name, b.value, fragSource(spec, fragKey(pi, at.frag)))); }
        throw needsRebuild(diffMsg);
      });
      const rk = kids(r), sk = kids(s), text = (ns: readonly HtmlNode[]) => (ns.some(isEl) ? null : ns.map((c) => ("value" in c ? String(c.value) : "")).join(""));
      const rText = text(rk), sText = text(sk);
      if (rText !== null && sText !== null && id) { if (rText !== sText) recordEdit(textEdit(locate(drawn, pi, id), sText)); return; }
      if (rk.length !== sk.length) throw needsRebuild(diffMsg);
      rk.forEach((c, i) => walk(c, sk[i]!));
    };
    try { walk(parse(drawn.docs[pi]!.html) as unknown as HtmlNode, parse(current[pi]!.html) as unknown as HtmlNode); }
    catch (e) { if (e instanceof SiteWriteError && e.code !== "needs_rebuild") throw needsRebuild(e.message); throw e; }
  }
  let lifted: SiteSpec;
  try { lifted = applySourceEdits(spec, edits); } catch (e) { if (e instanceof SiteWriteError) throw needsRebuild(e.message); throw e; }
  const bindings: SiteBindings = { media: { ...(stored?.media ?? {}), ...Object.fromEntries(derived) }, ...(stored?.fonts ? { fonts: stored.fonts } : {}) };
  if (!samePages(drawWithCurrentIds(lifted, current, { ...base, media: boundOnly(bindings) }), current))
    throw needsRebuild("its pages still differ from its stored description once text, links and alt text are read back");
  return { spec: lifted, bindings, lifted: new Set(edits.map((e) => e.key)).size };
}

const specMentionsPopover = (spec: SiteSpec | null) =>
  !!spec && [spec.header?.html, spec.footer?.html, ...spec.pages.flatMap((p) => p.sections.map((s) => s.html))].some((h) => h !== undefined && mentionsPopover(h));

function prepareBaseAs(input: SiteBaseInput, envBase: Pick<RenderEnv, "pages" | "scroll" | "canvas" | "popover" | "pointer">) {
  if (!input.spec) throw needsRebuild("it has no stored description of its pages");
  let spec = input.spec, bindings: SiteBindings = input.bindings ?? { media: {} }, lifted = 0;
  let site = input.bindings ? drawWithCurrentIds(spec, input.current, { ...envBase, media: boundOnly(bindings) }) : null;
  if (!samePages(site, input.current)) {
    ({ spec, bindings, lifted } = liftLegacy(spec, input.current, envBase, input.bindings));
    site = drawWithCurrentIds(spec, input.current, { ...envBase, media: boundOnly(bindings) });
    if (!samePages(site, input.current)) throw needsRebuild("its pages differ from its stored description");
  }
  return { spec, bindings, lifted, site: site! };
}

function tryFallback<T>(fn: () => T, cond: boolean, fallback: () => T): T {
  try { return fn(); } catch (e) { if (!(e instanceof SiteWriteError && e.code === "needs_rebuild") || !cond) throw e; try { return fallback(); } catch { throw e; } }
}

function prepareBase(input: SiteBaseInput, envBase: Pick<RenderEnv, "pages" | "scroll" | "pointer">) {
  const named = (env: Pick<RenderEnv, "pages" | "scroll" | "popover" | "pointer">) =>
    tryFallback(() => ({ ...prepareBaseAs(input, { ...env, canvas: false }), canvas: false }), !!input.spec, () => ({ ...prepareBaseAs(input, { ...env, canvas: true }), canvas: true }));
  return tryFallback((): ReturnType<typeof named> & { popover?: false } => named(envBase), specMentionsPopover(input.spec), () => ({ ...named({ ...envBase, popover: false }), popover: false as const }));
}

export function verifySiteBase(input: SiteBaseInput) {
  if (new Set(input.current.map((p) => p.path)).size !== input.current.length) throw needsRebuild("its page paths are ambiguous");
  const pointer = storedPointer(input.current);
  return { ...prepareBase(input, { pages: new Set(input.current.map((p) => p.path)), scroll: input.spec?.mode === "scroll", pointer }), pointer };
}

function checkStoredSpec(spec: SiteSpec): void {
  const parsed = SiteStoredSpecSchema.safeParse(spec);
  if (!parsed.success) { const issue = parsed.error.issues[0]!; fail(`the change would make the stored description invalid (${issue.path.join(".")}: ${issue.message}); make it shorter`, "invalid_spec"); }
}

type Section = SiteSpec["pages"][number]["sections"][number];
type CandidatePosition = { at: "start" | "end" } | { target: FragmentChange; after: boolean };
interface FragmentChange {
  id: string; pi: number; slot: FragmentSlot; section?: Section; edits: Map<string, SourceEdit>;
  removed: boolean; replaced: boolean; fresh: boolean; opIndex?: number;
  recolors?: Map<number, { edit: SourceEdit; before: string[]; after: string[]; pairs: { before: string; after: string; supported: boolean }[] }>;
}

const indexed = <T>(i: number, fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof SiteWriteError) fail(e.message, e.code, i); throw e; } };
const deletions = (f: FragmentChange) => [...f.edits.values()].filter((e) => e.key.endsWith("#remove"));
const within = (r: { start: number; end: number }, outer: { start: number; end: number }) => r.start >= outer.start && r.end <= outer.end;
const shifted = (start: number, edits: Iterable<SourceEdit>) => start + [...edits].filter((e) => e.end <= start).reduce((n, e) => n + e.text.length - (e.end - e.start), 0);
const recolorEdits = (f: FragmentChange) => [...(f.recolors?.values() ?? [])].map((r) => r.edit);

function keptIds(f: FragmentChange, b: RenderedFragment): string[] {
  const removed = deletions(f);
  if (!removed.length) return b.ids;
  const gone = new Set<string>(), records = elementRecords(b.html);
  for (const e of removed) {
    const root = [...b.map].find(([, src]) => src?.start === e.start && src.end === e.end)?.[0];
    if (!root || !records.has(root)) throw structural();
    const subtree = new Set(idsUnder(records.get(root)!.el));
    subtree.forEach((id) => gone.add(id));
    for (const [id, src] of b.map) if (src && ((within(src, e) && !gone.has(id)) || (subtree.has(id) && !within(src, e)))) throw structural();
  }
  return b.ids.filter((id) => !gone.has(id));
}

function prepareCandidate(base: ReturnType<typeof prepareBase>, input: SiteWriteInput, pages: ReadonlySet<string>) {
  const spec = structuredClone(base.spec), fragments = new Map<string, FragmentChange>();
  const order: FragmentChange[][] = spec.pages.map((p, pi) => p.sections.map((section, si) => {
    const id = fragKey(pi, si), anchor = base.site.fragments[pi]!.get(si)!.anchor;
    const f: FragmentChange = { id, pi, slot: si, section: anchor && !section.anchor ? { ...section, anchor } : section, edits: new Map(), removed: false, replaced: false, fresh: false };
    fragments.set(id, f); return f;
  }));
  for (const slot of ["header", "footer"] as const) if (spec[slot]) fragments.set(slot, { id: slot, pi: 0, slot, edits: new Map(), removed: false, replaced: false, fresh: false });
  const usedKeys = new Set(spec.pages.flatMap((p) => p.sections.flatMap((s) => (s.key ? [s.key] : [])))), usedAnchors = base.site.fragments.map((f) => new Set(fragmentIdCounts(f).keys()));
  const labels = new Map<string, FragmentChange>(), seenLabels = new Set<string>();
  let fonts: { op: Extract<SiteWriteOp, { op: "fonts" }>; index: number } | undefined;
  let palette: { op: Extract<SiteWriteOp, { op: "palette" }>; index: number; mapping: Map<string, string> } | undefined;

  const find = (key: string) => {
    const holders = [...fragments.values()].filter((f) => f.section?.key === key);
    if (holders.length > 1) fail(`key "${key}" is used by ${holders.length} sections (pages ${[...new Set(holders.map((h) => spec.pages[h.pi]!.path))].map((p) => `"${p}"`).join(", ")}); rebuild the whole site to give each section its own key`, "duplicate_key");
    if (!holders.length) fail(usedKeys.size ? `no section "${key}" in this site: ${sectionsListed(spec.pages)}` : `no section "${key}": the sections of this site have no keys; build the whole site with keys first`, "no_section");
    return holders[0]!;
  };
  const pageIndex = (path: string) => { const pi = spec.pages.findIndex((p) => p.path === path); if (pi < 0) fail(`no page "${path}": ${pagesListed(spec)}`, "bad_page"); return pi; };
  const position = (p: SitePosition, pi: number): (() => CandidatePosition) => {
    if ("at" in p) return () => ({ at: p.at });
    const label = "afterLabel" in p ? p.afterLabel : "beforeLabel" in p ? p.beforeLabel : null;
    const key = "after" in p ? p.after : "before" in p ? p.before : null;
    const after = "after" in p || "afterLabel" in p, target = key === null ? null : find(key);
    if (target && target.pi !== pi) fail("the position is on a different page", "bad_page");
    return () => {
      const f = target ?? labels.get(label!);
      if (!f) fail(`no earlier insertion label "${label}"`, "no_section");
      if (f.pi !== pi) fail("the position is on a different page", "bad_page");
      if (f.removed) throw invalidated();
      return { target: f, after } as const;
    };
  };
  const place = (f: FragmentChange, pos: CandidatePosition) => {
    if ("target" in pos && pos.target === f) return;
    const arr = order[f.pi]!, old = arr.indexOf(f);
    if (old >= 0) arr.splice(old, 1);
    arr.splice("at" in pos ? (pos.at === "start" ? 0 : arr.length) : arr.indexOf(pos.target) + (pos.after ? 1 : 0), 0, f);
  };

  const resolved = input.ops.map((raw, i) => indexed(i, () => {
    const parsed = SiteWriteOpSchema.safeParse(raw);
    if (!parsed.success) fail(parsed.error.issues[0]!.message, "bad_value");
    const op = parsed.data;
    if (op.op === "fonts") {
      if (fonts) fail("two fonts operations", "collision");
      fonts = { op, index: i };
      if (new Set(op.itemIds).size !== op.itemIds.length) fail("font ids must be distinct", "bad_value");
      if (stableJson(op.itemIds) === stableJson(base.spec.fontItemIds)) fail("the font list is unchanged", "no_effect");
      return () => { spec.fontItemIds = op.itemIds; };
    }
    if (op.op === "palette") {
      if (palette) fail("two palette operations", "collision");
      const mapping = new Map<string, string>();
      for (const { from, to } of op.recolor ?? []) {
        const rgb = normalizedRgb(from);
        if (mapping.has(rgb)) fail(`duplicate recolor from "${from}"`, "bad_value");
        if (rgb === normalizedRgb(to)) fail(`"${from}" already equals "${to}"`, "no_effect");
        mapping.set(rgb, to);
      }
      palette = { op, index: i, mapping };
      return () => { if (op.colors) spec.palette = op.colors; };
    }
    if (op.op === "insert") {
      const pi = pageIndex(op.page), pos = position(op.position, pi);
      if (op.label && seenLabels.has(op.label)) fail(`duplicate insertion label "${op.label}"`, "bad_value");
      if (op.label) seenLabels.add(op.label);
      return () => {
        const name = op.name ?? "Section", key = allocateSiteKey(name, usedKeys);
        const f: FragmentChange = { id: `new:${i}`, pi, slot: -1, section: { name, key, html: op.html }, edits: new Map(), removed: false, replaced: false, fresh: true, opIndex: i };
        place(f, pos()); if (op.label) labels.set(op.label, f);
      };
    }
    if (op.op === "section" || op.op === "remove_section" || op.op === "move") {
      const f = find(op.key), pos = op.op === "move" ? position(op.position, f.pi) : null;
      return () => {
        if (f.removed) throw invalidated();
        if (op.op === "section") { f.section = { ...f.section!, html: op.html, name: op.name ?? f.section!.name }; f.replaced = true; f.opIndex = i; f.edits.clear(); }
        else if (op.op === "remove_section") { const arr = order[f.pi]!; if (arr.length === 1) fail("a page must keep at least one body section; insert first", "bad_value"); arr.splice(arr.indexOf(f), 1); f.removed = true; }
        else place(f, pos!());
      };
    }
    const pi = pageIndex(op.page), b = base.site.fragments[pi]!;
    const at = op.op === "remove_element" ? locateRemovable(base.site, pi, op.stashId) : locate(base.site, pi, op.stashId);
    const f = fragments.get(fragKey(pi, at.frag))!, original = fragSource(base.spec, f.id);
    let edit: SourceEdit | undefined;
    if (op.op === "remove_element") {
      edit = { key: `${f.id}@${at.src.start}#remove`, frag: f.id, start: at.src.start, end: at.src.end, text: "" };
      const deletion = { ...f, edits: new Map([[edit.key, edit]]) };
      for (const page of typeof at.frag === "number" ? [b] : base.site.fragments) keptIds(deletion, page.get(at.frag)!);
    } else if (op.op === "scroll") {
      assertEditableTag(at, original);
      const value = op.value === null ? null : op.value.trim();
      if (base.spec.mode !== "scroll" || (value !== null && !scrollAttrOk(op.name, value))) fail("use an allowed scroll attribute and value on a scroll site", "bad_value");
      const el = findByStashId(input.current[pi]!.html, op.stashId)!;
      if ((attrVal(el, op.name) ?? null) === value) fail("scroll attribute unchanged", "no_effect");
      edit = attrEdit(at, op.name, value ?? "", original);
      if (value === null) { edit.text = ""; if (original[edit.start - 1] === " ") edit.start--; }
      edit.scrollEdit = { name: op.name, value, index: i };
    } else if (op.op === "text" || op.op === "attr") edit = editToSource(at, input.current, base.spec, op, pages);
    return () => {
      if (f.removed || f.replaced || deletions(f).some((e) => within(at.src, e))) throw invalidated();
      if (op.op === "class" || op.op === "media") {
        const key = `${f.id}@${at.src.start}#${op.op === "class" ? "class" : "src"}`;
        if (f.edits.has(key)) fail(`two ${op.op} operations address the same source element`, "collision");
        const el = findByStashId(input.current[pi]!.html, op.stashId)!;
        edit = op.op === "class" ? classToSource(at, el, original, op, i) : mediaToSource(at, el, original, op, i);
      }
      if (!edit) throw structural();
      if (op.op === "remove_element") for (const [k, e] of f.edits) if (within(e, edit)) f.edits.delete(k);
      f.edits.set(edit.key, edit);
      if (!applyFragmentEdits(original, [...f.edits.values()]).trim()) throw structural("the fragment must not become empty");
    };
  }));
  resolved.forEach((apply, i) => indexed(i, apply));

  const assignedAnchors = order.map((arr, pi) => {
    const used = usedAnchors[pi]!, assignments: { slot: number; opIndex: number }[] = [];
    for (const [slot, f] of arr.entries()) {
      if (!f.replaced || f.section!.anchor) continue;
      const anchor = allocateSectionWrapperAnchor(f.section!, slot, base.canvas, used);
      if (anchor !== null) { f.section = { ...f.section!, anchor }; assignments.push({ slot, opIndex: f.opIndex! }); }
    }
    for (const { f, slot } of arr.map((f, slot) => ({ f, slot })).filter(({ f }) => f.fresh).sort((a, b) => a.f.opIndex! - b.f.opIndex!)) {
      const key = f.section!.key!, stem = key.startsWith("anchor-") ? `section-${key}` : key;
      let anchor = stem;
      for (let n = 2; used.has(anchor); n++) anchor = `${stem}-${n}`;
      used.add(anchor); f.section = { ...f.section!, anchor }; assignments.push({ slot, opIndex: f.opIndex! });
    }
    return assignments;
  });
  const update = (f: FragmentChange, html: string) => applyFragmentEdits(html, [...f.edits.values()]);
  spec.pages.forEach((p, pi) => { p.sections = order[pi]!.map((f) => ({ ...f.section!, html: update(f, f.section!.html) })); });
  for (const slot of ["header", "footer"] as const) if (spec[slot]) spec[slot] = { html: update(fragments.get(slot)!, spec[slot]!.html) };
  const correspondence = spec.pages.map((_, pi) => new Map<FragmentSlot, FragmentChange>([
    ...order[pi]!.map((f, si) => [si, f] as const),
    ...(["header", "footer"] as const).flatMap((slot) => (fragments.has(slot) ? [[slot, fragments.get(slot)!] as const] : [])),
  ]));
  return { spec, correspondence, assignedAnchors, palette, fonts };
}

type PaletteChange = NonNullable<ReturnType<typeof prepareCandidate>["palette"]>;

async function applyRecolor(spec: SiteSpec, site: RenderedSite, correspondence: Map<FragmentSlot, FragmentChange>[], palette: PaletteChange, probe: ReturnType<typeof utilityProbes>) {
  const used = new Set<string>();
  for (const [pi, slot, f] of eachUniqueFrag(correspondence)) {
    const fragment = site.fragments[pi]!.get(slot)!, source = fragHtml(spec, pi, slot), label = typeof slot === "number" ? spec.pages[pi]!.sections[slot]!.key : `@${slot}`;
    for (const [id, { el }] of elementRecords(fragment.html)) {
      const before = classList(el), pairs: (ReturnType<typeof rewriteColourToken> & { before: string })[] = [];
      for (const t of before) {
        const p = rewriteColourToken(t, palette.mapping), rules = p.matches.length ? await probe(t) : [];
        if (rules.length) { if (!p.supported || !colourBearingRules(rules).length) fail(`cannot safely recolor "${t}" in ${label}; ${LEAVE_COLOUR}`, "bad_value"); pairs.push({ before: t, ...p }); }
        const rewritten = new Set(rules.length ? colourToken(t).literals.filter((l) => palette.mapping.has(l.rgb)).map((l) => l.start) : []);
        const kept = hexLiterals(t).find((h) => palette.mapping.has(h.rgb) && !rewritten.has(h.start));
        if (kept) fail(`cannot safely recolor ${kept.rgb} in "${t}" in ${label}; ${LEAVE_COLOUR}`, "bad_value");
      }
      if (!pairs.length) continue;
      const at = fragment.map.get(id);
      if (!at) fail(`colour in ${label} has ambiguous source; ${LEAVE_COLOUR}`, "ambiguous");
      const located = { frag: slot, pi, src: at };
      assertEditableTag(located, source);
      const after = before.map((t) => pairs.find((p) => p.before === t)?.token ?? t);
      for (const t of after) if (!safeClassToken(t)) fail(`invalid rewritten class "${t}" in ${label}`, "bad_value");
      if (new Set(after).size !== after.length) fail(`recolor would collapse duplicate classes in ${label}`, "class_conflict");
      for (const p of pairs) p.matches.forEach((x) => used.add(x));
      (f.recolors ??= new Map()).set(at.start, { edit: attrEdit(located, "class", after.join(" "), source), before, after, pairs: pairs.map((p) => ({ before: p.before, after: p.token, supported: p.supported })) });
    }
    if (f.recolors?.size) setFragHtml(spec, fragKey(pi, slot), applyFragmentEdits(source, recolorEdits(f)));
  }
  for (const from of palette.mapping.keys()) if (!used.has(from)) fail(`recolor "${from}" is not used by any literal hex colour class. Named utilities such as bg-white need a class op. The revision did not move.`, "no_effect");
}

function verifyRecolorPass(before: RenderedSite, after: RenderedSite, correspondence: Map<FragmentSlot, FragmentChange>[]) {
  for (const [pi, fragments] of correspondence.entries()) for (const [slot, f] of fragments) {
    const b = before.fragments[pi]!.get(slot)!, a = after.fragments[pi]!.get(slot)!;
    if (!f.recolors?.size) { if (before.finals[pi]!.get(slot)! !== after.finals[pi]!.get(slot)!) throw structural("recolor altered an unrelated fragment"); continue; }
    if (b.ids.join(",") !== a.ids.join(",") || b.wrapper !== a.wrapper) throw structural("recolor changed the fragment's identity");
    const old = elementRecords(before.finals[pi]!.get(slot)!), next = elementRecords(after.finals[pi]!.get(slot)!);
    for (const id of b.ids) {
      const x = old.get(id), y = next.get(id), src = b.map.get(id), now = a.map.get(id);
      if (!x || !y || x.parent !== y.parent || x.el.tagName !== y.el.tagName) throw structural();
      const changed = src && f.recolors.get(src.start);
      const attrs = (el: HtmlElement) => el.attrs.filter((at) => !(changed && at.name === "class"));
      if (stableJson(attrs(x.el)) !== stableJson(attrs(y.el)) || directText(x.el) !== directText(y.el)) throw structural("recolor changed an unrequested attribute or text");
      if (Boolean(src) !== Boolean(now) || (src && now && now.start !== shifted(src.start, recolorEdits(f)))) throw structural();
    }
  }
}

function verifyKept(f: FragmentChange, b: RenderedFragment, a: RenderedFragment, before: string, after: string, media: RenderEnv["media"]) {
  const ids = keptIds(f, b);
  if (ids.join(",") !== a.ids.join(",") || b.wrapper !== a.wrapper) throw structural();
  const old = elementRecords(before), next = elementRecords(after), edits = [...f.edits.values()];
  for (const id of ids) {
    const x = old.get(id), y = next.get(id);
    if (!x || !y || x.el.tagName !== y.el.tagName || x.parent !== y.parent) throw structural();
    if (attrVal(x.el, "id") !== attrVal(y.el, "id")) throw structural("the change would alter other sections of the page; rebuild the whole site");
    const src = b.map.get(id), now = a.map.get(id), edited = (p: string) => src && f.edits.has(`${f.id}@${src.start}#${p}`);
    const classValue = (src ? f.recolors?.get(shifted(src.start, edits))?.after.join(" ") : undefined) ?? (src ? f.edits.get(`${f.id}@${src.start}#class`)?.classEdit?.value : undefined);
    if (classValue !== undefined && (attrVal(y.el, "class") ?? "") !== classValue) throw structural("the emitted class list differs from the requested classes");
    const swap = src ? f.edits.get(`${f.id}@${src.start}#src`)?.mediaEdit : undefined;
    if (swap && (attrVal(y.el, "src") !== media(swap.ref, "image") || classList(y.el).includes("sc-stage__poster"))) fail("the image swap does not emit the expected source or targets a scroll stage", "bad_value", swap.index);
    for (const edit of f.edits.values()) if (edit.scrollEdit && src && edit.key === `${f.id}@${src.start}#${edit.scrollEdit.name}` && (attrVal(y.el, edit.scrollEdit.name) ?? null) !== edit.scrollEdit.value)
      fail("the scroll setting was removed by the sanitizer; check the element and companion attributes", "bad_value", edit.scrollEdit.index);
    const clash = (el: HtmlElement) => moveClash((n) => attrVal(el, n) !== undefined), added = edits.find((e) => e.scrollEdit?.value != null && src && e.key === `${f.id}@${src.start}#${e.scrollEdit.name}` && MOVES.includes(e.scrollEdit.name) && attrVal(x.el, e.scrollEdit.name) === undefined);
    if (added && clash(y.el)) fail("a tilt or magnet and another setting that moves the element cannot share one element", "bad_value", added.scrollEdit!.index);
    // The sanitizer sets a film's player attributes from whether it follows the scroll, so they change with that setting.
    const scrubbed = x.el.tagName === "video" && edited("data-sc-scrub");
    const attrs = (el: HtmlElement) => el.attrs.filter((at) => !(at.name.startsWith("data-sc-") && edited(at.name)) && !(scrubbed && ["controls", "muted", "autoplay", "loop"].includes(at.name)) && !(swap && at.name === "src") && !(classValue !== undefined && (at.name === "class" || at.name === "aria-hidden")) && !(edited("href") && ["href", "rel", "aria-current"].includes(at.name)) && !(edited("alt") && at.name === "alt"));
    if (stableJson(attrs(x.el)) !== stableJson(attrs(y.el))) throw structural();
    const runs = edits.filter((e) => e.runEdit && src && e.key.startsWith(`${f.id}@${src.start}#text:`));
    if (runs.length) {
      const expected = ownRuns(x.el).map((r) => r.value);
      for (const { runEdit } of runs) expected[runEdit!.index] = runEdit!.value;
      if (stableJson(expected.filter((v) => v.trim())) !== stableJson(ownRuns(y.el).map((r) => r.value))) throw structural();
    } else if (!edited("text") && directText(x.el) !== directText(y.el)) throw structural();
    if (!src || !now) { if (Boolean(src) !== Boolean(now) || (id !== b.wrapper && deletions(f).length)) throw structural(); continue; }
    if (now.start !== shifted(shifted(src.start, edits), recolorEdits(f))) throw structural();
  }
  if (deletions(f).length && ids.length === (b.wrapper ? 1 : 0)) {
    const root = b.wrapper ? next.get(b.wrapper)?.el : undefined;
    if (!root || !kids(root).some((n) => n.nodeName === "#text" && "value" in n && n.value.trim())) throw structural("the fragment must not become empty");
  }
}

const themeOf = (spec: SiteSpec, bindings: SiteBindings): SiteTheme => ({
  palette: spec.palette, families: bindings.fonts?.families ?? [], faces: bindings.fonts?.faces ?? [], defaultFamily: bindings.fonts?.defaultFamily ?? "Inter Variable",
});

async function checkStyle(index: number, fn: () => Promise<void>) {
  try { await fn(); } catch (e) {
    if (e instanceof TooManyProbes) fail("too many class changes in one call", "bad_value", index);
    if (e instanceof SiteWriteError) fail(e.message, e.code, index);
    throw e;
  }
}

async function verifyStyleEffects(
  base: ReturnType<typeof prepareBase>, baseTheme: SiteTheme, finalTheme: SiteTheme,
  correspondence: Map<FragmentSlot, FragmentChange>[], site: RenderedSite, palette: PaletteChange | undefined, fontIndex: number | undefined,
  probe: ReturnType<typeof utilityProbes>, tailwindDir?: string,
) {
  const classes = site.classes, paletteUtility = (t: string) => /(?:^|[-:])p(?:[1-9]|1[0-2])(?:\/|!|$)/.test(t), fontUtility = (t: string) => /(?:^|:)!?font-f[1-3](?:!|$)/.test(t);
  const sameTokens = (a: string[], b: string[]) => a.length === b.length && a.every((t) => b.includes(t));
  let removedPaletteSlot = false;
  const conflict = async (t: string, other: string, prior: string[], from: string, otherFrom: string) => {
    if (!competing(t, await probe(t), other, await probe(other))) return;
    if (prior.includes(from) && prior.includes(otherFrom) && competing(from, await probe(from, "base"), otherFrom, await probe(otherFrom, "base"))) return;
    fail(`"${t}" conflicts with "${other}"; remove the competing class explicitly`, "class_conflict");
  };
  for (const [, , f] of eachUniqueFrag(correspondence)) {
    for (const edit of f.edits.values()) {
      const c = edit.classEdit;
      if (!c) continue;
      const r = f.recolors?.get(shifted(c.start, f.edits.values())), tokens = r?.after ?? c.value.split(/\s+/).filter(Boolean);
      const rewrite = (t: string) => r?.pairs.find((p) => p.before === t)?.after ?? t;
      await checkStyle(c.index, async () => {
        if (sameTokens(c.before, tokens)) fail("the final class list is unchanged", "no_effect");
        for (const t of c.add) if (!isClassMarker(t) && !(await probe(rewrite(t))).length) fail(`"${t}" makes no CSS on this site`, "no_effect");
        for (const t of c.remove) {
          if (isClassMarker(t)) continue;
          const prior = await probe(t, "base"), later = await probe(t);
          if (!prior.length && !later.length) fail(`"${t}" makes no CSS on this site`, "no_effect");
          if (palette && paletteUtility(t) && prior.length && !later.length) removedPaletteSlot = true;
        }
        for (const t of c.add) for (const other of tokens) if (other !== rewrite(t)) await conflict(rewrite(t), other, [], t, other);
      });
    }
    for (const r of f.recolors?.values() ?? []) await checkStyle(palette!.index, async () => {
      for (const p of r.pairs) {
        const before = colourBearingRules(await probe(p.before)), after = colourBearingRules(await probe(p.after));
        if (!before.length || !p.supported || !after.length || stableJson(before.map((x) => ruleIdentity(p.before, x)).sort()) !== stableJson(after.map((x) => ruleIdentity(p.after, x)).sort()))
          fail(`cannot safely recolor "${p.before}" in ${f.section?.key ?? f.id}; ${LEAVE_COLOUR}`, "bad_value");
        for (const other of r.after) if (other !== p.after) await conflict(p.after, other, r.before, p.before, r.pairs.find((x) => x.after === other)?.before ?? other);
      }
    });
  }
  const checkThemeCompetitors = async (matches: (t: string) => boolean) => {
    for (const [, , fragment] of eachUniqueFrag(site.fragments)) for (const { el } of elementRecords(fragment.html).values()) {
      const tokens = classList(el);
      for (const t of tokens) if (matches(t) && !(await probe(t, "base")).length && (await probe(t)).length) for (const other of tokens) if (other !== t) await conflict(t, other, [], t, other);
    }
  };
  if (fontIndex !== undefined) await checkStyle(fontIndex, async () => {
    await checkThemeCompetitors(fontUtility);
    if (await compileSiteCss(classes, { ...baseTheme, palette: finalTheme.palette }, tailwindDir) === await compileSiteCss(classes, finalTheme, tailwindDir)) fail("the requested font bundle produces no CSS change", "no_effect");
    for (const t of classes) if (fontUtility(t) && (await probe(t, "base")).length && !(await probe(t)).length) fail(`"${t}" would lose its font slot; remove or replace it in this batch`, "no_effect");
  });
  if (palette) await checkStyle(palette.index, async () => {
    const same = stableJson(base.spec.palette.map((t) => t.toUpperCase())) === stableJson(finalTheme.palette.map((t) => t.toUpperCase()));
    await checkThemeCompetitors(paletteUtility);
    if (palette.mapping.size && !correspondence.some((arr) => [...arr.values()].some((f) => [...(f.recolors?.values() ?? [])].some((r) => !sameTokens(r.before, r.after))))) fail("recolor did not change the emitted colour token sets", "no_effect");
    if (!palette.mapping.size) {
      if (same) fail("the palette is already set to these colours", "no_effect");
      if (await compileSiteCss(classes, { ...finalTheme, palette: base.spec.palette }, tailwindDir) === await compileSiteCss(classes, finalTheme, tailwindDir) && !removedPaletteSlot)
        fail("this site uses literal colours; send recolor with the colours read_site lists", "no_effect");
    }
    for (const t of classes) if (paletteUtility(t) && (await probe(t, "base")).length && !(await probe(t)).length) fail(`"${t}" would lose its palette colour; remove or replace it in this batch`, "no_effect");
  });
}

export async function cssMatchesBase(base: ReturnType<typeof verifySiteBase>, css: string | null, scroll: boolean, tailwindDir?: string): Promise<boolean> {
  const theme = await compileSiteCss(base.site.classes, themeOf(base.spec, base.bindings), tailwindDir), tail = siteCssTail(scroll, base.site.docs), noFonts = tail.replace(SCROLL_FONT_CSS, "");
  return [tail, noFonts, noFonts.replace(SCENE_START_CSS, "")].some((t) => css === theme + t);
}

export async function writeSiteChange(input: SiteWriteInput): Promise<SiteWriteResult> {
  const max = input.maxBytes ?? SITE_BUILD_MAX_BYTES, scroll = input.spec?.mode === "scroll", pages = new Set(input.current.map((p) => p.path));
  const base = verifySiteBase(input);
  if (input.ops.some((op) => op.op !== "text" && op.op !== "attr" && op.op !== "section") && base.spec.pages.some((p) => p.sections.some((s) => !s.key))) throw needsRebuild("its stored description has unkeyed sections");
  if (input.currentCss !== undefined && base.bindings.fonts && input.ops.some((op) => ["class", "palette", "fonts", "media"].includes(op.op)) && !(await cssMatchesBase(base, input.currentCss, scroll, input.tailwindDir)))
    throw needsRebuild("its stylesheet differs from the verified bound theme");
  if (!input.ops.length || input.ops.length > 50) fail("send 1 to 50 operations", "bad_value");
  const { spec, correspondence, assignedAnchors, palette, fonts } = prepareCandidate(base, input, pages);
  const granted = new Set(input.ops.flatMap((op) => (op.op === "scroll" && op.value !== null ? [pointerKey(op.stashId, op.name)] : [])));
  const envBase = { pages, scroll, canvas: base.canvas, pointer: storedPointer(input.current, granted), ...(base.popover === false ? { popover: false } : {}) };
  checkStoredSpec(spec);
  if (spec.pages.some((p) => p.sections.length + Number(!!spec.header) + Number(!!spec.footer) > SITE_SECTIONS_MAX)) fail(`a page may hold at most ${SITE_SECTIONS_MAX} sections including header and footer`, "invalid_spec");

  const unchanged = correspondence.every((arr, pi) => arr.size === base.site.fragments[pi]!.size && [...arr].every(([slot, f]) =>
    !f.fresh && f.slot === slot && stableJson(typeof slot === "number" ? { ...spec.pages[pi]!.sections[slot], anchor: base.spec.pages[pi]!.sections[slot]?.anchor } : spec[slot]) === stableJson(typeof slot === "number" ? base.spec.pages[pi]!.sections[slot] : base.spec[slot])));
  // A granted pointer setting can be in the description already and still be missing from the page.
  if (unchanged && !palette && !fonts && !granted.size) return { unchanged: true };

  const draw = (media: RenderEnv["media"]) => {
    const fresh = input.current.map((p, pi) => ({ next: idAllocator(pi, maxStashCounter(p.html, pi) + 1) }));
    try { return renderSitePages(spec, { ...envBase, media }, (pi, slot) => { const f = correspondence[pi]!.get(slot)!; return f.fresh || f.replaced ? fresh[pi]! : { current: keptIds(f, base.site.fragments[pi]!.get(f.slot)!) }; }); }
    catch (e) { if (e instanceof FragmentIdsMismatch) throw structural(); throw e; }
  };
  const verify = (next: RenderedSite, media: RenderEnv["media"]) => {
    for (let pi = 0; pi < spec.pages.length; pi++) {
      const before = base.site.fragments[pi]!, after = next.fragments[pi]!, assigned = assignedAnchors[pi]!;
      if (assigned.length) {
        const sections = spec.pages[pi]!.sections, assignedSlots = new Set(assigned.map((a) => a.slot));
        const seen = new Set(sections.flatMap((s, slot) => (s.anchor && !assignedSlots.has(slot) ? [s.anchor] : [])));
        for (const { slot, opIndex } of assigned) {
          const anchor = sections[slot]!.anchor;
          if (!anchor || seen.has(anchor)) fail("the change would give two sections one stored anchor", "structure", opIndex);
          seen.add(anchor);
          if (after.get(slot)!.anchor !== anchor) fail("the rendered section anchor differs from its stored anchor", "structure", opIndex);
        }
      }
      const was = fragmentIdCounts(before);
      for (const [id, n] of fragmentIdCounts(after)) if (n > 1 && n > (was.get(id) ?? 0)) fail(`id "${id}" is already used on page "${spec.pages[pi]!.path}"; choose another anchor id`, "collision");
      for (const [slot, f] of correspondence[pi]!) {
        const a = after.get(slot)!;
        if (palette && f.recolors?.size) indexed(palette.index, () => {
          const recs = elementRecords(a.html);
          for (const [start, r] of f.recolors!) {
            const finalStart = shifted(start, recolorEdits(f)), id = [...a.map].find(([, src]) => src?.start === finalStart)?.[0];
            if (!id || classList(recs.get(id)!.el).join(" ") !== r.after.join(" ")) throw structural("the recolored source does not emit the expected class list");
          }
        });
        if (f.fresh || f.replaced) continue;
        const b = before.get(f.slot)!, oldFinal = base.site.finals[pi]!.get(f.slot)!, newFinal = next.finals[pi]!.get(slot)!;
        if (!f.edits.size && !f.recolors?.size) { if (a.html !== b.html || oldFinal !== newFinal) throw structural("the change would alter other sections of the page; rebuild the whole site"); }
        else verifyKept(f, b, a, oldFinal, newFinal, media);
      }
      const oldPage = elementRecords(input.current[pi]!.html), newPage = elementRecords(next.docs[pi]!.html);
      for (const [, f] of correspondence[pi]!) if (!f.fresh && !f.replaced) for (const id of keptIds(f, before.get(f.slot)!)) {
        const x = oldPage.get(id), y = newPage.get(id);
        if (!x || !y || x.parent !== y.parent || x.el.tagName !== y.el.tagName) throw structural();
      }
      const ids = elementsInOrder(parse(next.docs[pi]!.html) as unknown as HtmlNode, true).flatMap((el) => {
        const sid = stashIdOf(el);
        return sid ? [sid] : [];
      });
      if (new Set(ids).size !== ids.length) throw structural("the change would give two elements one id");
    }
  };

  const swaps = new Map<string, NonNullable<SourceEdit["mediaEdit"]>>();
  for (const arr of correspondence) for (const f of arr.values()) for (const e of f.edits.values()) if (e.mediaEdit) {
    const key = mediaBindingKey(e.mediaEdit.ref, "image");
    if (!swaps.has(key) || swaps.get(key)!.index > e.mediaEdit.index) swaps.set(key, e.mediaEdit);
  }
  const requireImage = (file: string | null | undefined, key: string) => {
    const swap = swaps.get(key);
    if (swap && (!file || !/\.(png|jpe?g|webp|gif|avif)$/i.test(file))) fail(`"${swap.ref.itemId}${swap.ref.part ? "#" + swap.ref.part : ""}" is not an available local image`, "bad_value", swap.index);
  };
  for (const [key] of swaps) { const pinned = base.bindings.media[key]; if (pinned !== undefined) requireImage(pinned, key); }
  const placeholderMedia: RenderEnv["media"] = (ref, slot) => { const pinned = base.bindings.media[mediaBindingKey(ref, slot)]; return pinned === undefined ? "media/ref-probe" : pinned ? `media/${pinned}` : null; };

  const preflight = draw(placeholderMedia);
  verify(preflight, placeholderMedia);
  if (preflight.popover.length) fail(preflight.popover.join("; "), "bad_value");
  if (base.popover === false && specMentionsPopover(spec)) {
    const on = { pages, scroll, canvas: base.canvas }, had = new Set(popoverProbe(base.spec, on)), added = popoverProbe(spec, on).filter((w) => !had.has(w));
    if (added.length) fail(added.join("; "), "bad_value");
  }
  const pinnedPath = (name: string | null | undefined) => (name && existsSync(join(input.mediaDir, name)) ? join(input.mediaDir, name) : null);
  const htmlBytes = preflight.docs.reduce((n, d) => n + Buffer.byteLength(d.html), 0);
  if (htmlBytes > max) tooBig();
  const uses = specMediaUses(spec), pinnedFiles = uses.flatMap(({ ref, slot }) => { const p = pinnedPath(base.bindings.media[mediaBindingKey(ref, slot)]); return p ? [p] : []; });
  if (pinnedFiles.length > SITE_MEDIA_MAX) tooManyMedia();
  const boundFontBytes = (fonts ? [] : base.bindings.fonts?.faces ?? []).reduce((n, f) => { const p = pinnedPath(f.src.slice(6)); return n + (p ? statSync(p).size : 0); }, 0);
  if (htmlBytes + boundFontBytes + pinnedFiles.reduce((n, file) => n + statSync(file).size, 0) > max) tooBig();

  let fontPlan: ReturnType<typeof targetFontPlan> | null = null;
  if (fonts) try { fontPlan = targetFontPlan(base.spec.fontItemIds, spec.fontItemIds, base.bindings.fonts, input.mediaDir); } catch (e) { if (e instanceof FontBundleError) fail(needsRebuild(e.message).message, "needs_rebuild", fonts.index); throw e; }
  const resources = input.prepareResources ? await input.prepareResources(spec, base.bindings, uses, { strictImages: new Set(swaps.keys()), freshFontIds: fontPlan?.freshIds ?? null }) : { resolveMedia: input.resolveMedia, fonts: input.fonts, rebind: input.rebind, bindings: base.bindings };
  let preparedFonts: ReturnType<typeof planSiteFonts>;
  try { preparedFonts = fontPlan ? prepareTargetFonts(fontPlan, resources.fonts, input) : planSiteFonts({ ...input, fonts: resources.fonts, bindings: resources.bindings }); }
  catch (e) { if (e instanceof FontBundleError) fail(e.message, "bad_value", fonts!.index); throw e; }
  const fontBytes = preparedFontBytes(preparedFonts, input.mediaDir);
  if (htmlBytes + fontBytes > max) tooBig();

  const missing = uses.filter(({ ref, slot }) => { const name = resources.bindings.media[mediaBindingKey(ref, slot)]; return name && !pinnedPath(name) && !resources.rebind?.has(ref.itemId); }).map((u) => u.ref.itemId);
  if (missing.length) throw new BoundMediaMissing([...new Set(missing)]);
  const resolved = new Map<string, ResolvedMedia | null>();
  const scrubRefs = new Set(scroll && input.encodeScrub ? spec.pages.flatMap((p) => p.sections).flatMap((sec) => scrubVideoRefs(sec.html)).map(refKey) : []);
  let count = 0, bytes = htmlBytes + fontBytes;
  for (const { ref, slot } of uses) {
    const key = mediaBindingKey(ref, slot), name = resources.bindings.media[key], onDisk = pinnedPath(name);
    if (name === null) { requireImage(name, key); continue; }
    if (onDisk) {
      requireImage(name, key);
      if (swaps.has(key) && !statSync(onDisk).isFile()) fail("the requested image file is missing", "bad_value", swaps.get(key)!.index);
      count++; bytes += statSync(onDisk).size;
    } else {
      if (name && !resources.rebind?.has(ref.itemId)) throw new BoundMediaMissing([ref.itemId]);
      const found = resources.resolveMedia(ref, slot);
      requireImage(found?.file, key);
      if (swaps.has(key) && (!found || !existsSync(found.file) || !statSync(found.file).isFile())) fail("the requested image file is missing", "bad_value", swaps.get(key)!.index);
      resolved.set(key, found);
      // A film may shrink once converted; its size counts after that, below.
      const converts = found && slot !== "image" && !!input.encodePlay && /\.(mp4|webm|mov|m4v)$/i.test(found.file);
      if (found) { count++; if (!scrubRefs.has(refKey(ref)) && !converts) bytes += statSync(found.file).size; }
    }
    if (count > SITE_MEDIA_MAX) tooManyMedia();
    if (bytes > max) tooBig();
  }

  let resolveMedia: SiteBuildInput["resolveMedia"] = (ref, slot = "any") => resolved.get(mediaBindingKey(ref, slot)) ?? null;
  if (scroll && input.encodeScrub) {
    const scrub = new Map<string, { video: string; poster: string }>(), bindingInput = { bindings: resources.bindings, mediaDir: input.mediaDir, rebind: resources.rebind };
    for (const [pi, p] of spec.pages.entries()) for (const [si, sec] of p.sections.entries()) for (const ref of scrubVideoRefs(sec.html)) {
      const k = refKey(ref), f = correspondence[pi]!.get(si)!, bound = base.bindings.media[mediaBindingKey(ref, "any")] !== undefined;
      if (scrub.has(k) || (!bound && !f.fresh && !f.replaced) || boundElsewhere(bindingInput, ref, "any")) continue;
      const found = resolveMedia(ref, "any"), encoded = found && /\.(mp4|webm|mov|m4v)$/i.test(found.file) ? await input.encodeScrub(found.file) : null;
      if (encoded) scrub.set(k, encoded);
    }
    const raw = resolveMedia;
    resolveMedia = (ref, slot = "any") => {
      if (!resolved.has(mediaBindingKey(ref, slot))) return null;
      const hit = scrub.get(refKey(ref)), file = hit ? (slot === "image" ? hit.poster : hit.video) : undefined;
      if (file) return { file, bytes: statSync(file).size, scrub: "ready" };
      const found = raw(ref, slot);
      return found && scrubRefs.has(refKey(ref)) ? { ...found, scrub: "failed" } : found;
    };
  }

  const filmWarnings: string[] = [];
  resolveMedia = await withPlayable(resolveMedia, uses.filter(({ ref, slot }) => resolved.has(mediaBindingKey(ref, slot))), input.encodePlay, filmWarnings);

  const finalMedia = new Map<string, string | null>();
  let finalMediaBytes = 0;
  for (const { ref, slot } of uses) {
    const key = mediaBindingKey(ref, slot), pinned = resources.bindings.media[key], onDisk = pinnedPath(pinned);
    if (pinned === null || onDisk) { if (onDisk) finalMediaBytes += statSync(onDisk).size; finalMedia.set(key, pinned ?? null); }
    else { const found = resolveMedia(ref, slot); if (found && htmlBytes + fontBytes + (finalMediaBytes += statSync(found.file).size) > max) tooBig(); finalMedia.set(key, found ? mediaFileName(ref, found.file) : null); }
  }
  const plannedMedia: RenderEnv["media"] = (ref, slot) => { const n = finalMedia.get(mediaBindingKey(ref, slot)); return n ? `media/${n}` : null; };
  const beforeRecolor = draw(plannedMedia); verify(beforeRecolor, plannedMedia);
  const baseTheme = themeOf(base.spec, base.bindings.fonts || fonts ? base.bindings : { ...base.bindings, fonts: preparedFonts.fonts });
  const finalTheme = themeOf(spec, { ...resources.bindings, fonts: preparedFonts.fonts });
  const utilityProbe = utilityProbes(baseTheme, finalTheme, input.tailwindDir);
  if (palette?.mapping.size) await checkStyle(palette.index, () => applyRecolor(spec, beforeRecolor, correspondence, palette, utilityProbe));
  checkStoredSpec(spec);
  const planned = draw(plannedMedia);
  if (palette?.mapping.size) indexed(palette.index, () => verifyRecolorPass(beforeRecolor, planned, correspondence));
  verify(planned, plannedMedia);
  if (planned.docs.reduce((n, d) => n + Buffer.byteLength(d.html), 0) + fontBytes + finalMediaBytes > max) tooBig();
  await verifyStyleEffects(base, baseTheme, finalTheme, correspondence, planned, palette, fonts?.index, utilityProbe, input.tailwindDir);

  const sink = siteMediaSink({ resolveMedia, mediaDir: input.mediaDir, maxBytes: max, bindings: resources.bindings, newMediaDir: input.newMediaDir, rebind: resources.rebind, refuseOverCap: true });
  const next = draw(sink.media); verify(next, plannedMedia);
  if (!samePages(next, planned.docs)) throw structural("the final draw differs from the verified candidate");
  if (!palette && !fonts && !swaps.size && next.docs.every((d, i) => d.html === input.current[i]!.html)) return { unchanged: true };
  spec.pages.forEach((p, pi) => p.sections.forEach((sec, si) => { const a = next.fragments[pi]!.get(si)!.anchor; if (a && !sec.anchor) sec.anchor = a; }));
  checkStoredSpec(spec);
  mkdirSync(input.outDir, { recursive: true });
  const linkWarnings = linkTargetWarnings(next.docs), oldLinks = new Set(linkTargetWarnings(base.site.docs));
  const warnings = [...new Set([...linkWarnings, ...next.warnings, ...filmWarnings, ...(base.popover === false && specMentionsPopover(spec) ? [POPOVER_OFF] : [])])];
  const done = await finishSite({ ...input, spec, fonts: resources.fonts, bindings: resources.bindings, preparedFonts, previous: input.current }, next.classes, next.docs, sink.bytes(), warnings, sink.sources);
  return { unchanged: false, spec, bindings: { media: sink.bound, fonts: done.fonts }, pages: next.docs.map(({ path, title, file }) => ({ path, title, file })), bytes: done.bytes, warnings, newLinkWarnings: linkWarnings.filter((w) => !oldLinks.has(w)), sources: [...sink.sources.values()], lifted: base.lifted };
}
