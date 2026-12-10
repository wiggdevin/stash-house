/**
 * S4a-1 decision 2: placeholder text in built site HTML ([Brand name], {{name}}, lorem ipsum). Text nodes and the
 * alt, title and aria-label values are scanned; class, href, src and the text of script and style never are (so
 * `w-[320px]` or a CSS selector never matches). A warning source only: nothing is refused for a hit.
 */
import { parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";

type Node = DefaultTreeAdapterMap["node"];

const HITS_MAX = 20;
const HIT_MAX = 40;
const SCANNED_ATTRS = new Set(["alt", "title", "aria-label"]);
const SKIPPED = new Set(["script", "style", "noscript", "template"]);
const PATTERNS = [/\[[^[\]\n]{2,60}\]/gu, /\{\{[^{}\n]{1,60}\}\}/g, /lorem ipsum/gi];
const LETTER = /\p{L}/u;

function scan(s: string, out: string[]): void {
  const found: { at: number; text: string }[] = [];
  for (const re of PATTERNS) for (const m of s.matchAll(re)) if (re !== PATTERNS[0] || LETTER.test(m[0])) found.push({ at: m.index, text: m[0] });
  for (const f of found.sort((a, b) => a.at - b.at)) out.push(f.text);
}

/** Every full placeholder match in `html` (a fragment or a whole page), in document order. */
function allHits(html: string): string[] {
  const out: string[] = [];
  const root = /^\s*(?:<!doctype|<html)/i.test(html) ? parse(html) : parseFragment(html);
  const walk = (nodes: readonly Node[]) => {
    for (const n of nodes) {
      if (n.nodeName === "#text") scan((n as { value: string }).value, out);
      if (!("tagName" in n)) continue;
      if (SKIPPED.has(n.tagName)) continue;
      for (const a of n.attrs) if (SCANNED_ATTRS.has(a.name)) scan(a.value, out);
      walk(n.childNodes);
    }
  };
  walk(root.childNodes);
  return out;
}

const shown = (hits: readonly string[]): string[] => hits.slice(0, HITS_MAX).map((h) => Array.from(h).slice(0, HIT_MAX).join(""));

/** The placeholder runs in `html`, in document order: at most 20, each cut to 40 characters. */
export function placeholderHits(html: string): string[] {
  return shown(allHits(html));
}

/**
 * The placeholder runs `html` shows that `base` did not, compared on the full text and counted per text (a second
 * copy of an old run is new). `count` is every new run; `samples` the first 20, each cut to 40 characters.
 */
export function newPlaceholderHits(html: string, base: string | null): { count: number; samples: string[] } {
  const left = new Map<string, number>();
  if (base !== null) for (const h of allHits(base)) left.set(h, (left.get(h) ?? 0) + 1);
  const fresh = allHits(html).filter((h) => {
    const n = left.get(h) ?? 0;
    if (n > 0) left.set(h, n - 1);
    return n === 0;
  });
  return { count: fresh.length, samples: shown(fresh) };
}
