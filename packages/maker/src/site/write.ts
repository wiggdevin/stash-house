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
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { mkdirSync, statSync } from "node:fs";
import { SITE_BUILD_MAX_BYTES, SITE_NEEDS_REBUILD, SiteStoredSpecSchema, type MadeFrom, type SiteEdit, type SiteSpec } from "@stash/schema";
import {
  FragmentIdsMismatch,
  boundElsewhere,
  finishSite,
  fragmentIdCounts,
  maxStashCounter,
  mediaBindingKey,
  pageSlots,
  renderSitePages,
  scrubVideoRefs,
  siteMediaSink,
  specMediaRefs,
  type FragmentIds,
  type FragmentSlot,
  type RenderedSite,
  type RenderEnv,
  type SiteBindings,
  type SiteBuildInput,
} from "./build";
import { elementText, findByStashId } from "./edit";
import { escAttr, escText, safeHref } from "./html";
import { idAllocator } from "./ids";
import type { ElementSource } from "./sanitize";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

export type SiteWriteErrorCode = "not_found" | "not_text" | "bad_value" | "bad_page" | "ambiguous" | "wrapper" | "collision" | "structure" | "no_section" | "duplicate_key" | "needs_rebuild" | "invalid_spec";

export class SiteWriteError extends Error {
  constructor(
    message: string,
    readonly code: SiteWriteErrorCode,
  ) {
    super(message);
  }
}

/** The named state of decision 11 and its one action (in @stash/schema so the site UI shows the same words). */
export { SITE_NEEDS_REBUILD };

/** One change: an element's text, an href or alt, or one keyed section's html (and name). */
export type SiteWriteOp = SiteEdit | { op: "section"; key: string; html: string; name?: string };

export interface SiteRevPage {
  path: string;
  title: string;
  file: string;
  html: string;
}

