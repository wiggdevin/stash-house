/**
 * The static page headless Chromium screenshots for a frame export (`GET /export/frame/[canvasId]/[nodeId]`).
 * Pure: frame + children + resolved fonts in, one HTML string out. Every node is drawn through Maker-A's shared
 * `nodeCss` (apps/web/src/maker/node-css.ts) so the PNG matches the canvas. With `t` (a motion poster or render frame),
 * nodes that carry `anim` draw through `posedNodeCss` at that time; without it the page is the still frame. No scripts; the route sends a CSP that
 * allows only same-origin images, media and fonts plus the inline <style> this page carries.
 */
import { FRAME_NO_FILL } from "@stash/schema";
import { mediaUrl, type FontFamilyItem, type FrameNode, type LayerNode, type MediaRef, type NativeNode } from "@stash/schema";
import { cssFamily, fontFamilyFor, layerSrc, nodeCss, posedNodeCss, type Css } from "@/maker/node-css";

/** Where the export page loads Inter Variable (the app's own UI face) from. */
export const INTER_FONT_URLS = ["/export/font/inter-latin.woff2", "/export/font/inter-latin-ext.woff2"] as const;

/** A frame with no background colour exports on white (a JPG cannot be transparent; PNG matches it), as the canvas shows it. */
export const FRAME_DEFAULT_BACKGROUND = FRAME_NO_FILL;

