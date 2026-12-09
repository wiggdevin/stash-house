"use client";
/**
 * @font-face from the packet font files. URLs come only from mediaUrl(); the family name is built from the
 * item id, never from packet strings, so no data reaches the CSS unescaped.
 */
import { useScopedPath } from "@/lib/auth/scoped-tags";
import { mediaUrl } from "@stash/schema";
import type { FontFamilyItem } from "@stash/schema";

const FORMAT: Record<string, string> = { ttf: "truetype", otf: "opentype", woff: "woff", woff2: "woff2" };

const WEIGHT_WORDS: [RegExp, number][] = [
  [/hairline|thin/i, 100],
  [/extra\s*light|ultra\s*light/i, 200],
  [/semi\s*bold|demi\s*bold/i, 600],
  [/extra\s*bold|ultra\s*bold/i, 800],
  [/light/i, 300],
  [/medium/i, 500],
  [/black|heavy/i, 900],
  [/bold/i, 700],
];

function staticWeight(label: string): number {
  for (const [re, w] of WEIGHT_WORDS) if (re.test(label)) return w;
  return 400;
}

/** CSS-safe family name for an item. */
export function fontFamilyName(itemId: string): string {
  return `stash-font-${itemId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

function cssUrl(url: string): string {
  // Quotes, backslashes, newlines and angle brackets are percent-encoded so a path cannot close the
  // url(), the rule, or the <style> element.
  return url.replace(/["'\\\n\r<>]/g, (c) => encodeURIComponent(c));
}

export function fontFaceCss(item: FontFamilyItem, path: (url: string)=>string = url=>url): string {
  const family = fontFamilyName(item.id);
  const wght = item.payload.axes.find((a) => a.tag === "wght");
  return item.payload.files
    .map((f) => {
      const weight = f.variable ? (wght ? `${Number(wght.min) || 1} ${Number(wght.max) || 1000}` : "1 1000") : String(staticWeight(f.label));
      return `@font-face{font-family:"${family}";src:url("${cssUrl(path(mediaUrl(f.media)))}") format("${FORMAT[f.format] ?? "truetype"}");font-weight:${weight};font-style:${f.style === "italic" ? "italic" : "normal"};font-display:swap;}`;
    })
    .join("\n");
}

/** Injects the @font-face rules. Renders nothing when the family has no files on disk. */
export function FontFaces({ item }: { item: FontFamilyItem }) {
  const path=useScopedPath();
  const css = fontFaceCss(item,url=>path(url)!);
  if (!css) return null;
  return <style data-testid="font-face" data-family={fontFamilyName(item.id)}>{css}</style>;
}

/** CSS font-family stack: the loaded family, then the packet's own css family name as a system fallback. */
export function fontStack(item: FontFamilyItem): string {
  const fallback = (item.payload.cssFamily ?? item.payload.family).replace(/["\\;{}]/g, "");
  return item.payload.files.length > 0 ? `"${fontFamilyName(item.id)}", "${fallback}", sans-serif` : `"${fallback}", sans-serif`;
}
