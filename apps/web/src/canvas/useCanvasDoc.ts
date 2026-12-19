"use client";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, listItemNodes, OFFLINE_CACHE_MAX_CHARS, UPDATE_REFUSED_REASON } from "@stash/doc";
import type { CanvasItemNode } from "@stash/schema";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as Y from "yjs";
import { SYNC_URL } from "./index";
import { CANVAS_SYNC_ATTRIBUTE, chooseCanvasSyncUrl } from "./sync-address";
import { CanvasGrantRefused, fetchCanvasGrant, type CanvasAuthority } from "./sync-grant";

export type SyncStatus = "local" | "connecting" | "connected" | "syncing" | "synced" | "disconnected";

class CanvasProvider extends HocuspocusProvider {
  override startSync() {
    const queued = this.unsyncedChanges;
    super.startSync();
    this.unsyncedChanges += queued;
  }
  override onClose() {
    this.unsyncedChanges = 0;
    super.onClose();
  }
}

export const OFFLINE_SAVE_FAILED_MESSAGE = "This tab's offline copy could not be saved. Closing this tab while offline will lose unsent edits.";
const OVERSIZED_CHANGE_MESSAGE = "The change was too large to save.";
const OVERSIZED_SYNC_MESSAGE = "The change was too large to save. Some unsent edits may have been lost.";
export const REFUSED_PENDING_MESSAGE = "The server refused the latest changes from this tab. They and any unsaved offline changes to this canvas in this browser were not kept. Reconnecting to load the saved canvas…";
export const REFUSED_MESSAGE = "The server refused the latest changes from this tab. They and any unsaved offline changes to this canvas in this browser were not kept. The canvas now shows the saved version.";
export const REFUSED_STOPPED_MESSAGE = "The server keeps refusing changes from this tab, so syncing has stopped. Reload the page.";
export const MAX_REFUSALS_PER_MINUTE = 3;
const STEADY_MS = 5000;
const OFFLINE_ORIGIN = "offline-cache";
const OFFLINE_KEY = (canvasId: string) => `stash:canvas-state:${canvasId}`;
type SyncRefusal = Readonly<{ count: number; stopped: boolean; recovered: boolean; message?: string }>;

