import { appPath } from "@stash/schema";
import { canvasApiPath, type CanvasAuthority } from "./sync-grant";
const KEY="stash:recent-canvas";
export const CANVAS_ID_RE=/^[A-Za-z0-9_-]{1,128}$/;

export function rememberCanvas(canvasId:string,workspaceId="personal",mode:CanvasAuthority["mode"]="open"):void {
  if(!CANVAS_ID_RE.test(canvasId))return;
  try{window.localStorage.setItem(KEY,JSON.stringify({canvasId,workspaceId,mode}));}catch{/* storage unavailable */}
}
export function recentCanvasId(workspaceId="personal",mode:CanvasAuthority["mode"]="open"):string|null {
  try{
    const raw=window.localStorage.getItem(KEY);
    if(!raw)return null;
    if(mode==="open"&&workspaceId==="personal"&&CANVAS_ID_RE.test(raw))return raw;
    const stored=JSON.parse(raw);
    return stored.workspaceId===workspaceId&&stored.mode===mode&&typeof stored.canvasId==="string"&&CANVAS_ID_RE.test(stored.canvasId)?stored.canvasId:null;
  }catch{return null;}
}
export async function resolveRecentCanvas(workspaceId:string,mode:CanvasAuthority["mode"],signal:AbortSignal):Promise<string|null>{
  const id=recentCanvasId(workspaceId,mode);
  if(!id)return null;
  const response=await fetch(canvasApiPath(workspaceId,mode),{cache:"no-store",signal});
  if(!response.ok||signal.aborted) return null;
  const body=await response.json();
  return !signal.aborted&&Array.isArray(body.canvases)&&body.canvases.some((row:{id?:unknown})=>row.id===id)?id:null;
}
export const canvasPath=(canvasId:string)=>appPath(`/canvas/${encodeURIComponent(canvasId)}`);
