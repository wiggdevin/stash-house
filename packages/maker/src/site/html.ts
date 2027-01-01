import { parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { SITE_CLASS_TOKEN_MAX } from "@stash/schema";
import { attrVal, elementsInOrder, escAttr, escText, isEl, kids, type HtmlElement, type HtmlNode } from "./nodes";
import { SCROLL_BODY_TAGS, SCROLL_HEAD_TAGS } from "./scroll";
export { safeSiteHref as safeHref } from "@stash/schema";
export * from "./nodes";

export const stashIdOf = (el: HtmlElement) => attrVal(el, "data-stash-id");
export const pageFile = (path: string): string => `${path}.html`;

export function elementRecords(html: string): Map<string, { el: HtmlElement; parent: string | null }> {
  const out = new Map<string, { el: HtmlElement; parent: string | null }>();
  const walk = (n: HtmlNode, parent: string | null) => {
    const id = isEl(n) ? stashIdOf(n) : undefined;
    if (id && isEl(n)) out.set(id, { el: n, parent });
    kids(n).forEach((c) => walk(c, id ?? parent));
  };
  walk(parse(html) as unknown as HtmlNode, null);
  return out;
}
export const idsUnder = (el: HtmlElement): string[] => elementsInOrder(el).flatMap((n) => { const id = stashIdOf(n); return id ? [id] : []; });
export const findByStashId = (source: string, stashId: string): HtmlElement | null =>
  elementsInOrder(parse(source, { sourceCodeLocationInfo: true }) as unknown as HtmlNode).find((el) => stashIdOf(el) === stashId) ?? null;
export const ownRuns = (el: HtmlElement) => el.childNodes.filter((c): c is DefaultTreeAdapterMap["textNode"] => c.nodeName === "#text" && "value" in c && !!c.value.trim());
export const elementText = (el: HtmlElement): string | null => el.childNodes.some(isEl) ? null : el.childNodes.map((c) => (c.nodeName === "#text" ? (c as DefaultTreeAdapterMap["textNode"]).value : "")).join("");

const CLASS_CHARS = /^[A-Za-z0-9_\-:/.[\]#%(),!*&>+~=@']+$/, CLASS_FORBIDDEN = /url\(|image\(|image-set|src\(|\/\/|@import|expression|\\/i;
const classSafe = (token: string) => CLASS_CHARS.test(token) && !CLASS_FORBIDDEN.test(token);
export const safeClassToken = (token: string): boolean => token.length <= SITE_CLASS_TOKEN_MAX && classSafe(token);
const shown = (token: string) => token.replace(/[^\w\-:[\]().,%#/]/g, "").slice(0, 60);
const tooLong = (token: string) => `a class name of ${token.length} characters, over the limit of ${SITE_CLASS_TOKEN_MAX}: ${shown(token)}… Give parts of its value their own names on the same element, such as [--part:…], and use var(--part)`;
const unsafe = (example: string) => `unsafe class names${example && `, such as ${example}`}`;
/** Why a class is refused, in words its writer can act on; null for one that may stay. */
export const classRefusal = (token: string): string | null => safeClassToken(token) ? null : classSafe(token) ? tooLong(token) : unsafe(shown(token));
/** The classes that may stay, once each, and one reason per kind of refusal. A repeat goes without a word. */
export function safeClassTokens(value: string, max = 120): { kept: string[]; refused: string[] } {
  const kept: string[] = [], over = new Set<string>(), refused: string[] = [];
  let long: string | undefined, bad: string | undefined;
  for (const t of value.split(/\s+/)) if (t && !kept.includes(t)) {
    if (!safeClassToken(t)) { if (classSafe(t)) long ??= t; else bad ||= shown(t); }
    else if (kept.length < max) kept.push(t);
    else over.add(t);
  }
  if (long !== undefined) refused.push(tooLong(long));
  if (bad !== undefined) refused.push(unsafe(bad));
  if (over.size) refused.push(`${over.size} class names: one element holds at most ${max}`);
  return { kept, refused };
}
export function idAllocator(pageIndex: number, start = 0): () => string {
  let n = start;
  const page = pageIndex.toString(36);
  return () => `s${page}${(n++).toString(36).padStart(3, "0")}`;
}
export function pageDocument(p: { lang: string; siteTitle: string; pageTitle: string; body: string; scroll?: boolean; header?: string; footer?: string }): string {
  const title = p.pageTitle === p.siteTitle ? p.siteTitle : `${p.pageTitle} | ${p.siteTitle}`;
  return `<!doctype html>\n<html lang="${escAttr(p.lang)}">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="generator" content="Stash House site maker">\n<title>${escText(title)}</title>\n${p.scroll ? `${SCROLL_HEAD_TAGS}\n` : ""}<link rel="stylesheet" href="styles.css">\n</head>\n<body>\n${p.header ? `${p.header}\n` : ""}<main>\n${p.body}\n</main>\n${p.footer ? `${p.footer}\n` : ""}${p.scroll ? `${SCROLL_BODY_TAGS}\n` : ""}</body>\n</html>\n`;
}
const PH_ATTRS = new Set(["alt", "title", "aria-label"]), PH_SKIP = new Set(["script", "style", "noscript", "template"]);
const PH_PATTERNS = [/\[[^[\]\n]{2,60}\]/gu, /\{\{[^{}\n]{1,60}\}\}/g, /lorem ipsum/gi];
function placeholderAllHits(html: string): string[] {
  const out: string[] = [];
  const scan = (s: string) => {
    const found: { at: number; text: string }[] = [];
    for (const re of PH_PATTERNS) for (const m of s.matchAll(re)) if (re !== PH_PATTERNS[0] || /\p{L}/u.test(m[0])) found.push({ at: m.index, text: m[0] });
    found.sort((a, b) => a.at - b.at).forEach((f) => out.push(f.text));
  };
  const walk = (nodes: readonly HtmlNode[]) => {
    for (const n of nodes) {
      if (n.nodeName === "#text") scan((n as { value: string }).value);
      if (!isEl(n) || PH_SKIP.has(n.tagName)) continue;
      for (const a of n.attrs) if (PH_ATTRS.has(a.name)) scan(a.value);
      walk(n.childNodes);
    }
  };
  walk((/^\s*(?:<!doctype|<html)/i.test(html) ? parse(html) : parseFragment(html)).childNodes);
  return out;
}
const shownHits = (hits: readonly string[]): string[] => hits.slice(0, 20).map((h) => Array.from(h).slice(0, 40).join(""));
export const placeholderHits = (html: string): string[] => shownHits(placeholderAllHits(html));
export function newPlaceholderHits(html: string, base: string | null): { count: number; samples: string[] } {
  const left = new Map<string, number>();
  if (base !== null) for (const h of placeholderAllHits(base)) left.set(h, (left.get(h) ?? 0) + 1);
  const fresh = placeholderAllHits(html).filter((h) => { const n = left.get(h) ?? 0; if (n > 0) left.set(h, n - 1); return n === 0; });
  return { count: fresh.length, samples: shownHits(fresh) };
}