export function syncUrl(legacyOverride?: string): string | null {
  if (typeof document === "undefined" || typeof window === "undefined") return legacyOverride ?? SYNC_URL;
  const policy = document.documentElement.getAttribute(CANVAS_SYNC_ATTRIBUTE);
  return chooseCanvasSyncUrl(window.location.origin, policy, policy === null ? legacyOverride ?? SYNC_URL : SYNC_URL);
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function loadOfflineState(canvasId: string, mode: CanvasAuthority["mode"] = "open"): Uint8Array | null {
  if (mode !== "open") return null;
  try {
    const raw = window.localStorage.getItem(OFFLINE_KEY(canvasId));
    return raw ? Uint8Array.from(atob(raw), (c) => c.charCodeAt(0)) : null;
  } catch {
    return null;
  }
}

function clearOfflineState(canvasId: string, mode: CanvasAuthority["mode"] = "open"): void {
  if (mode !== "open") return;
  try { window.localStorage.removeItem(OFFLINE_KEY(canvasId)); } catch { /* no storage */ }
}

export function saveOfflineState(canvasId: string, doc: Y.Doc, mode: CanvasAuthority["mode"] = "open"): boolean {
  if (mode !== "open") return true;
  try {
    let state = Y.encodeStateAsUpdate(doc);
    const cached = loadOfflineState(canvasId);
    if (cached) {
      try { state = Y.mergeUpdates([state, cached]); } catch { /* replace unreadable cache */ }
    }
    const encoded = toBase64(state);
    if (encoded.length > OFFLINE_CACHE_MAX_CHARS) return false;
    window.localStorage.setItem(OFFLINE_KEY(canvasId), encoded);
    return true;
  } catch {
    return false;
  }
}

export function useCanvasDoc(canvasId: string, injected?: Y.Doc, authority?: CanvasAuthority): {
  doc: Y.Doc | null; status: SyncStatus; refusal: SyncRefusal | null; offlineSaveFailed: boolean;
} {
  const { workspaceId, userId, mode } = authority ?? {};
  const key = JSON.stringify([workspaceId, userId, canvasId, mode]);
  const [state, setState] = useState<{ key: string; doc: Y.Doc | null; status: SyncStatus }>({ key, doc: null, status: "connecting" });
  const [epoch, setEpoch] = useState(0);
  const [refusal, setRefusal] = useState<{ key: string; value: SyncRefusal } | null>(null);
  const [offlineFailureKey, setOfflineFailureKey] = useState<string | null>(null);
  const refusedAt = useRef<{ key: string; times: number[] }>({ key, times: [] });
  const recovering = useRef<{ key: string; update?: Uint8Array } | null>(null);

  useEffect(() => {
    if (injected || !workspaceId || !userId || !mode) return;
    const url = syncUrl();
    if (!url) return setState({ key, doc: null, status: "disconnected" });
    const name = canvasDocName(workspaceId, canvasId);
    const doc = createCanvasDoc(), checkpoint = createCanvasDoc(), abort = new AbortController();
    const recovery = recovering.current?.key === key ? recovering.current : null;
    recovering.current = null;
    const initial = recovery ? recovery.update : loadOfflineState(name, mode);
    if (initial) {
      try {
        Y.applyUpdate(doc, initial, OFFLINE_ORIGIN);
        Y.applyUpdate(checkpoint, initial, OFFLINE_ORIGIN);
      } catch { /* corrupt cache */ }
    }
    const maxUpdateBytes = 4 * 1024 * 1024 - name.length - (name.length < 128 ? 7 : 8);
    let alive = true, socketConnected = false, retryDelay = 500;
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let steadyTimer: ReturnType<typeof setTimeout> | undefined;
    let grantFailure: "refused" | "transient" | null = null;
    let provider: HocuspocusProvider | undefined;

    const guard = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    const flush = () => {
      clearTimeout(saveTimer);
      saveTimer = undefined;
      const saved = saveOfflineState(name, doc, mode);
      if (alive) setOfflineFailureKey(saved ? null : key);
    };
    const publish = (status: SyncStatus, visible = mode === "open" || status === "synced") => {
      if (alive) setState({ key, status, doc: visible ? doc : null });
    };
    const publishSync = () => publish(provider?.hasUnsyncedChanges ? "syncing" : "synced", true);
    const dispose = (denied = false, cache: "save" | "clear" | "skip" = "save") => {
      if (!alive) return;
      if (denied) setState({ key, status: "disconnected", doc: null });
      alive = false;
      window.removeEventListener("beforeunload", guard);
      abort.abort();
      clearTimeout(retryTimer);
      clearTimeout(steadyTimer);
      doc.off("update", onUpdate);
      if (mode === "open") {
        window.removeEventListener("pagehide", flush);
        clearTimeout(saveTimer);
        if (cache === "save") flush();
        if (cache === "clear") (clearOfflineState(name, mode), setOfflineFailureKey(null));
      }
      provider?.destroy();
      doc.destroy();
      checkpoint.destroy();
    };
    const refused = (kind: "invalid" | "local-size" | "server-size" = "invalid") => {
      if (!alive) return;
      let stopped = false;
      if (kind === "local-size") {
        recovering.current = { key, update: Y.encodeStateAsUpdate(checkpoint) };
        setOfflineFailureKey(saveOfflineState(name, checkpoint, mode) ? null : key);
      } else {
        const now = Date.now(), log = refusedAt.current;
        const times = [...(log.key === key ? log.times : []).filter((t) => now - t < 60_000), now];
        refusedAt.current = { key, times };
        stopped = times.length > MAX_REFUSALS_PER_MINUTE;
        if (!stopped) {
          const cached = kind === "server-size" ? loadOfflineState(name, mode) : null;
          recovering.current = { key, update: cached && cached.byteLength <= maxUpdateBytes ? cached : undefined };
        }
      }
      dispose(stopped, kind === "invalid" ? "clear" : "skip");
      if (!stopped) setState({ key, status: "connecting", doc: null });
      const message = kind === "local-size" ? OVERSIZED_CHANGE_MESSAGE : kind === "server-size" ? OVERSIZED_SYNC_MESSAGE : undefined;
      setRefusal((r) => ({ key, value: { count: (r?.key === key ? r.value.count : 0) + 1, stopped, recovered: false, ...(message ? { message } : {}) } }));
      if (!stopped) setEpoch((e) => e + 1);
    };
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin !== provider && update.byteLength > maxUpdateBytes) return refused("local-size");
      if (origin !== provider) window.addEventListener("beforeunload", guard);
      Y.applyUpdate(checkpoint, update);
      if (mode === "open" && saveTimer === undefined) saveTimer = setTimeout(flush, 400);
    };
    const retry = () => {
      if (!alive || retryTimer !== undefined) return;
      publish("disconnected");
      provider?.disconnect();
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (!alive) return;
        if (socketConnected) retry();
        else void provider?.connect().catch(retry);
      }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 8000);
    };
    doc.on("update", onUpdate);
    if (mode === "open") window.addEventListener("pagehide", flush);
    publish("connecting");
    provider = new CanvasProvider({
      url, name, document: doc,
      token: async () => {
        grantFailure = null;
        try { return await fetchCanvasGrant(canvasId, workspaceId, mode, abort.signal); }
        catch (error) { grantFailure = error instanceof CanvasGrantRefused ? "refused" : "transient"; throw error; }
      },
      onStatus: ({ status }) => {
        socketConnected = status === "connected";
        publish(status === "connected" ? "connected" : status === "connecting" ? "connecting" : "disconnected");
      },
      onSynced: ({ state: synced }) => {
        if (!synced) return;
        clearTimeout(steadyTimer);
        steadyTimer = setTimeout(() => { retryDelay = 500; }, STEADY_MS);
        publishSync();
        if (recovery && alive) setRefusal((r) => (r?.key === key && !r.value.recovered ? { key, value: { ...r.value, recovered: true } } : r));
      },
      onUnsyncedChanges: ({ number }) => {
        if (!alive) return;
        if (number === 0) window.removeEventListener("beforeunload", guard);
        if (provider?.isSynced && number <= 1) publishSync();
      },
      onAuthenticationFailed: () => { if (grantFailure === "transient") retry(); else dispose(true); },
      onClose: ({ event }) => {
        if (event.reason === "Canvas authority ended") dispose(true);
        else if (event.reason === UPDATE_REFUSED_REASON) refused();
        else if (event.code === 1009 || event.reason === "Message Too Big") refused("server-size");
        else {
          clearTimeout(steadyTimer);
          if (event.code === 1013) retry();
          else publish("disconnected");
        }
      },
    });
    return () => dispose();
  }, [canvasId, injected, workspaceId, userId, mode, key, epoch]);

  const told = refusal?.key === key ? refusal.value : null;
  if (injected) return { doc: injected, status: "local", refusal: null, offlineSaveFailed: false };
  return state.key === key
    ? { doc: state.doc, status: state.status, refusal: told, offlineSaveFailed: !!state.doc && offlineFailureKey === key }
    : { doc: null, status: "connecting", refusal: null, offlineSaveFailed: false };
}

const EMPTY: CanvasItemNode[] = [];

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
        const onUpdate = () => { cache.current = { doc, nodes: listItemNodes(doc) }; cb(); };
        doc.on("update", onUpdate);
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
