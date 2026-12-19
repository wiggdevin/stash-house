import { mediaUrl, poseAt, TEXT_STROKE_PX, unscopedPath, type FontFace, type FrameNode, type LayerNode, type NativeNode, type ShapeNode, type SwatchNode, type TextNode } from "@stash/schema";

export const NO_FILL_CANVAS = "rgb(var(--gray-950))";
export type Css = Record<string, string | number>;
type NodeBox = { left: number; top: number; width: number; height: number };
type FrameBox = Pick<FrameNode, "left" | "top" | "width" | "height">;

export function frameLocalBox(frame: FrameBox, node: Pick<NativeNode, "left" | "top" | "width" | "height" | "scaleX" | "scaleY">): NodeBox {
  const w = node.width * Math.abs(node.scaleX || 1), h = node.height * Math.abs(node.scaleY || 1);
  return { left: node.left - w / 2 - (frame.left - frame.width / 2), top: node.top - h / 2 - (frame.top - frame.height / 2), width: w, height: h };
}

export function cssFamily(name: string): string {
  const safe = name.replace(/[^\p{L}\p{N} _-]/gu, "").trim().slice(0, 120);
  return safe ? `"${safe}", "Inter Variable", system-ui, sans-serif` : `"Inter Variable", system-ui, sans-serif`;
}

export const fontFamilyFor = (itemId: string) => `stash-font-${itemId.replace(/[^A-Za-z0-9_-]/g, "_")}`;

export function textFontStack(n: Pick<TextNode, "fontFamily" | "fontItemId">): string {
  const stack = cssFamily(n.fontFamily);
  return n.fontItemId ? `"${fontFamilyFor(n.fontItemId)}", ${stack}` : stack;
}

const cssUrl = (url: string) => url.replace(/["'\\\n\r<>]/g, (c) => encodeURIComponent(c));
const FONT_FORMAT: Record<string, string> = { ttf: "truetype", otf: "opentype", woff: "woff", woff2: "woff2" };

export function fontFaceRules(faces: readonly FontFace[]): string {
  return faces
    .filter((f) => unscopedPath(f.url).startsWith("/media/") && /^stash-font-[A-Za-z0-9_-]+$/.test(f.family) && /^\d{1,4}( \d{1,4})?$/.test(f.weight))
    .map((f) => {
      const ext = /\.(woff2|woff|ttf|otf)(?:$|\?)/i.exec(f.url)?.[1]?.toLowerCase();
      return `@font-face{font-family:"${f.family}";src:url("${cssUrl(f.url)}")${ext ? ` format("${FONT_FORMAT[ext]}")` : ""};font-weight:${f.weight};font-style:${f.style === "italic" ? "italic" : "normal"};font-display:swap;}`;
    })
    .join("\n");
}

function textPaint(n: TextNode): Css {
  if (!n.stroke || !n.strokeWidth) return { color: n.color };
  if (!n.noFill) return { color: n.color, WebkitTextStroke: `${n.strokeWidth}px ${n.stroke}` };
  const filter = `<svg xmlns="http://www.w3.org/2000/svg"><filter id="rim" color-interpolation-filters="sRGB" x="-100%" y="-100%" width="300%" height="300%"><feColorMatrix type="luminanceToAlpha"/><feComponentTransfer><feFuncA type="linear" slope="2" intercept="-0.5"/></feComponentTransfer><feComposite in2="SourceAlpha" operator="in" result="outline"/><feFlood flood-color="${n.stroke}"/><feComposite in2="outline" operator="in"/></filter></svg>`;
  return { color: "black", WebkitTextStroke: `${2 * Math.max(TEXT_STROKE_PX, n.strokeWidth)}px white`, paintOrder: "stroke fill", filter: `url("data:image/svg+xml,${encodeURIComponent(filter)}#rim")` };
}

function textCss(n: TextNode): Css {
  return {
    fontFamily: textFontStack(n), fontSize: `${n.fontSize}px`, fontWeight: n.fontWeight, fontStyle: n.fontStyle,
    lineHeight: n.lineHeight, letterSpacing: `${n.letterSpacing}em`, ...textPaint(n),
    textAlign: n.align, textTransform: n.textTransform ?? "none", whiteSpace: "pre-wrap", overflowWrap: "break-word",
  };
}

export const layerMediaCss = (n: Pick<LayerNode, "fit">): Css => ({ display: "block", width: "100%", height: "100%", objectFit: n.fit, pointerEvents: "none", userSelect: "none" });

function shapeCss(n: ShapeNode): Css {
  if (n.shape === "line") {
    const colour = n.stroke ?? n.fill ?? "transparent";
    return { background: `linear-gradient(${colour}, ${colour}) center / 100% ${Math.max(1, n.strokeWidth || 2)}px no-repeat` };
  }
  return {
    background: n.fill ?? "transparent",
    border: n.stroke && n.strokeWidth > 0 ? `${n.strokeWidth}px solid ${n.stroke}` : "none",
    borderRadius: n.shape === "ellipse" ? "50%" : `${n.radius}px`,
    boxSizing: "border-box",
  };
}

export function nodeCss(frame: FrameBox, n: NativeNode): { box: NodeBox; css: Css } {
  const box = frameLocalBox(frame, n);
  const own: Css = n.type === "text" ? textCss(n)
    : n.type === "layer" ? { overflow: "hidden", borderRadius: `${n.radius ?? 0}px`, objectFit: n.fit }
    : n.type === "shape" ? shapeCss(n)
    : { background: (n as SwatchNode).hex, borderRadius: "16px" };
  return {
    box,
    css: {
      position: "absolute", opacity: n.opacity ?? 1, transform: n.angle ? `rotate(${n.angle}deg)` : "none",
      visibility: n.visible === false ? "hidden" : "visible",
      left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`, ...own,
    },
  };
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;

export function poseCss(n: Pick<NativeNode, "anim">, t: number): Css {
  const p = poseAt(n.anim, t);
  return { translate: `${r3(p.x)}px ${r3(p.y)}px`, scale: `${r3(p.scale)}`, rotate: `${r3(p.rotate)}deg`, opacity: `${r3(Math.min(1, Math.max(0, p.opacity)))}` };
}

export function posedNodeCss(frame: FrameBox, n: NativeNode, t: number): { box: NodeBox; wrapper: Css; inner: Css } {
  const { box, css } = nodeCss(frame, n);
  const { left: _l, top: _t, width: _w, height: _h, ...own } = css;
  return {
    box,
    wrapper: { position: "absolute", left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`, ...poseCss(n, t) },
    inner: { ...own, position: "absolute", inset: "0", width: "100%", height: "100%" },
  };
}

export const layerSrc = (n: LayerNode): string => mediaUrl(n.media);
