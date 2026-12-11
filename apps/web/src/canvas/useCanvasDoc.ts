"use client";
/**
 * One canvas doc per mounted host: a Y.Doc bound to its workspace-scoped name on the sync server through
 * @hocuspocus/provider, plus an external store that re-reads the item nodes after every doc update.
 * Tests inject a local doc (no provider).
 *
 * Edits made while the sync server is away live only in the Y.Doc. In open mode only, doc state is also kept in this browser's
 * localStorage (per canvas): it is written shortly after each update, on pagehide and on unmount, and applied before
 * the provider connects, so a reload or a closed tab does not drop offline edits. Yjs merges it with the server state.
 *
 * When the sync server refuses an update (close reason UPDATE_REFUSED_REASON), the tab drops every change the server
 * has not accepted: it clears the offline cache, throws the doc away (and with it the undo history, which could
 * re-create the refused state) and loads a fresh doc from the server only: the recovery reads no cache. The cache is
 * one shared key per canvas, so clearing it also drops unsent offline edits another tab of this browser left there.
 * `refusal` tells the host so it can say so.
 */
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, listItemNodes, UPDATE_REFUSED_REASON } from "@stash/doc";
import type { CanvasItemNode } from "@stash/schema";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as Y from "yjs";
import { SYNC_URL } from "./index";
import { CANVAS_SYNC_ATTRIBUTE, chooseCanvasSyncUrl } from "./sync-address";
import { CanvasGrantRefused, fetchCanvasGrant, type CanvasAuthority } from "./sync-grant";

export type SyncStatus = "local" | "connecting" | "connected" | "synced" | "disconnected";

/** What the user reads while the tab reloads the canvas from the server after a refusal. */
export const REFUSED_PENDING_MESSAGE =
  "The server refused the latest changes from this tab. They and any unsaved offline changes to this canvas in this browser were not kept. Reconnecting to load the saved canvas…";
/** What the user reads once the reloaded canvas has synced. */
export const REFUSED_MESSAGE =
  "The server refused the latest changes from this tab. They and any unsaved offline changes to this canvas in this browser were not kept. The canvas now shows the saved version.";
/** The persistent notice when refusals repeat and the tab stops syncing instead of looping. */
export const REFUSED_STOPPED_MESSAGE =
  "The server keeps refusing changes from this tab, so syncing has stopped. Reload the page.";
/** A tab recovers from at most this many refusals per minute; past that it stops syncing (no reconnect loop). */
export const MAX_REFUSALS_PER_MINUTE = 3;
/** A sync that has held this long counts as steady: the reconnect backoff starts over. */
const STEADY_MS = 5000;
/** `recovered`: the fresh doc of the latest refusal has synced (it shows the server's version). */
export type SyncRefusal = Readonly<{ count: number; stopped: boolean; recovered: boolean }>;

/** Legacy builds use their public URL unchanged. A runtime remote-open policy chooses by page origin;
 * caller overrides are only for the legacy path (e.g. isolated placement tests). */
export function syncUrl(legacyOverride?: string): string | null {
  if (typeof document === "undefined" || typeof window === "undefined") return legacyOverride ?? SYNC_URL;
  const policy = document.documentElement.getAttribute(CANVAS_SYNC_ATTRIBUTE);
  return chooseCanvasSyncUrl(window.location.origin, policy, policy === null ? legacyOverride ?? SYNC_URL : SYNC_URL);
}

