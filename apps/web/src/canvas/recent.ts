import { appPath } from "@stash/schema";
/**
 * The most recently opened canvas, per browser. Nothing on the server lists canvases yet, so CanvasHost records its
 * id here on mount and placeOnCanvas() reads it. Browser storage can be missing or throw (private windows, blocked
 * site data): every access is guarded and falls back to DEFAULT_CANVAS_ID.
 */
const KEY = "stash:recent-canvas";
export const DEFAULT_CANVAS_ID = "main";
export const CANVAS_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function rememberCanvas(canvasId: string): void {
  if (appPath("/") !== "/" || !CANVAS_ID_RE.test(canvasId)) return;
  try {
    window.localStorage.setItem(KEY, canvasId);
  } catch {
    // no storage: placeOnCanvas falls back to the default canvas
  }
}

export function recentCanvasId(): string {
  if (appPath("/") !== "/") return DEFAULT_CANVAS_ID;
  try {
    const v = window.localStorage.getItem(KEY);
    if (v && CANVAS_ID_RE.test(v)) return v;
  } catch {
    // fall through
  }
  return DEFAULT_CANVAS_ID;
}

export const canvasPath = (canvasId: string) => appPath(`/canvas/${encodeURIComponent(canvasId)}`);