export const FRAME_PAGE_CSP =
  "default-src 'none'; img-src 'self' data:; media-src 'self'; font-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const UNITLESS = new Set(["opacity", "fontWeight", "lineHeight", "zIndex"]);

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** A url() argument that cannot close the url, the rule or the <style> element. */
export function cssUrl(url: string): string {
  return url.replace(/["'\\\n\r<>()\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

/** CSS declarations as an inline style; values lose characters that could end a declaration or the attribute. */
export function styleAttr(css: Css): string {
  return Object.entries(css)
    .map(([k, v]) => {
      const prop = k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      const value = typeof v === "number" && !UNITLESS.has(k) ? `${v}px` : String(v);
      return `${prop}:${value.replace(/[;{}<>\\]/g, "")}`;
    })
    .join(";");
}

/** The first family name `cssFamily` produces: the name the @font-face rules must declare. */
export function familyOf(fontFamily: string): string | null {
  return /^"([^"]+)"/.exec(cssFamily(fontFamily))?.[1] ?? null;
}

const FORMAT: Record<string, string> = { ttf: "truetype", otf: "opentype", woff: "woff", woff2: "woff2" };
const WEIGHTS: [RegExp, number][] = [
  [/hairline|thin/i, 100],
  [/extra\s*light|ultra\s*light/i, 200],
  [/semi\s*bold|demi\s*bold/i, 600],
  [/extra\s*bold|ultra\s*bold/i, 800],
  [/light/i, 300],
  [/medium/i, 500],
  [/black|heavy/i, 900],
  [/bold/i, 700],
];
const staticWeight = (label: string) => WEIGHTS.find(([re]) => re.test(label))?.[1] ?? 400;

/** @font-face rules for one library font-family item under the family name a text node asks for. */
export function fontFaceRules(family: string, item: FontFamilyItem): string {
  const wght = item.payload.axes.find((a) => a.tag === "wght");
  return item.payload.files
    .map((f) => {
      const weight = f.variable ? (wght ? `${Number(wght.min) || 1} ${Number(wght.max) || 1000}` : "1 1000") : String(staticWeight(f.label));
      return `@font-face{font-family:"${family}";src:url("${cssUrl(mediaUrl(f.media))}") format("${FORMAT[f.format] ?? "truetype"}");font-weight:${weight};font-style:${f.style === "italic" ? "italic" : "normal"};font-display:block;}`;
    })
    .join("\n");
}

export interface FramePageInput {
  frame: FrameNode;
  children: readonly NativeNode[];
  /** Library font-family items by id (text nodes' fontItemId). */
  fonts: ReadonlyMap<string, FontFamilyItem>;
  /** A still for a video layer (the item's poster), when one exists. */
  posterOf?: (layer: LayerNode) => MediaRef | null;
  /** Seconds into a motion frame: nodes with `anim` take their pose at t. Unset: every node at rest. */
  t?: number;
}

function layerHtml(n: LayerNode, posterOf: FramePageInput["posterOf"]): string {
  const fit = `width:100%;height:100%;display:block;object-fit:${n.fit}`;
  if (n.mediaKind === "video") {
    const poster = posterOf?.(n) ?? null;
    if (poster) return `<img alt="" src="${escapeHtml(mediaUrl(poster))}" style="${fit}">`;
    return `<video muted playsinline preload="auto" src="${escapeHtml(layerSrc(n))}#t=0.1" style="${fit}"></video>`;
  }
  return `<img alt="" src="${escapeHtml(layerSrc(n))}" style="${fit}">`;
}

function nodeHtml(frame: FrameNode, n: NativeNode, posterOf: FramePageInput["posterOf"], t: number | undefined): string {
  const posed = t !== undefined && n.anim?.length ? posedNodeCss(frame, n, t) : null;
  const css = posed ? posed.inner : nodeCss(frame, n).css;
  const attrs = `data-node="${escapeHtml(n.id)}" style="${escapeHtml(styleAttr(css))}"`;
  const inner = n.type === "text" ? `<div ${attrs}>${escapeHtml(n.text)}</div>` : n.type === "layer" ? `<div ${attrs}>${layerHtml(n, posterOf)}</div>` : `<div ${attrs}></div>`;
  return posed ? `<div data-pose="${escapeHtml(n.id)}" style="${escapeHtml(styleAttr(posed.wrapper))}">${inner}</div>` : inner;
}

/**
 * The frame's own box and its nodes, without the page around it. The box carries its size and background inline, so a
 * sheet page can lay out several; fonts come from `frameFontCss`.
 */
export function frameBody({ frame, children, posterOf, t }: Omit<FramePageInput, "fonts">): string {
  const bg = (frame.background ?? FRAME_DEFAULT_BACKGROUND).replace(/[^#0-9a-fA-F]/g, "");
  const box = `position:relative;width:${Math.round(frame.width)}px;height:${Math.round(frame.height)}px;overflow:hidden;background:${bg};font-family:"Inter Variable",system-ui,sans-serif`;
  return [`<div data-frame="${escapeHtml(frame.id)}" style="${escapeHtml(box)}">`, ...children.map((n) => nodeHtml(frame, n, posterOf, t)), "</div>"].join("\n");
}

/** The @font-face rules a set of nodes needs: Inter Variable plus each library font under its stash-font-<id> family. */
export function frameFontCss(children: readonly NativeNode[], fonts: FramePageInput["fonts"]): string {
  const faces = new Map<string, string>();
  for (const n of children) {
    if (n.type !== "text" || !n.fontItemId) continue;
    // Declared under the same unique stash-font-<id> family nodeCss draws with, so two library fonts that share a
    // fontFamily name, or one named "Inter Variable", cannot override each other (audit 2026-12-09 #134).
    const item = fonts.get(n.fontItemId);
    const family = fontFamilyFor(n.fontItemId);
    if (item && !faces.has(family)) faces.set(family, fontFaceRules(family, item));
  }
  const inter = INTER_FONT_URLS.map(
    (u) => `@font-face{font-family:"Inter Variable";src:url("${u}") format("woff2");font-weight:100 900;font-style:normal;font-display:block;}`,
  ).join("\n");
  return `${inter}\n${[...faces.values()].join("\n")}`;
}

/** The whole export page for one frame. */
export function frameHtml(input: FramePageInput): string {
  const { frame, children, fonts } = input;
  const bg = (frame.background ?? FRAME_DEFAULT_BACKGROUND).replace(/[^#0-9a-fA-F]/g, "");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${escapeHtml(frame.name)}</title>`,
    `<style>${frameFontCss(children, fonts)}\nhtml,body{margin:0;padding:0;background:${bg};-webkit-font-smoothing:antialiased}</style>`,
    "</head><body>",
    frameBody(input),
    "</body></html>",
  ].join("\n");
}
