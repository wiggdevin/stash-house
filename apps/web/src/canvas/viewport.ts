/**
 * Viewport maths (port of morphic-studio-clone/web/src/lib/canvas/viewport.ts, pure functions).
 * screen = world * zoom + (x, y). World (0,0) is the canvas middle; y grows down.
 */
import type { Viewport } from "@stash/doc";

export type { Viewport };

export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 8;

export interface Size {
  width: number;
  height: number;
}
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

export function worldToScreen(v: Viewport, p: { x: number; y: number }) {
  return { x: p.x * v.zoom + v.x, y: p.y * v.zoom + v.y };
}

export function screenToWorld(v: Viewport, p: { x: number; y: number }) {
  return { x: (p.x - v.x) / v.zoom, y: (p.y - v.y) / v.zoom };
}

/** Zoom to `zoom` keeping the screen point `at` fixed. */
export function zoomAt(v: Viewport, zoom: number, at: { x: number; y: number }): Viewport {
  const z = clampZoom(zoom);
  const w = screenToWorld(v, at);
  return { zoom: z, x: at.x - w.x * z, y: at.y - w.y * z };
}

/** The viewport with world (0,0) in the middle of the screen. */
export function centredViewport(size: Size, zoom = 1): Viewport {
  return { zoom, x: size.width / 2, y: size.height / 2 };
}

/** World rectangle the screen shows. */
export function visibleWorldRect(v: Viewport, size: Size): Rect {
  const a = screenToWorld(v, { x: 0, y: 0 });
  const b = screenToWorld(v, { x: size.width, y: size.height });
  return { left: a.x, top: a.y, right: b.x, bottom: b.y };
}

/** Screen insets kept clear when fitting content (px). */
export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * Fit padding that scales with the screen: about 6% of the short side (16..80px) on each side, and at least enough
 * at the top for the status pill and at the bottom for the toolbar. A fixed 80px left content at ~60% of a 390px phone.
 */
export function fitInsets(size: Size): Insets {
  const side = Math.round(Math.min(80, Math.max(16, Math.min(size.width, size.height) * 0.06)));
  return { top: Math.max(side, 52), right: side, bottom: Math.max(side, 88), left: side };
}

/** Fit a world rectangle into the screen inside the insets (a number = the same on every side). Empty or degenerate rects keep zoom 1. */
export function fitViewport(r: Rect | null, size: Size, padding: number | Insets = fitInsets(size)): Viewport {
  if (!r || r.right <= r.left || r.bottom <= r.top) return centredViewport(size);
  const p = typeof padding === "number" ? { top: padding, right: padding, bottom: padding, left: padding } : padding;
  const availW = Math.max(1, size.width - p.left - p.right);
  const availH = Math.max(1, size.height - p.top - p.bottom);
  const zoom = clampZoom(Math.min(availW / (r.right - r.left), availH / (r.bottom - r.top), 1.5));
  const cx = (r.left + r.right) / 2;
  const cy = (r.top + r.bottom) / 2;
  return { zoom, x: p.left + availW / 2 - cx * zoom, y: p.top + availH / 2 - cy * zoom };
}
