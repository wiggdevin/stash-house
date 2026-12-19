import { canvasDocName } from "@stash/doc/names";

export type CanvasAuthority = Readonly<{ workspaceId: string; userId: string; mode: "open" | "google" }>;
export const canvasApiPath = (workspaceId: string, mode: CanvasAuthority["mode"], tail = "") =>
  (mode === "google" ? `/api/w/${encodeURIComponent(workspaceId)}` : "/api") + "/canvases" + tail;
export class CanvasGrantRefused extends Error {}

export async function fetchCanvasGrant(canvasId: string, workspaceId: string, mode: CanvasAuthority["mode"], signal: AbortSignal) {
  const res = await fetch(canvasApiPath(workspaceId, mode, `/${encodeURIComponent(canvasId)}/sync-grant`), { method: "POST", cache: "no-store", signal });
  if ([401, 403, 404].includes(res.status)) throw new CanvasGrantRefused("canvas grant refused");
  if (!res.ok || signal.aborted) throw new Error("canvas grant refused");
  const grant = await res.json().catch(() => null) as { documentName?: unknown; token?: unknown } | null;
  if (!grant || typeof grant !== "object" || signal.aborted || grant.documentName !== canvasDocName(workspaceId, canvasId) ||
    typeof grant.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(grant.token)) throw new Error("canvas grant refused");
  return grant.token;
}
