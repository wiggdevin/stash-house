import { canvasDocName } from "@stash/doc/names";
export type CanvasAuthority = Readonly<{ workspaceId: string; userId: string; mode: "open" | "google" }>;

export function canvasApiPath(workspaceId:string,mode:CanvasAuthority["mode"],tail=""): string {
  return (mode==="google"?`/api/w/${encodeURIComponent(workspaceId)}`:"/api")+"/canvases"+tail;
}
export class CanvasGrantRefused extends Error {}

export async function fetchCanvasGrant(canvasId:string,workspaceId:string,mode:CanvasAuthority["mode"],signal:AbortSignal) {
  const response=await fetch(canvasApiPath(workspaceId,mode,`/${encodeURIComponent(canvasId)}/sync-grant`),{
    method:"POST",cache:"no-store",signal,
  });
  if ([401,403,404].includes(response.status)) throw new CanvasGrantRefused("canvas grant refused");
  if (!response.ok || signal.aborted) throw new Error("canvas grant refused");
  let grant:{documentName?:unknown;token?:unknown};
  try{const raw:unknown=await response.json();if(!raw||typeof raw!=="object")throw new Error();grant=raw;}catch{throw new Error("canvas grant refused");}
  if (signal.aborted || grant.documentName!==canvasDocName(workspaceId,canvasId) ||
    typeof grant.token!=="string" || !/^[A-Za-z0-9_-]{43}$/.test(grant.token)) throw new Error("canvas grant refused");
  return grant.token as string;
}
