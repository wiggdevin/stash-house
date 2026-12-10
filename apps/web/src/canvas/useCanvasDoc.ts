"use client";
/**
 * One canvas doc per mounted host: a Y.Doc bound to its workspace-scoped name on the sync server through
 * @hocuspocus/provider, plus an external store that re-reads the item nodes after every doc update.
 * Tests inject a local doc (no provider).
 *
 * Edits made while the sync server is away live only in the Y.Doc. In open mode only, doc state is also kept in this browser's
 * localStorage (per canvas): it is written shortly after each update, on pagehide and on unmount, and applied before
 * the provider connects, so a reload or a closed tab does not drop offline edits. Yjs merges it with the server state.
 */
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, listItemNodes } from "@stash/doc";
import type { CanvasItemNode } from "@stash/schema";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as Y from "yjs";
import { SYNC_URL } from "./index";
import { CANVAS_SYNC_ATTRIBUTE, chooseCanvasSyncUrl } from "./sync-address";
import { CanvasGrantRefused, fetchCanvasGrant, type CanvasAuthority } from "./sync-grant";

export type SyncStatus = "local" | "connecting" | "connected" | "synced" | "disconnected";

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

export function useCanvasDoc(canvasId: string, injected?: Y.Doc, authority?: CanvasAuthority): { doc: Y.Doc | null; status: SyncStatus } {
  const {workspaceId,userId,mode}=authority ?? {};
  const key=JSON.stringify([workspaceId,userId,canvasId,mode]);
  const [state,setState]=useState<{key:string;doc:Y.Doc|null;status:SyncStatus}>({key,doc:null,status:"connecting"});
  useEffect(()=>{
    if (injected || !workspaceId || !userId || !mode) return;
    const url=syncUrl();
    if (!url) { setState({key,doc:null,status:"disconnected"}); return; }
    const name=canvasDocName(workspaceId,canvasId);
    const doc=createCanvasDoc(), abort=new AbortController();
    const cached=loadOfflineState(name,mode);
    if (cached) {
      try { Y.applyUpdate(doc,cached,OFFLINE_ORIGIN); } catch { /* corrupt cache */ }
    }
    let alive=true, saveTimer:ReturnType<typeof setTimeout>|undefined;
    let provider:HocuspocusProvider|undefined;
    let retryTimer:ReturnType<typeof setTimeout>|undefined,retryDelay=500;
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
    const dispose=(denied=false)=>{
      if(!alive) return;
      if(denied) setState({key,status:"disconnected",doc:null});
      alive=false;
      abort.abort();
      clearTimeout(retryTimer);
      if(mode==="open"){
        window.removeEventListener("pagehide",flush);
        doc.off("update",onUpdate);
        flush();
      }
      provider?.destroy();
      doc.destroy();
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
      onSynced:({state:synced})=>{if(synced){retryDelay=500;publish("synced");}},
      onAuthenticationFailed:()=>{if(grantFailure==="transient")retry();else dispose(true);},
      onClose:({event})=>{if(event.reason==="Canvas authority ended")dispose(true);else publish("disconnected");},
    });
    return ()=>dispose();
  },[canvasId,injected,workspaceId,userId,mode,key]);
  if(injected)return {doc:injected,status:"local"};
  // A previous actor's document is never returned during the render before effect cleanup.
  return state.key===key?state:{doc:null,status:"connecting"};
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
