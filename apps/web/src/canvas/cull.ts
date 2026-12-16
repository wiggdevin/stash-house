/**
 * Culling and level of detail (pure). A canvas may hold hundreds of library items, so only nodes that intersect the
 * viewport (plus a margin) are mounted, and each mounted node picks a detail level from its on-screen width.
 */
import type { CanvasItemNode } from "@stash/schema";
import type { TileSize } from "@/contracts";
import { visibleWorldRect, type Insets, type Rect, type Size, type Viewport } from "./viewport";

/** Extra screen pixels kept mounted around the viewport, so panning does not pop nodes in. */
export const CULL_MARGIN_PX = 200;

/** Below this on-screen width a node is a colour chip, not a renderer. */
export const LOD_DOT_PX = 24;
/** A sheet needs at least this much screen width; smaller sheets draw as cards. */
export const LOD_SHEET_PX = 280;
/** Video and GIF cards play only when at least this wide (PRIOR-SAVEE autoplay limits). */
export const LOD_PLAY_PX = 140;

export type Lod = "dot" | "card" | "sheet";

export function nodeRect(n: Pick<CanvasItemNode, "left" | "top" | "width" | "height"> & { scaleX?: number; scaleY?: number }): Rect {
  const w = n.width * (n.scaleX || 1);
  const h = n.height * (n.scaleY || 1);
  return { left: n.left - w / 2, top: n.top - h / 2, right: n.left + w / 2, bottom: n.top + h / 2 };
}

export const intersects = (a: Rect, b: Rect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** Anything placed on the canvas by its centre and size: item nodes, frames, live panels. */
export type CullBox = Pick<CanvasItemNode, "left" | "top" | "width" | "height" | "scaleX" | "scaleY"> & { visible?: boolean };

/** Nodes that intersect the viewport plus CULL_MARGIN_PX on each side. Hidden nodes are dropped. */
export function cullNodes<N extends CullBox>(nodes: N[], v: Viewport, size: Size, marginPx = CULL_MARGIN_PX): N[] {
  const r = visibleWorldRect(v, size);
  const m = marginPx / v.zoom;
  const view: Rect = { left: r.left - m, top: r.top - m, right: r.right + m, bottom: r.bottom + m };
  return nodes.filter((n) => n.visible !== false && intersects(nodeRect(n), view));
}

/** On-screen width of a node at this zoom. */
export const screenWidthOf = (n: Pick<CanvasItemNode, "width" | "scaleX">, zoom: number) => n.width * (n.scaleX || 1) * zoom;

export function lodFor(display: "card" | "sheet", screenWidth: number): Lod {
  if (screenWidth < LOD_DOT_PX) return "dot";
  if (display === "sheet" && screenWidth >= LOD_SHEET_PX) return "sheet";
  return "card";
}

/** Tile overlay size from on-screen width, as on the Savee grid: <230 small, <375 medium, else large. */
export function tileSizeFor(screenWidth: number): TileSize {
  return screenWidth < 230 ? "small" : screenWidth < 375 ? "medium" : "large";
}

/** World bounds of all nodes, or null for an empty canvas. */
export function contentRect(nodes: readonly CullBox[]): Rect | null {
  if (!nodes.length) return null;
  const rs = nodes.map(nodeRect);
  return {
    left: Math.min(...rs.map((r) => r.left)),
    top: Math.min(...rs.map((r) => r.top)),
    right: Math.max(...rs.map((r) => r.right)),
    bottom: Math.max(...rs.map((r) => r.bottom)),
  };
}

/**
 * The smallest pan (zoom kept) that brings the world rect `r` inside the screen less `insets`. A rect larger than the
 * free area keeps its top-left corner in view. Returns `v` itself when `r` is already inside.
 */
export function revealViewport(v: Viewport, size: Size, r: Rect, insets: Insets): Viewport {
  const shift = (lo: number, hi: number, min: number, max: number) => (lo < min || hi - lo > max - min ? min - lo : hi > max ? max - hi : 0);
  const dx = shift(r.left * v.zoom + v.x, r.right * v.zoom + v.x, insets.left, size.width - insets.right);
  const dy = shift(r.top * v.zoom + v.y, r.bottom * v.zoom + v.y, insets.top, size.height - insets.bottom);
  return dx || dy ? { ...v, x: v.x + dx, y: v.y + dy } : v;
}
