import type { Viewport } from "@stash/doc";

export type { Viewport };

export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 8;

export interface Size { width: number; height: number }
export interface Rect { left: number; top: number; right: number; bottom: number }
export interface Insets { top: number; right: number; bottom: number; left: number }

export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
export const worldToScreen = (v: Viewport, p: { x: number; y: number }) => ({ x: p.x * v.zoom + v.x, y: p.y * v.zoom + v.y });
export const screenToWorld = (v: Viewport, p: { x: number; y: number }) => ({ x: (p.x - v.x) / v.zoom, y: (p.y - v.y) / v.zoom });
export const centredViewport = (size: Size, zoom = 1): Viewport => ({ zoom, x: size.width / 2, y: size.height / 2 });

export function zoomAt(v: Viewport, zoom: number, at: { x: number; y: number }): Viewport {
  const z = clampZoom(zoom);
  const w = screenToWorld(v, at);
  return { zoom: z, x: at.x - w.x * z, y: at.y - w.y * z };
}

export function visibleWorldRect(v: Viewport, size: Size): Rect {
  const a = screenToWorld(v, { x: 0, y: 0 });
  const b = screenToWorld(v, { x: size.width, y: size.height });
  return { left: a.x, top: a.y, right: b.x, bottom: b.y };
}

export function fitInsets(size: Size): Insets {
  const side = Math.round(Math.min(80, Math.max(16, Math.min(size.width, size.height) * 0.06)));
  return { top: Math.max(side, 52), right: side, bottom: Math.max(side, 88), left: side };
}

export function fitViewport(r: Rect | null, size: Size, padding: number | Insets = fitInsets(size)): Viewport {
  if (!r || r.right <= r.left || r.bottom <= r.top) return centredViewport(size);
  const p = typeof padding === "number" ? { top: padding, right: padding, bottom: padding, left: padding } : padding;
  const availW = Math.max(1, size.width - p.left - p.right);
  const availH = Math.max(1, size.height - p.top - p.bottom);
  const zoom = clampZoom(Math.min(availW / (r.right - r.left), availH / (r.bottom - r.top), 1.5));
  return { zoom, x: p.left + availW / 2 - ((r.left + r.right) / 2) * zoom, y: p.top + availH / 2 - ((r.top + r.bottom) / 2) * zoom };
}
