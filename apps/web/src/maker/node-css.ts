import { TEXT_STROKE_PX, unscopedPath } from "@stash/schema";
/**
 * One drawing of native nodes for both places that draw them: the canvas (CanvasNode, Maker-A) and the static
 * export page (`/export/frame/...`, Maker-B). Pure: node in, frame-local box + CSS declarations out, so the PNG
 * matches the canvas. Owner: Maker-A (B imports it, never forks it). No client-only imports: a scriptless page uses it.
 *
 * Library fonts: a text node with fontItemId draws in `stash-font-<id>` (the same name the font-family detail view
 * uses), loaded by fontFaceRules() from GET /api/fonts; its fontFamily is the readable fallback.
 */
import { mediaUrl, poseAt, type FontFace, type FrameNode, type LayerNode, type NativeNode, type ShapeNode, type SwatchNode, type TextNode } from "@stash/schema";

/**
 * What the canvas and its previews draw under a frame with no fill (`background: null`): the dark canvas gray, as in
 * wave 2 (verify R2). New frames always have a fill of their own (FRAME_NEW_FILL), so only older work shows this.
 */
export const NO_FILL_CANVAS = "rgb(var(--gray-950))";

export type Css = Record<string, string | number>;
export type NodeBox = { left: number; top: number; width: number; height: number };

/** The node's top-left box in frame px (frames and children share world-centre coordinates, 1 px = 1 unit). */
export function frameLocalBox(frame: Pick<FrameNode, "left" | "top" | "width" | "height">, node: Pick<NativeNode, "left" | "top" | "width" | "height" | "scaleX" | "scaleY">): NodeBox {
  const w = node.width * Math.abs(node.scaleX || 1);
  const h = node.height * Math.abs(node.scaleY || 1);
  return { left: node.left - w / 2 - (frame.left - frame.width / 2), top: node.top - h / 2 - (frame.top - frame.height / 2), width: w, height: h };
}

/** Quote a CSS family name; library text is untrusted, so only a safe subset of characters survives. */
export function cssFamily(name: string): string {
  const safe = name.replace(/[^\p{L}\p{N} _-]/gu, "").trim().slice(0, 120);
  return safe ? `"${safe}", "Inter Variable", system-ui, sans-serif` : `"Inter Variable", system-ui, sans-serif`;
}

