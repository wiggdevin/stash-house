import { FRAME_NO_FILL, mediaUrl, type FontFamilyItem, type FrameNode, type LayerNode, type MediaRef, type NativeNode } from "@stash/schema";
import { cssFamily, fontFamilyFor, layerSrc, nodeCss, posedNodeCss, type Css } from "@/maker/node-css";

const INTER_FONT_URLS = ["/export/font/inter-latin.woff2", "/export/font/inter-latin-ext.woff2"] as const;
export const FRAME_PAGE_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; font-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const UNITLESS = new Set(["opacity", "fontWeight", "lineHeight", "zIndex"]);
const FORMAT: Record<string, string> = { ttf: "truetype", otf: "opentype", woff: "woff", woff2: "woff2" };
const WEIGHTS: [RegExp, number][] = [[/hairline|thin/i, 100], [/extra\s*light|ultra\s*light/i, 200], [/semi\s*bold|demi\s*bold/i, 600], [/extra\s*bold|ultra\s*bold/i, 800], [/light/i, 300], [/medium/i, 500], [/black|heavy/i, 900], [/bold/i, 700]];

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export const cssUrl = (url: string) => url.replace(/["'\\\n\r<>()\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
export const styleAttr = (css: Css) => Object.entries(css).map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:${(typeof v === "number" && !UNITLESS.has(k) ? `${v}px` : String(v)).replace(/[;{}<>\\]/g, "")}`).join(";");
export const familyOf = (fontFamily: string): string | null => /^"([^"]+)"/.exec(cssFamily(fontFamily))?.[1] ?? null;

export function fontFaceRules(family: string, item: FontFamilyItem): string {
  const wght = item.payload.axes.find((a) => a.tag === "wght");
  return item.payload.files.map((f) => {
    const weight = f.variable ? (wght ? `${Number(wght.min) || 1} ${Number(wght.max) || 1000}` : "1 1000") : String(WEIGHTS.find(([re]) => re.test(f.label))?.[1] ?? 400);
    return `@font-face{font-family:"${family}";src:url("${cssUrl(mediaUrl(f.media))}") format("${FORMAT[f.format] ?? "truetype"}");font-weight:${weight};font-style:${f.style === "italic" ? "italic" : "normal"};font-display:block;}`;
  }).join("\n");
}

export interface FramePageInput { frame: FrameNode; children: readonly NativeNode[]; fonts: ReadonlyMap<string, FontFamilyItem>; posterOf?: (layer: LayerNode) => MediaRef | null; t?: number; }

function layerHtml(n: LayerNode, posterOf: FramePageInput["posterOf"]): string {
  const fit = `width:100%;height:100%;display:block;object-fit:${n.fit}`;
  if (n.mediaKind === "video") {
    const poster = posterOf?.(n) ?? null;
    return poster ? `<img alt="" src="${escapeHtml(mediaUrl(poster))}" style="${fit}">` : `<video muted playsinline preload="auto" src="${escapeHtml(layerSrc(n))}#t=0.1" style="${fit}"></video>`;
  }
  return `<img alt="" src="${escapeHtml(layerSrc(n))}" style="${fit}">`;
}

function nodeHtml(frame: FrameNode, n: NativeNode, posterOf: FramePageInput["posterOf"], t: number | undefined): string {
  const posed = t !== undefined && n.anim?.length ? posedNodeCss(frame, n, t) : null;
  const attrs = `data-node="${escapeHtml(n.id)}" style="${escapeHtml(styleAttr(posed ? posed.inner : nodeCss(frame, n).css))}"`;
  const inner = n.type === "text" ? `<div ${attrs}>${escapeHtml(n.text)}</div>` : n.type === "layer" ? `<div ${attrs}>${layerHtml(n, posterOf)}</div>` : `<div ${attrs}></div>`;
  return posed ? `<div data-pose="${escapeHtml(n.id)}" style="${escapeHtml(styleAttr(posed.wrapper))}">${inner}</div>` : inner;
}

const cleanBg = (bg: string | null | undefined) => (bg ?? FRAME_NO_FILL).replace(/[^#0-9a-fA-F]/g, "");

export function frameBody({ frame, children, posterOf, t }: Omit<FramePageInput, "fonts">): string {
  const box = `position:relative;width:${Math.round(frame.width)}px;height:${Math.round(frame.height)}px;overflow:hidden;background:${cleanBg(frame.background)};font-family:"Inter Variable",system-ui,sans-serif`;
  return [`<div data-frame="${escapeHtml(frame.id)}" style="${escapeHtml(box)}">`, ...children.map((n) => nodeHtml(frame, n, posterOf, t)), "</div>"].join("\n");
}

export function frameFontCss(children: readonly NativeNode[], fonts: FramePageInput["fonts"]): string {
  const faces = new Map<string, string>();
  for (const n of children) {
    if (n.type !== "text" || !n.fontItemId) continue;
    const item = fonts.get(n.fontItemId), family = fontFamilyFor(n.fontItemId);
    if (item && !faces.has(family)) faces.set(family, fontFaceRules(family, item));
  }
  return `${INTER_FONT_URLS.map((u) => `@font-face{font-family:"Inter Variable";src:url("${u}") format("woff2");font-weight:100 900;font-style:normal;font-display:block;}`).join("\n")}\n${[...faces.values()].join("\n")}`;
}

export const frameHtml = (input: FramePageInput): string =>
  `<!doctype html>\n<html lang="en"><head><meta charset="utf-8">\n<title>${escapeHtml(input.frame.name)}</title>\n<style>${frameFontCss(input.children, input.fonts)}\nhtml,body{margin:0;padding:0;background:${cleanBg(input.frame.background)};-webkit-font-smoothing:antialiased}</style>\n</head><body>\n${frameBody(input)}\n</body></html>`;
