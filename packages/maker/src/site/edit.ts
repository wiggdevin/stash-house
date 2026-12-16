/**
 * Site edits by `data-stash-id` (Maker-D). Each edit changes exactly one source range of the built page, found with
 * parse5 source locations: a text edit replaces the element's single text run, an attribute edit replaces (or
 * inserts) one attribute. Everything else in the file stays byte for byte.
 *
 * Idea credit: Onlook `apps/studio/src/main/artifacts/text-source.ts` (Apache-2.0, onlook-dev/onlook): map a live
 * element to the literal text range in the source and splice only that range. No code or icons are copied.
 */
import { parse, type DefaultTreeAdapterMap } from "parse5";
import type { SiteEdit } from "@stash/schema";
import { escAttr, escText, safeHref } from "./html";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

export class SiteEditError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "not_text" | "bad_value" | "bad_page",
  ) {
    super(message);
  }
}

const NEVER_TEXT = new Set(["html", "head", "body", "main", "img", "video", "source", "br", "hr", "picture"]);
const MAX_SOURCE = 4 * 1024 * 1024;
const isElement = (n: Node): n is Element => "tagName" in n;

export function findByStashId(source: string, stashId: string): Element | null {
  const doc = parse(source, { sourceCodeLocationInfo: true });
  const stack: Node[] = [doc];
  while (stack.length) {
    const n = stack.pop()!;
    if (isElement(n) && n.attrs.some((a) => a.name === "data-stash-id" && a.value === stashId)) return n;
    if ("childNodes" in n) stack.push(...n.childNodes);
  }
  return null;
}

/** Non-blank text nodes directly beside child elements, in document order. */
export function ownRuns(el: Element) {
  return el.childNodes.filter((c): c is DefaultTreeAdapterMap["textNode"] => c.nodeName === "#text" && "value" in c && !!c.value.trim());
}

/** Plain text of a leaf, or null when it has child elements. */
export function elementText(el: Element): string | null {
  if (el.childNodes.some(isElement)) return null;
  return el.childNodes.map((c) => (c.nodeName === "#text" ? (c as DefaultTreeAdapterMap["textNode"]).value : "")).join("");
}

const splice = (s: string, start: number, end: number, text: string) => s.slice(0, start) + text + s.slice(end);

/** Apply one edit; returns the new source (unchanged when the value is already there). */
export function applySiteEdit(source: string, edit: SiteEdit, pages: ReadonlySet<string>): string {
  if (source.length > MAX_SOURCE) throw new SiteEditError("page too large to edit", "bad_page");
  const el = findByStashId(source, edit.stashId);
  const loc = el?.sourceCodeLocation;
  if (!el || !loc?.startTag) throw new SiteEditError(`no element ${edit.stashId} on page ${edit.page}`, "not_found");
  if (edit.op === "text") {
    if (NEVER_TEXT.has(el.tagName) || !loc.endTag) throw new SiteEditError(`<${el.tagName}> holds no text`, "not_text");
    if (edit.run !== undefined) {
      const pos = ownRuns(el)[edit.run]?.sourceCodeLocation;
      if (!pos || elementText(el) !== null) throw new SiteEditError("choose a listed text run", "not_text");
      if (/[\u0000\r]/.test(edit.text)) throw new SiteEditError("text has control characters", "bad_value");
      return splice(source, pos.startOffset, pos.endOffset, escText(edit.text));
    }
    if (elementText(el) === null) throw new SiteEditError(`${edit.stashId} has nested elements; select one of them to edit its text`, "not_text");
    if (/[\u0000\r]/.test(edit.text)) throw new SiteEditError("text has control characters", "bad_value");
    return splice(source, loc.startTag.endOffset, loc.endTag.startOffset, escText(edit.text));
  }
  let value: string;
  if (edit.name === "href") {
    if (el.tagName !== "a") throw new SiteEditError("only links have an href", "bad_value");
    const href = safeHref(edit.value, pages);
    if (!href) throw new SiteEditError("links may go to a page of this site, an #anchor, mailto:, tel: or http(s)", "bad_value");
    value = href;
  } else {
    if (el.tagName !== "img") throw new SiteEditError("only images have alt text", "bad_value");
    if (/[\u0000\r]/.test(edit.value)) throw new SiteEditError("alt text has control characters", "bad_value");
    value = edit.value.slice(0, 500);
  }
  const out = setAttr(source, edit.stashId, edit.name, value);
  // An external link keeps rel="noopener noreferrer", as sanitizeFragment writes it (audit 2026-12-09 #139).
  if (edit.name === "href" && /^https?:/i.test(value)) return setAttr(out, edit.stashId, "rel", "noopener noreferrer");
  return out;
}

/** Set (or add) one attribute on the element with this stash id. */
function setAttr(source: string, stashId: string, name: string, value: string): string {
  const el = findByStashId(source, stashId);
  const loc = el?.sourceCodeLocation;
  if (!el || !loc?.startTag) throw new SiteEditError(`no element ${stashId}`, "not_found");
  const attr = ` ${name}="${escAttr(value)}"`;
  const at = loc.attrs?.[name];
  if (at) return splice(source, at.startOffset - (source[at.startOffset - 1] === " " ? 1 : 0), at.endOffset, attr);
  // Insert before the start tag's closing ">".
  const end = loc.startTag.endOffset - (source[loc.startTag.endOffset - 2] === "/" ? 2 : 1);
  return splice(source, end, end, attr);
}