/** CSS-safe family name for a library font item (same rule as kinds/font-family/font-face.tsx). */
export function fontFamilyFor(itemId: string): string {
  return `stash-font-${itemId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/** The family stack a text node draws with: its library font first when it has one. */
export function textFontStack(n: Pick<TextNode, "fontFamily" | "fontItemId">): string {
  const stack = cssFamily(n.fontFamily);
  return n.fontItemId ? `"${fontFamilyFor(n.fontItemId)}", ${stack}` : stack;
}

/** Percent-encode what could close url(), the rule or a <style> element. */
const cssUrl = (url: string) => url.replace(/["'\\\n\r<>]/g, (c) => encodeURIComponent(c));
const FONT_FORMAT: Record<string, string> = { ttf: "truetype", otf: "opentype", woff: "woff", woff2: "woff2" };

/**
 * @font-face rules for faces from GET /api/fonts. Only /media/ URLs and stash-font-* families pass, and the weight
 * is digits only, so nothing from the library reaches the CSS unescaped.
 */
export function fontFaceRules(faces: readonly FontFace[]): string {
  return faces
    .filter((f) => unscopedPath(f.url).startsWith("/media/") && /^stash-font-[A-Za-z0-9_-]+$/.test(f.family) && /^\d{1,4}( \d{1,4})?$/.test(f.weight))
    .map((f) => {
      const ext = /\.(woff2|woff|ttf|otf)(?:$|\?)/i.exec(f.url)?.[1]?.toLowerCase();
      const format = ext ? ` format("${FONT_FORMAT[ext]}")` : "";
      return `@font-face{font-family:"${f.family}";src:url("${cssUrl(f.url)}")${format};font-weight:${f.weight};font-style:${f.style === "italic" ? "italic" : "normal"};font-display:swap;}`;
    })
    .join("\n");
}

const base = (n: NativeNode): Css => ({
  position: "absolute",
  opacity: n.opacity ?? 1,
  transform: n.angle ? `rotate(${n.angle}deg)` : "none",
  visibility: n.visible === false ? "hidden" : "visible",
});

function textPaint(n: TextNode): Css {
  if (!n.stroke || !n.strokeWidth) return { color: n.color };
  if (!n.noFill) return { color: n.color, WebkitTextStroke: `${n.strokeWidth}px ${n.stroke}` };

  // Paint the whole run black over a double-width white stroke. Only the outer half survives,
  // including at overlapping contours. Turn that white rim into alpha and tint it over any backdrop.
  // Two touching, antialiased fills can leave up to 1/4 white at the seam (a × (1 - a)).
  const filter = `<svg xmlns="http://www.w3.org/2000/svg"><filter id="rim" color-interpolation-filters="sRGB" x="-100%" y="-100%" width="300%" height="300%">
    <feColorMatrix type="luminanceToAlpha"/>
    <feComponentTransfer><feFuncA type="linear" slope="2" intercept="-0.5"/></feComponentTransfer>
    <feComposite in2="SourceAlpha" operator="in" result="outline"/>
    <feFlood flood-color="${n.stroke}"/><feComposite in2="outline" operator="in"/>
  </filter></svg>`;
  return {
    color: "black",
    WebkitTextStroke: `${2 * Math.max(TEXT_STROKE_PX, n.strokeWidth)}px white`,
    paintOrder: "stroke fill",
    filter: `url("data:image/svg+xml,${encodeURIComponent(filter)}#rim")`,
  };
}

function textCss(n: TextNode): Css {
  return {
    fontFamily: textFontStack(n),
    fontSize: `${n.fontSize}px`,
    fontWeight: n.fontWeight,
    fontStyle: n.fontStyle,
    lineHeight: n.lineHeight,
    letterSpacing: `${n.letterSpacing}em`,
    ...textPaint(n),
    textAlign: n.align,
    textTransform: n.textTransform ?? "none",
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
  };
}

function layerCss(n: LayerNode): Css {
  return { overflow: "hidden", borderRadius: `${n.radius ?? 0}px`, objectFit: n.fit };
}

/** The <img>/<video> inside a layer box. */
export function layerMediaCss(n: Pick<LayerNode, "fit">): Css {
  return { display: "block", width: "100%", height: "100%", objectFit: n.fit, pointerEvents: "none", userSelect: "none" };
}

function shapeCss(n: ShapeNode): Css {
  if (n.shape === "line") {
    // A horizontal stroke through the middle of the box; the box stays the hit area.
    const colour = n.stroke ?? n.fill ?? "transparent";
    const weight = Math.max(1, n.strokeWidth || 2);
    return { background: `linear-gradient(${colour}, ${colour}) center / 100% ${weight}px no-repeat` };
  }
  return {
    background: n.fill ?? "transparent",
    border: n.stroke && n.strokeWidth > 0 ? `${n.strokeWidth}px solid ${n.stroke}` : "none",
    borderRadius: n.shape === "ellipse" ? "50%" : `${n.radius}px`,
    boxSizing: "border-box",
  };
}

const swatchCss = (n: SwatchNode): Css => ({ background: n.hex, borderRadius: "16px" });

/** Box + declarations for one native node inside `frame`. */
export function nodeCss(frame: Pick<FrameNode, "left" | "top" | "width" | "height">, n: NativeNode): { box: NodeBox; css: Css } {
  const box = frameLocalBox(frame, n);
  const own = n.type === "text" ? textCss(n) : n.type === "layer" ? layerCss(n) : n.type === "shape" ? shapeCss(n) : swatchCss(n);
  return { box, css: { ...base(n), left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`, ...own } };
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * A node's motion pose at time t (seconds) as CSS: `translate`, `scale`, `rotate` and `opacity`, all strings (the export
 * page adds px to bare numbers). Rest opacity is 1 (the node keeps its own opacity inside the wrapper); opacity is
 * clamped to 0..1 because an overshooting ease may pass it. Pure, so the canvas player and the export page agree.
 */
export function poseCss(n: Pick<NativeNode, "anim">, t: number): Css {
  const p = poseAt(n.anim, t);
  return {
    translate: `${r3(p.x)}px ${r3(p.y)}px`,
    scale: `${r3(p.scale)}`,
    rotate: `${r3(p.rotate)}deg`,
    opacity: `${r3(Math.min(1, Math.max(0, p.opacity)))}`,
  };
}

/**
 * A posed node as two style sets. The wrapper takes the node's box plus the pose, so scale and rotate pivot on the
 * node's centre; the inner node fills the wrapper and keeps its own opacity and `rotate(angle)` from nodeCss, so the
 * pose never overwrites the node's angle and opacity is not applied twice.
 */
export function posedNodeCss(frame: Pick<FrameNode, "left" | "top" | "width" | "height">, n: NativeNode, t: number): { box: NodeBox; wrapper: Css; inner: Css } {
  const { box, css } = nodeCss(frame, n);
  const { left: _l, top: _t, width: _w, height: _h, ...own } = css;
  return {
    box,
    wrapper: { position: "absolute", left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`, ...poseCss(n, t) },
    inner: { ...own, position: "absolute", inset: "0", width: "100%", height: "100%" },
  };
}

/** URL of a layer's media (local only: the schema refuses remote refs). */
export const layerSrc = (n: LayerNode): string => mediaUrl(n.media);