export interface SiteWriteInput extends Pick<SiteBuildInput, "outDir" | "mediaDir" | "resolveMedia" | "fonts" | "defaultFont" | "tailwindDir" | "encodeScrub" | "maxBytes" | "newMediaDir" | "rebind"> {
  /** The base rev's spec, or null when it has none that describes its pages (then: the named state). */
  spec: SiteSpec | null;
  /** The base rev's bindings (null: an older rev; they are read from its pages). */
  bindings: SiteBindings | null;
  current: readonly SiteRevPage[];
  ops: readonly SiteWriteOp[];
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
function drawWithCurrentIds(spec: SiteSpec, current: readonly SiteRevPage[], env: RenderEnv, override?: (pi: number, slot: FragmentSlot) => FragmentIds | undefined): RenderedSite | null {
  if (spec.pages.length !== current.length) return null;
  const ids: Map<FragmentSlot, string[]>[] = [];
  for (let pi = 0; pi < current.length; pi++) {
    const got = fragmentIdsOnPage(spec, pi, current[pi]!.html);
    if (!got) return null;
    ids.push(got);
  }
  try {
    return renderSitePages(spec, env, (pi, slot) => override?.(pi, slot) ?? { current: ids[pi]!.get(slot)! });
  } catch (e) {
    if (e instanceof FragmentIdsMismatch) return null;
    throw e;
  }
}

const samePages = (site: RenderedSite | null, current: readonly SiteRevPage[]) =>
  !!site && site.docs.length === current.length && site.docs.every((d, i) => d.file === current[i]!.file && d.html === current[i]!.html);

/** Where an element's source sits: a fragment of the spec and its offsets. */
interface Located {
  frag: FragmentSlot;
  pi: number;
  src: ElementSource;
}

/** Find a stash id on page `pi` of a drawn site: its fragment and source, refusing wrappers and repaired parses. */
function locate(site: RenderedSite, pi: number, stashId: string): Located {
  for (const [frag, f] of site.fragments[pi]!) {
    if (!f.ids.includes(stashId)) continue;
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
  // Insert before the start tag's ">" (after a "/" of a self-closing tag the attribute still parses).
  const end = at.src.startTagEnd - 1;
  return { key: `${frag}@${at.src.start}#${name}`, frag, start: end, end, text: `${/\s/.test(source[end - 1] ?? "") ? "" : " "}${attr}` };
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
    let html = fragSource(out, frag);
    let floor = Infinity;
    for (const e of list.sort((a, b) => b.start - a.start || b.end - a.end)) {
      if (e.end > floor) throw new SiteWriteError("two changes overlap in one element; send them separately", "bad_value");
      html = html.slice(0, e.start) + e.text + html.slice(e.end);
      floor = e.start;
    }
    if (frag === "header" || frag === "footer") out[frag] = { html };
    else {
      const [pi, si] = frag.split(":").map(Number);
      out.pages[pi!]!.sections[si!]!.html = html;
    }
  }
  return out;
}

const NEVER_TEXT = new Set(["html", "head", "body", "main", "img", "video", "source", "br", "hr", "picture"]);

/** One edit_site op as a source edit, with the checks the old in-page path made. */
function editToSource(site: RenderedSite, current: readonly SiteRevPage[], spec: SiteSpec, edit: SiteEdit, pages: ReadonlySet<string>): SourceEdit {
  const pi = current.findIndex((p) => p.path === edit.page);
  if (pi < 0) throw new SiteWriteError(`no page ${edit.page}`, "bad_page");
  const el = findByStashId(current[pi]!.html, edit.stashId);
  if (!el) throw new SiteWriteError(`no element ${edit.stashId} on page ${edit.page}`, "not_found");
  const at = locate(site, pi, edit.stashId);
  if (edit.op === "text") {
    if (NEVER_TEXT.has(el.tagName)) throw new SiteWriteError(`<${el.tagName}> holds no text`, "not_text");
    if (elementText(el) === null) throw new SiteWriteError(`${edit.stashId} has nested elements; select one of them to edit its text`, "not_text");
    if (/[\u0000\r]/.test(edit.text)) throw new SiteWriteError("text has control characters", "bad_value");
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
function liftLegacy(spec: SiteSpec, current: readonly SiteRevPage[], base: Pick<RenderEnv, "pages" | "scroll" | "canvas">, stored: SiteBindings | null): { spec: SiteSpec; bindings: SiteBindings; lifted: number } {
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

const TAGS = /<([a-z][a-z0-9]*) data-stash-id="([^"]+)"/g;
const tagIds = (html: string) => [...html.matchAll(TAGS)].map((m) => `${m[1]}#${m[2]}`).join(",");

/**
 * The base rev, verified (or lifted, then verified), drawn with its current ids. An older canvas-source rev named its
 * wrappers the canvas way and stored no anchors, so when the plain naming does not draw its pages, the canvas naming
 * is tried; the write then stores every anchor, so later writes need neither.
 */
function prepareBase(input: SiteWriteInput, envBase: Pick<RenderEnv, "pages" | "scroll">) {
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

function prepareBaseAs(input: SiteWriteInput, envBase: Pick<RenderEnv, "pages" | "scroll" | "canvas">) {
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

const stableJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : x));

/** The whole spec must parse as a stored spec (fix batch, BLOCK 1), or the write is refused as invalid_spec. */
function checkStoredSpec(spec: SiteSpec): void {
  const parsed = SiteStoredSpecSchema.safeParse(spec);
  if (parsed.success) return;
  const issue = parsed.error.issues[0]!;
  throw new SiteWriteError(`the change would make the stored description invalid (${issue.path.join(".")}: ${issue.message}); make it shorter`, "invalid_spec");
}

/** Resolve, apply, redraw, check, write (decisions 7 to 11). Nothing is written to outDir before every check passes. */
export async function writeSiteChange(input: SiteWriteInput): Promise<SiteWriteResult> {
  const max = input.maxBytes ?? SITE_BUILD_MAX_BYTES;
  const scroll = input.spec?.mode === "scroll";
  const pages = new Set(input.current.map((p) => p.path));
  const base = prepareBase(input, { pages, scroll });
  const envBase = { pages, scroll, canvas: base.canvas };

  // Every address is resolved before any is applied (decision 9).
  const edits: SourceEdit[] = [];
  const replaced = new Map<string, { html: string; name: string }>();
  for (const op of input.ops) {
    if (op.op !== "section") {
      edits.push(editToSource(base.site, input.current, base.spec, op, pages));
      continue;
    }
    const holders = base.spec.pages.flatMap((p, pi) => p.sections.flatMap((s, si) => (s.key === op.key ? [`${pi}:${si}`] : [])));
    if (holders.length > 1) {
      const paths = [...new Set(holders.map((h) => base.spec.pages[Number(h.split(":")[0])]!.path))].map((p) => `"${p}"`).join(", ");
      throw new SiteWriteError(`key "${op.key}" is used by ${holders.length} sections (pages ${paths}); rebuild the whole site to give each section its own key`, "duplicate_key");
    }
    if (!holders.length) throw new SiteWriteError(`no section ${op.key} in this site; build the whole site with it first`, "no_section");
    const [pi, si] = holders[0]!.split(":").map(Number);
    replaced.set(holders[0]!, { html: op.html, name: op.name ?? base.spec.pages[pi!]!.sections[si!]!.name });
  }
  let spec = applySourceEdits(base.spec, edits);
  for (const [at, r] of replaced) {
    const [pi, si] = at.split(":").map(Number);
    const sec = spec.pages[pi!]!.sections[si!]!;
    spec.pages[pi!]!.sections[si!] = { ...sec, html: r.html, name: r.name };
  }
  if (stableJson(spec) === stableJson(base.spec)) return { unchanged: true };
  // The limits are checked before the scrub prepass, so a refused change encodes nothing (verify N4); the check
  // runs again on the final spec below, once the drawn anchors are in it.
  checkStoredSpec(spec);

  // Media: bound refs keep their files; only refs of the new spec that are not bound are resolved (decision 5).
  const allowed = new Set(specMediaRefs(spec).map((r) => `${r.itemId}#${r.part ?? ""}`));
  const resolveNew: SiteBuildInput["resolveMedia"] = (ref, slot) => (allowed.has(`${ref.itemId}#${ref.part ?? ""}`) ? input.resolveMedia(ref, slot) : null);
  let resolveMedia = resolveNew;
  if (scroll && input.encodeScrub) {
    const scrub = new Map<string, { video: string; poster: string }>();
    // New scrub videos of replaced sections, and bound ones anywhere whose file is gone and that the caller authorized
    // again: both get the scrub encode and frame-0 poster (WARN 6).
    const bindingInput = { bindings: base.bindings, mediaDir: input.mediaDir, rebind: input.rebind };
    for (const [pi, page] of spec.pages.entries())
      for (const [si, sec] of page.sections.entries())
        for (const ref of scrubVideoRefs(sec.html)) {
          const k = `${ref.itemId}#${ref.part ?? ""}`;
          const bound = base.bindings.media[mediaBindingKey(ref, "any")] !== undefined;
          if (scrub.has(k) || (!bound && !replaced.has(`${pi}:${si}`)) || boundElsewhere(bindingInput, ref, "any")) continue;
          const found = resolveNew(ref, "any");
          if (!found || !/\.(mp4|webm|mov|m4v)$/i.test(found.file)) continue;
          const encoded = await input.encodeScrub(found.file);
          if (encoded) scrub.set(k, encoded);
        }
    if (scrub.size) {
      resolveMedia = (ref, slot) => {
        const hit = scrub.get(`${ref.itemId}#${ref.part ?? ""}`);
        const file = hit ? (slot === "image" ? hit.poster : hit.video) : undefined;
        return file ? { file, bytes: statSync(file).size } : resolveNew(ref, slot);
      };
    }
  }
  mkdirSync(input.mediaDir, { recursive: true });
  const sink = siteMediaSink({ resolveMedia, mediaDir: input.mediaDir, maxBytes: max, bindings: base.bindings, newMediaDir: input.newMediaDir, rebind: input.rebind, refuseOverCap: true });
  // A replaced section takes new ids past the page's highest one; every other element keeps its id (decision 7).
  const fresh = input.current.map((p, pi) => ({ next: idAllocator(pi, maxStashCounter(p.html, pi) + 1) }));
  const touchedText = new Set(edits.map((e) => e.frag));
  let next: RenderedSite | null;
  try {
    next = drawWithCurrentIds(spec, input.current, { ...envBase, media: sink.media }, (pi, slot) => (typeof slot === "number" && replaced.has(`${pi}:${slot}`) ? fresh[pi] : undefined));
  } catch (e) {
    if (e instanceof FragmentIdsMismatch) next = null;
    else throw e;
  }
  if (!next) throw new SiteWriteError("the change would add or remove elements; replace the section instead", "structure");

  // Checks (decision 7).
  for (let pi = 0; pi < spec.pages.length; pi++) {
    const before = base.site.fragments[pi]!;
    const after = next.fragments[pi]!;
    // Collisions come from the parsed ids before the dedupe, uncapped, never from the human warnings (fix batch, BLOCK 2):
    // an id used more often than on the base page is refused, also where a duplicate already existed.
    const was = fragmentIdCounts(before);
    for (const [id, n] of fragmentIdCounts(after))
      if (n > 1 && n > (was.get(id) ?? 0)) throw new SiteWriteError(`id "${id}" is already used on page "${spec.pages[pi]!.path}"; choose another anchor id`, "collision");
    for (const slot of pageSlots(spec, pi)) {
      const k = fragKey(pi, slot);
      const b = before.get(slot)!;
      const a = after.get(slot)!;
      if (typeof slot === "number" && replaced.has(k)) continue;
      // A text, href or alt change may not hide or reveal an element (node and depth cuts included).
      if (touchedText.has(k)) {
        if (tagIds(a.html) !== tagIds(b.html)) throw new SiteWriteError("the change would add or remove elements; replace the section instead", "structure");
        continue;
      }
      if (a.html !== b.html) throw new SiteWriteError("the change would alter other sections of the page; rebuild the whole site", "structure");
      // Checked again on the final pages, deduped base against deduped candidate: the dedupe may not change an
      // untouched fragment either way (fix batch, BLOCK 2; verify N1).
      if (next.finals[pi]!.get(slot) !== base.site.finals[pi]!.get(slot)) throw new SiteWriteError("the change would alter other sections of the page; rebuild the whole site", "structure");
    }
    const ids = [...next.docs[pi]!.html.matchAll(/data-stash-id="([^"]+)"/g)].map((m) => m[1]!);
    if (new Set(ids).size !== ids.length) throw new SiteWriteError("the change would give two elements one id", "structure");
  }
  if (next.docs.every((d, i) => d.html === input.current[i]!.html)) return { unchanged: true };

  // Each wrapped section keeps the anchor it was drawn with (decision 3), also on a rev that stored none before.
  spec = { ...spec, pages: spec.pages.map((p, pi) => ({ ...p, sections: p.sections.map((sec, si) => { const a = next!.fragments[pi]!.get(si)!.anchor; return a && !sec.anchor ? { ...sec, anchor: a } : sec; }) })) };
  // The whole resulting spec must parse as a stored spec before any file is written (fix batch, BLOCK 1): an edit or
  // a section may push a fragment past its limit, and a rev may never store a spec that no longer parses.
  checkStoredSpec(spec);
  mkdirSync(input.outDir, { recursive: true });
  const sources = sink.sources;
  const warnings = [...next.warnings];
  const done = await finishSite({ ...input, spec, bindings: base.bindings }, next.classes, next.docs, sink.bytes(), warnings, sources);
  return {
    unchanged: false,
    spec,
    bindings: { media: sink.bound, fonts: done.fonts },
    pages: next.docs.map((d) => ({ path: d.path, title: d.title, file: d.file })),
    bytes: done.bytes,
    warnings,
    sources: [...sources.values()],
    lifted: base.lifted,
  };
}
