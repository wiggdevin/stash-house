import { parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";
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

const CLASS_TOKEN = /^[A-Za-z0-9_\-:/.[\]#%(),!*&>+~=@']{1,160}$/, CLASS_FORBIDDEN = /url\(|image\(|image-set|src\(|\/\/|@import|expression|\\/i;
export const safeClassToken = (token: string): boolean => CLASS_TOKEN.test(token) && !CLASS_FORBIDDEN.test(token);
export function safeClassTokens(value: string, max = 120): { kept: string[]; dropped: number; first?: string } {
  const kept: string[] = [];
  let dropped = 0, first: string | undefined;
  for (const t of value.split(/\s+/)) if (t) { if (kept.length < max && safeClassToken(t) && !kept.includes(t)) kept.push(t); else { dropped++; if (!safeClassToken(t)) first ??= t.replace(/[^\w\-:[\]().,%#/]/g, "").slice(0, 60); } }
  return { kept, dropped, ...(first ? { first } : {}) };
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
