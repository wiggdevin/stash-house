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
import { LOCAL, listItemNodes, placeItemFree } from "@stash/doc";
import { openCanvasRoom, startCanvasCall, waitForAck, withTimeout } from "./canvas-room";
import { fetchItem } from "./CanvasNode";
import { contentRect } from "./cull";
import { CANVAS_ID_RE, canvasPath, resolveRecentCanvas } from "./recent";
import { cacheFromSummary, summaryFromItem } from "./summary";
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
  const url=syncUrl(opts.syncUrl);
  if(!url)throw new Error("Canvas sync is not available on this page origin");
  const guard=startCanvasCall(opts.timeoutMs ?? 10_000);
  const {workspaceId,mode,abort,left,current}=guard;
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
    const room=await openCanvasRoom(url,id,guard,"placeOnCanvas");
    try {
      const doc=room.doc;
      current();
      const key=`${workspaceId}:${id}:${summary.id}`;
      const earlier=unconfirmed.get(key);
      unconfirmed.delete(key);
      if(earlier&&Date.now()-earlier.at<RETRY_MS&&listItemNodes(doc).some((n)=>n.id===earlier.id))return canvasPath(id);
      const r=contentRect(listItemNodes(doc)),near=r?{x:(r.left+r.right)/2,y:(r.top+r.bottom)/2}:{x:0,y:0};
      const placed=placeItemFree(doc,{itemId:summary.id,itemKind:summary.kind,x:near.x,y:near.y,cache:cacheFromSummary(summary)},LOCAL);
      try{
        await waitForAck(room,guard,"placeOnCanvas");
      }catch(e){
        unconfirmed.set(key,{id:placed,at:Date.now()});
        throw e;
      }
      current();
      return canvasPath(id);
    }finally{
      room.close();
    }
  }finally{
    guard.dispose();
  }
}
