import { appPath } from "@stash/schema";
import { canvasApiPath, type CanvasAuthority } from "./sync-grant";

const KEY = "stash:recent-canvas";
export const CANVAS_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function rememberCanvas(canvasId: string, workspaceId = "personal", mode: CanvasAuthority["mode"] = "open"): void {
  if (CANVAS_ID_RE.test(canvasId)) try { window.localStorage.setItem(KEY, JSON.stringify({ canvasId, workspaceId, mode })); } catch {}
}

export function recentCanvasId(workspaceId = "personal", mode: CanvasAuthority["mode"] = "open"): string | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return null;
    if (mode === "open" && workspaceId === "personal" && CANVAS_ID_RE.test(raw)) return raw;
    const s = JSON.parse(raw);
    return s.workspaceId === workspaceId && s.mode === mode && typeof s.canvasId === "string" && CANVAS_ID_RE.test(s.canvasId) ? s.canvasId : null;
  } catch { return null; }
}

export async function resolveRecentCanvas(workspaceId: string, mode: CanvasAuthority["mode"], signal: AbortSignal): Promise<string | null> {
  const id = recentCanvasId(workspaceId, mode);
  if (!id) return null;
  const res = await fetch(canvasApiPath(workspaceId, mode), { cache: "no-store", signal });
  if (!res.ok || signal.aborted) return null;
  const body = await res.json();
  return !signal.aborted && Array.isArray(body.canvases) && body.canvases.some((r: { id?: unknown }) => r.id === id) ? id : null;
}

export const canvasPath = (canvasId: string) => appPath(`/canvas/${encodeURIComponent(canvasId)}`);