const OFFLINE_KEY = (canvasId: string) => `stash:canvas-state:${canvasId}`;
/** Bigger states are not cached (localStorage holds about 5 MB per origin). */
const OFFLINE_MAX_CHARS = 2_000_000;
export const OFFLINE_ORIGIN = "offline-cache";

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** The cached state of a canvas in this browser, or null (no storage, nothing cached, or unreadable). */
export function loadOfflineState(canvasId: string, mode: CanvasAuthority["mode"] = "open"): Uint8Array | null {
  if (mode !== "open") return null;
  try {
    const raw = window.localStorage.getItem(OFFLINE_KEY(canvasId));
    if (!raw) return null;
    return Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Forget the cached state of a canvas (after the server refused it). */
export function clearOfflineState(canvasId: string, mode: CanvasAuthority["mode"] = "open"): void {
  if (mode !== "open") return;
  try { window.localStorage.removeItem(OFFLINE_KEY(canvasId)); } catch { /* no storage */ }
}

export function saveOfflineState(canvasId: string, doc: Y.Doc, mode: CanvasAuthority["mode"] = "open"): void {
  if (mode !== "open") return;
  try {
    let state = Y.encodeStateAsUpdate(doc);
    // Another tab may have saved offline edits since this doc loaded. Merge snapshots
    // (including deletions) instead of overwriting the other tab's update.
    const cached = loadOfflineState(canvasId);
    if (cached) {
      try {
        state = Y.mergeUpdates([state, cached]);
      } catch {
        // Replace an unreadable Yjs cache with the current state.
      }
    }
    const encoded = toBase64(state);
    if (encoded.length > OFFLINE_MAX_CHARS) return;
    window.localStorage.setItem(OFFLINE_KEY(canvasId), encoded);
  } catch {
    // no storage or quota: the server copy is the only copy
  }
}

export function useCanvasDoc(canvasId: string, injected?: Y.Doc, authority?: CanvasAuthority): { doc: Y.Doc | null; status: SyncStatus; refusal: SyncRefusal | null } {
  const {workspaceId,userId,mode}=authority ?? {};
  const key=JSON.stringify([workspaceId,userId,canvasId,mode]);
  const [state,setState]=useState<{key:string;doc:Y.Doc|null;status:SyncStatus}>({key,doc:null,status:"connecting"});
  // Bumped after a refusal: the effect below runs again and builds a fresh doc and provider.
  const [epoch,setEpoch]=useState(0);
  const [refusal,setRefusal]=useState<{key:string;value:SyncRefusal}|null>(null);
  const refusedAt=useRef<{key:string;times:number[]}>({key,times:[]});
  // The key whose next run recovers from a refusal: it boots from the server only.
  const recovering=useRef<string|null>(null);
  useEffect(()=>{
    if (injected || !workspaceId || !userId || !mode) return;
    const url=syncUrl();
    if (!url) { setState({key,doc:null,status:"disconnected"}); return; }
    const name=canvasDocName(workspaceId,canvasId);
    const doc=createCanvasDoc(), abort=new AbortController();
    const recovery=recovering.current===key;
    recovering.current=null;
    const cached=recovery?null:loadOfflineState(name,mode);
    if (cached) {
      try { Y.applyUpdate(doc,cached,OFFLINE_ORIGIN); } catch { /* corrupt cache */ }
    }
    let alive=true, saveTimer:ReturnType<typeof setTimeout>|undefined;
    let provider:HocuspocusProvider|undefined;
    let retryTimer:ReturnType<typeof setTimeout>|undefined,retryDelay=500;
    // The backoff resets only after a sync has held: "synced" arrives before the server has checked this tab's own
    // state, so a close right after it (1013, lookup outage) must keep backing off (review S1 WARN 1).
    let steadyTimer:ReturnType<typeof setTimeout>|undefined;
    let grantFailure:"refused"|"transient"|null=null;
    let socketConnected=false;
    const flush=()=>{
      clearTimeout(saveTimer);
      saveTimer=undefined;
      saveOfflineState(name,doc,mode);
    };
    const onUpdate=()=>{if(saveTimer===undefined) saveTimer=setTimeout(flush,400);};
    if (mode==="open") {
      doc.on("update",onUpdate);
      window.addEventListener("pagehide",flush);
    }
    const publish=(status:SyncStatus,visible=mode==="open" || status==="synced")=>{
      if(alive) setState({key,status,doc:visible?doc:null});
    };
    const dispose=(denied=false,keep=true)=>{
      if(!alive) return;
      if(denied) setState({key,status:"disconnected",doc:null});
      alive=false;
      abort.abort();
      clearTimeout(retryTimer);
      clearTimeout(steadyTimer);
      if(mode==="open"){
        window.removeEventListener("pagehide",flush);
        doc.off("update",onUpdate);
        if(keep) flush();
        else { clearTimeout(saveTimer); clearOfflineState(name,mode); }
      }
      provider?.destroy();
      doc.destroy();
    };
    // The server refused an update from this doc. Nothing it has not accepted is kept: no cache write (a save merges
    // with the cache, so the cache is removed instead), a fresh doc loads the server state. Bounded per minute.
    const refused=()=>{
      if(!alive) return;
      const now=Date.now(),log=refusedAt.current;
      const times=[...(log.key===key?log.times:[]).filter(t=>now-t<60_000),now];
      refusedAt.current={key,times};
      const stopped=times.length>MAX_REFUSALS_PER_MINUTE;
      dispose(stopped,false);
      if(!stopped) recovering.current=key;
      // The destroyed doc is never rendered again; the next run publishes the fresh one.
      if(!stopped) setState({key,status:"connecting",doc:null});
      setRefusal(r=>({key,value:{count:(r?.key===key?r.value.count:0)+1,stopped,recovered:false}}));
      if(!stopped) setEpoch(e=>e+1);
    };
    const retry=()=>{
      if(!alive||retryTimer!==undefined)return;
      publish("disconnected");
      provider?.disconnect(); // A token fetch failed on an already-open transport; connect alone would be a no-op.
      retryTimer=setTimeout(()=>{
        retryTimer=undefined;
        if(!alive)return;
        // A slow close can outlast the backoff; connect() returns early while the socket is still marked connected.
        if(socketConnected)retry();
        else void provider?.connect().catch(retry);
      },retryDelay);
      retryDelay=Math.min(retryDelay*2,8000);
    };
    publish("connecting");
    provider=new HocuspocusProvider({
      url,name,document:doc,
      token:async()=>{
        grantFailure=null;
        try{return await fetchCanvasGrant(canvasId,workspaceId,mode,abort.signal);}
        catch(error){grantFailure=error instanceof CanvasGrantRefused?"refused":"transient";throw error;}
      },
      onStatus:({status})=>{socketConnected=status==="connected";publish(status==="connected"?"connected":status==="connecting"?"connecting":"disconnected");},
      onSynced:({state:synced})=>{
        if(!synced)return;
        clearTimeout(steadyTimer);
        steadyTimer=setTimeout(()=>{retryDelay=500;},STEADY_MS);
        publish("synced");
        // The fresh doc of a recovery now shows the server's version.
        if(recovery&&alive)setRefusal(r=>r?.key===key&&!r.value.recovered?{key,value:{...r.value,recovered:true}}:r);
      },
      onAuthenticationFailed:()=>{if(grantFailure==="transient")retry();else dispose(true);},
      onClose:({event})=>{
        if(event.reason==="Canvas authority ended")dispose(true);
        else if(event.reason===UPDATE_REFUSED_REASON)refused();
        else{
          clearTimeout(steadyTimer);
          // 1013: the server could not check the update (item lookup down). Same replica, the hook's own backoff;
          // the provider's fixed one-second reconnect would hammer the server for as long as the outage lasts.
          if(event.code===1013)retry();
          else publish("disconnected");
        }
      },
    });
    return ()=>dispose();
  },[canvasId,injected,workspaceId,userId,mode,key,epoch]);
  const told=refusal?.key===key?refusal.value:null;
  if(injected)return {doc:injected,status:"local",refusal:null};
  // A previous actor's document is never returned during the render before effect cleanup.
  return state.key===key?{doc:state.doc,status:state.status,refusal:told}:{doc:null,status:"connecting",refusal:null};
}

/** Item nodes of the doc, re-read after each update (a canvas holds hundreds, not millions). */
export function useItemNodes(doc: Y.Doc | null): CanvasItemNode[] {
  const cache = useRef<{ doc: Y.Doc | null; nodes: CanvasItemNode[] }>({ doc: null, nodes: [] });
  const store = useMemo(() => {
    const read = () => {
      if (!doc) return EMPTY;
      if (cache.current.doc !== doc) cache.current = { doc, nodes: listItemNodes(doc) };
      return cache.current.nodes;
    };
    return {
      subscribe(cb: () => void) {
        if (!doc) return () => {};
        const onUpdate = () => {
          cache.current = { doc, nodes: listItemNodes(doc) };
          cb();
        };
        doc.on("update", onUpdate);
        // An update between the first render's read and this subscribe fired no event: re-read once now.
        const fresh = listItemNodes(doc);
        if (cache.current.doc !== doc || JSON.stringify(fresh) !== JSON.stringify(cache.current.nodes)) {
          cache.current = { doc, nodes: fresh };
          cb();
        }
        return () => doc.off("update", onUpdate);
      },
      read,
    };
  }, [doc]);
  return useSyncExternalStore(store.subscribe, store.read, () => EMPTY);
}

const EMPTY: CanvasItemNode[] = [];
