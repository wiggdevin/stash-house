import { parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { SCROLL_BODY_TAGS, SCROLL_HEAD_TAGS } from "./scroll";
export { safeSiteHref as safeHref } from "@stash/schema";

export type HtmlNode = DefaultTreeAdapterMap["node"];
export type HtmlElement = DefaultTreeAdapterMap["element"];
export const isEl = (n: HtmlNode): n is HtmlElement => "tagName" in n;
export const kids = (n: HtmlNode): HtmlNode[] => ("childNodes" in n ? (n.childNodes as HtmlNode[]) : []);
export const attrVal = (el: HtmlElement, name: string): string | undefined => el.attrs.find((a) => a.name === name)?.value;
export const stashIdOf = (el: HtmlElement) => attrVal(el, "data-stash-id");
export const escText = (s: string): string => s.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
export const escAttr = (s: string): string => s.replace(/[&<>"]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"));
export const pageFile = (path: string): string => `${path}.html`;

export function elementsInOrder(root: HtmlNode, includeTemplates = false): HtmlElement[] {
  const out: HtmlElement[] = [], stack: HtmlNode[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (isEl(n)) out.push(n);
    const ch = isEl(n) && n.tagName === "template" && !includeTemplates ? [] : kids(n);
    if (includeTemplates && "content" in n && n.content) stack.push(n.content as HtmlNode);
    for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i]!);
  }
  return out;
}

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
export const ownRuns = (el: HtmlElement) =>
  el.childNodes.filter((c): c is DefaultTreeAdapterMap["textNode"] => c.nodeName === "#text" && "value" in c && !!c.value.trim());
export const elementText = (el: HtmlElement): string | null =>
  el.childNodes.some(isEl) ? null : el.childNodes.map((c) => (c.nodeName === "#text" ? (c as DefaultTreeAdapterMap["textNode"]).value : "")).join("");

const CLASS_TOKEN = /^[A-Za-z0-9_\-:/.[\]#%(),!*&>+~=@']{1,160}$/;
const CLASS_FORBIDDEN = /url\(|image\(|image-set|src\(|\/\/|@import|expression|\\/i;
export const safeClassToken = (token: string): boolean => CLASS_TOKEN.test(token) && !CLASS_FORBIDDEN.test(token);

export function safeClassTokens(value: string, max = 120): { kept: string[]; dropped: number } {
  const kept: string[] = [];
  let dropped = 0;
  for (const t of value.split(/\s+/)) {
    if (!t) continue;
    if (kept.length < max && safeClassToken(t) && !kept.includes(t)) kept.push(t); else dropped++;
  }
  return { kept, dropped };
}

export function idAllocator(pageIndex: number, start = 0): () => string {
  let n = start;
  const page = pageIndex.toString(36);
  return () => `s${page}${(n++).toString(36).padStart(3, "0")}`;
}

export function pageDocument(p: { lang: string; siteTitle: string; pageTitle: string; body: string; scroll?: boolean; header?: string; footer?: string }): string {
  const title = p.pageTitle === p.siteTitle ? p.siteTitle : `${p.pageTitle} | ${p.siteTitle}`;
  return `<!doctype html>
<html lang="${escAttr(p.lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Stash House site maker">
<title>${escText(title)}</title>
${p.scroll ? `${SCROLL_HEAD_TAGS}\n` : ""}<link rel="stylesheet" href="styles.css">
</head>
<body>
${p.header ? `${p.header}\n` : ""}<main>
${p.body}
</main>
${p.footer ? `${p.footer}\n` : ""}${p.scroll ? `${SCROLL_BODY_TAGS}\n` : ""}</body>
</html>
`;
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
