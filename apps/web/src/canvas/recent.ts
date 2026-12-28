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
  const list = await fetchCanvasList(canvasApiPath(workspaceId, mode), signal);
  return list?.some((c) => c.id === id) ? id : null;
}

export async function fetchCanvasList(path: string, signal: AbortSignal): Promise<{ id: string; title: string }[] | null> {
  const res = await fetch(path, { cache: "no-store", signal });
  if (!res.ok || signal.aborted) return null;
  const body = await res.json();
  if (signal.aborted || !Array.isArray(body?.canvases)) return null;
  return body.canvases.filter((c: { id?: unknown }) => typeof c?.id === "string" && CANVAS_ID_RE.test(c.id))
    .map((c: { id: string; title?: string }) => ({ id: c.id, title: typeof c.title === "string" && c.title || c.id }));
}

export const canvasPath = (canvasId: string) => appPath(`/canvas/${encodeURIComponent(canvasId)}`);
