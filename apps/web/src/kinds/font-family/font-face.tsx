"use client";
import { useScopedPath } from "@/lib/auth/scoped-tags";
import { mediaUrl, type FontFamilyItem } from "@stash/schema";

const FORMAT: Record<string, string> = { ttf: "truetype", otf: "opentype", woff: "woff", woff2: "woff2" };
const WEIGHTS: [RegExp, number][] = [
  [/hairline|thin/i, 100], [/extra\s*light|ultra\s*light/i, 200], [/semi\s*bold|demi\s*bold/i, 600],
  [/extra\s*bold|ultra\s*bold/i, 800], [/light/i, 300], [/medium/i, 500], [/black|heavy/i, 900], [/bold/i, 700],
];

const staticWeight = (label: string) => WEIGHTS.find(([re]) => re.test(label))?.[1] ?? 400;
const fontFamilyName = (id: string) => `stash-font-${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
const cssUrl = (url: string) => url.replace(/["'\\\n\r<>]/g, (c) => encodeURIComponent(c));

export function FontFaces({ item }: { item: FontFamilyItem }) {
  const path = useScopedPath();
  const family = fontFamilyName(item.id);
  const wght = item.payload.axes.find((a) => a.tag === "wght");
  const css = item.payload.files.map((f) => {
    const weight = f.variable ? (wght ? `${Number(wght.min) || 1} ${Number(wght.max) || 1000}` : "1 1000") : String(staticWeight(f.label));
    return `@font-face{font-family:"${family}";src:url("${cssUrl(path(mediaUrl(f.media))!)}") format("${FORMAT[f.format] ?? "truetype"}");font-weight:${weight};font-style:${f.style === "italic" ? "italic" : "normal"};font-display:swap;}`;
  }).join("\n");
  return css ? <style data-testid="font-face" data-family={family}>{css}</style> : null;
}

export function fontStack(item: FontFamilyItem): string {
  const fallback = (item.payload.cssFamily ?? item.payload.family).replace(/["\\;{}]/g, "");
  return item.payload.files.length > 0 ? `"${fontFamilyName(item.id)}", "${fallback}", sans-serif` : `"${fallback}", sans-serif`;
}
