"use client";
/**
 * placeOnCanvas(itemId, canvasId?): put a library item on a canvas from anywhere in the app (grid, item page), with
 * no canvas mounted. Opens its own scoped, granted sync connection, waits for the server state (so the free
 * spot sees every node already there), places the item at the free spot nearest the middle of the content with
 * placeItemFree (no overlap), waits until the server has the write, then disconnects. Resolves to the canvas URL.
 *
 * Without an explicit canvas, validate the browser’s recent canvas or open the list.
 */
import { appPath } from "@stash/schema";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, LOCAL, listItemNodes, placeItemFree } from "@stash/doc";
import { fetchItem } from "./CanvasNode";
import { contentRect } from "./cull";
import { CANVAS_ID_RE, canvasPath, resolveRecentCanvas } from "./recent";
import { cacheFromSummary, summaryFromItem } from "./summary";
import { fetchCanvasGrant } from "./sync-grant";
import { syncUrl } from "./useCanvasDoc";

export interface PlaceOnCanvasOptions {
  /** Give up when the whole call (item fetch, sync, acknowledged write) takes longer than this many ms (default 10000). */
  timeoutMs?: number;
  /** Legacy/test sync URL override; ignored when a runtime remote-open policy is present. */
  syncUrl?: string;
}

/**
 * Cards whose acknowledgement failed, by workspace, canvas and item (makers W15). The server may have the card though
 * its acknowledgement was lost, so the next Place of that item first looks for it and places nothing when it is there.
 * Recorded only after a failure, so a Place that starts while another still waits places its own card; used by one
 * retry and forgotten after RETRY_MS, so a later deliberate Place gets a new card (C2 review WARN 6). Per page.
 */
const unconfirmed=new Map<string,{id:string;at:number}>();
const RETRY_MS=60_000;

export async function placeOnCanvas(itemId: string, canvasId?: string, opts: PlaceOnCanvasOptions = {}): Promise<string> {
  const base=appPath("/");
  const workspaceId=base==="/"?"personal":base.slice(3);
  const mode=base==="/"?"open":"google";
  const url=syncUrl(opts.syncUrl);
  if(!url)throw new Error("Canvas sync is not available on this page origin");
  const deadline=Date.now()+(opts.timeoutMs ?? 10_000);
  const left=()=>Math.max(0,deadline-Date.now());
  const abort=new AbortController();
  const cancel=()=>abort.abort();
  const current=()=>{
    if(abort.signal.aborted||appPath("/")!==base)throw new Error("Canvas workspace changed");
  };
  const onHistory=()=>{if(appPath("/")!==base)cancel();};
  if(typeof window!=="undefined"){
    window.addEventListener("pagehide",cancel);
    window.addEventListener("popstate",onHistory);
  }
  try {
    const id=canvasId ?? await withTimeout(resolveRecentCanvas(workspaceId,mode,abort.signal),left(),"Could not list canvases",abort);
    current();
    if(!id){
      if(typeof window!=="undefined")window.location.assign(appPath("/canvas"));
      throw new Error("Choose a canvas first");
    }
    if(!CANVAS_ID_RE.test(id))throw new Error("bad canvas id");
    const item=await withTimeout(fetchItem(itemId,abort.signal),left(),"placeOnCanvas: the item did not load in time",abort);
    if(!item)throw new Error(`placeOnCanvas: item ${itemId} not found`);
    const summary=summaryFromItem(item);
    current();
    const doc=createCanvasDoc();
    let provider:HocuspocusProvider|null=null;
    try {
      await withTimeout(new Promise<void>((resolve,reject)=>{
        provider=new HocuspocusProvider({
          url,name:canvasDocName(workspaceId,id),document:doc,
          token:async()=>{
            current();
            const token=await fetchCanvasGrant(id,workspaceId,mode,abort.signal);
            current();
            return token;
          },
          onSynced:({state})=>{if(state)resolve();},
          onAuthenticationFailed:()=>reject(new Error("placeOnCanvas: the sync server refused the canvas")),
        });
      }),left(),"placeOnCanvas: the sync server did not answer",abort);
      current();
      const p=provider as unknown as HocuspocusProvider;
      const key=`${workspaceId}:${id}:${summary.id}`;
      const earlier=unconfirmed.get(key);
      unconfirmed.delete(key);
      if(earlier&&Date.now()-earlier.at<RETRY_MS&&listItemNodes(doc).some((n)=>n.id===earlier.id))return canvasPath(id);
      const r=contentRect(listItemNodes(doc)),near=r?{x:(r.left+r.right)/2,y:(r.top+r.bottom)/2}:{x:0,y:0};
      const placed=placeItemFree(doc,{itemId:summary.id,itemKind:summary.kind,x:near.x,y:near.y,cache:cacheFromSummary(summary)},LOCAL);
      let check=()=>{},closed=()=>{};
      try{
        await withTimeout(new Promise<void>((resolve,reject)=>{
          check=()=>{if(!p.hasUnsyncedChanges)resolve();};
          closed=()=>reject(new Error("placeOnCanvas: canvas connection closed before acknowledgement"));
          p.on("unsyncedChanges",check);
          p.on("close",closed);
          p.on("authenticationFailed",closed);
          check();
        }),left(),"placeOnCanvas: the sync server did not confirm the write",abort);
      }catch(e){
        unconfirmed.set(key,{id:placed,at:Date.now()});
        throw e;
      }finally{
        p.off("unsyncedChanges",check);p.off("close",closed);p.off("authenticationFailed",closed);
      }
      current();
      return canvasPath(id);
    }finally{
      (provider as HocuspocusProvider|null)?.destroy();
      doc.destroy();
    }
  }finally{
    abort.abort();
    if(typeof window!=="undefined"){
      window.removeEventListener("pagehide",cancel);
      window.removeEventListener("popstate",onHistory);
    }
  }
}

function withTimeout<T>(p:Promise<T>,ms:number,message:string,abort?:AbortController):Promise<T>{
  let timer:ReturnType<typeof setTimeout>|undefined;
  let cancel=()=>{};
  return Promise.race([p,new Promise<never>((_,reject)=>{
    cancel=()=>reject(new Error("Canvas placement canceled"));
    abort?.signal.addEventListener("abort",cancel,{once:true});
    if(abort?.signal.aborted)cancel();
    timer=setTimeout(()=>{reject(new Error(message));abort?.abort();},ms);
  })]).finally(()=>{
    clearTimeout(timer);abort?.signal.removeEventListener("abort",cancel);
  });
}
