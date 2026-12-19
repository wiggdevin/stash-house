import type { CanvasItemNode } from "@stash/schema";
import type { TileSize } from "@/contracts";
import { scaledSize } from "./utils";
import { visibleWorldRect, type Insets, type Rect, type Size, type Viewport } from "./viewport";

const CULL_MARGIN_PX = 200;
const LOD_DOT_PX = 24;
const LOD_SHEET_PX = 280;
export const LOD_PLAY_PX = 140;

type CullBox = Pick<CanvasItemNode, "left" | "top" | "width" | "height" | "scaleX" | "scaleY"> & { visible?: boolean };

export function nodeRect(n: Pick<CanvasItemNode, "left" | "top" | "width" | "height"> & { scaleX?: number; scaleY?: number }): Rect {
  const { w, h } = scaledSize(n);
  return { left: n.left - w / 2, top: n.top - h / 2, right: n.left + w / 2, bottom: n.top + h / 2 };
}

export const intersects = (a: Rect, b: Rect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

export function cullNodes<N extends CullBox>(nodes: N[], v: Viewport, size: Size, marginPx = CULL_MARGIN_PX): N[] {
  const r = visibleWorldRect(v, size), m = marginPx / v.zoom;
  const view: Rect = { left: r.left - m, top: r.top - m, right: r.right + m, bottom: r.bottom + m };
  return nodes.filter((n) => n.visible !== false && intersects(nodeRect(n), view));
}

export const screenWidthOf = (n: Pick<CanvasItemNode, "width" | "scaleX">, zoom: number) => n.width * (n.scaleX || 1) * zoom;
export const lodFor = (display: "card" | "sheet", screenWidth: number) =>
  screenWidth < LOD_DOT_PX ? "dot" : display === "sheet" && screenWidth >= LOD_SHEET_PX ? "sheet" : "card";
export const tileSizeFor = (screenWidth: number): TileSize => (screenWidth < 230 ? "small" : screenWidth < 375 ? "medium" : "large");

export function contentRect(nodes: readonly (Pick<CanvasItemNode, "left" | "top" | "width" | "height"> & { scaleX?: number; scaleY?: number })[]): Rect | null {
  if (!nodes.length) return null;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const n of nodes) {
    const r = nodeRect(n);
    if (r.left < left) left = r.left;
    if (r.top < top) top = r.top;
    if (r.right > right) right = r.right;
    if (r.bottom > bottom) bottom = r.bottom;
  }
  return { left, top, right, bottom };
}

export function revealViewport(v: Viewport, size: Size, r: Rect, insets: Insets): Viewport {
  const shift = (lo: number, hi: number, min: number, max: number) => (lo < min || hi - lo > max - min ? min - lo : hi > max ? max - hi : 0);
  const dx = shift(r.left * v.zoom + v.x, r.right * v.zoom + v.x, insets.left, size.width - insets.right);
  const dy = shift(r.top * v.zoom + v.y, r.bottom * v.zoom + v.y, insets.top, size.height - insets.bottom);
  return dx || dy ? { ...v, x: v.x + dx, y: v.y + dy } : v;
}
