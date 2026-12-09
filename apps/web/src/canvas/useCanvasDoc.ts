"use client";
/**
 * One canvas doc per mounted host: a Y.Doc bound to `project:<canvasId>` on the sync server through
 * @hocuspocus/provider, plus an external store that re-reads the item nodes after every doc update.
 * Tests inject a local doc (no provider).
 *
 * Edits made while the sync server is away live only in the Y.Doc. So the doc state is also kept in this browser's
 * localStorage (per canvas): it is written shortly after each update, on pagehide and on unmount, and applied before
 * the provider connects, so a reload or a closed tab does not drop offline edits. Yjs merges it with the server state.
 */
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, listItemNodes } from "@stash/doc";
import type { CanvasItemNode } from "@stash/schema";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as Y from "yjs";
import { SYNC_URL } from "./index";

export type SyncStatus = "local" | "connecting" | "connected" | "synced" | "disconnected";

/** NEXT_PUBLIC_STASH_SYNC_URL, else the SYNC_URL default (the local sync server on 5331). */
export const syncUrl = (): string => SYNC_URL;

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
export function loadOfflineState(canvasId: string): Uint8Array | null {
  try {
    const raw = window.localStorage.getItem(OFFLINE_KEY(canvasId));
    if (!raw) return null;
    return Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export function saveOfflineState(canvasId: string, doc: Y.Doc): void {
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

export function useCanvasDoc(canvasId: string, injected?: Y.Doc): { doc: Y.Doc | null; status: SyncStatus } {
  const [state, setState] = useState<{ doc: Y.Doc | null; status: SyncStatus }>(() =>
    injected ? { doc: injected, status: "local" } : { doc: null, status: "connecting" },
  );
  useEffect(() => {
    if (injected) {
      setState({ doc: injected, status: "local" });
      return;
    }
    const doc = createCanvasDoc();
    const cached = loadOfflineState(canvasId);
    if (cached) {
      try {
        Y.applyUpdate(doc, cached, OFFLINE_ORIGIN);
      } catch {
        // a corrupt cache is ignored; the server state still loads
      }
    }
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(saveTimer);
      saveTimer = undefined;
      saveOfflineState(canvasId, doc);
    };
    const onUpdate = () => {
      if (saveTimer === undefined) saveTimer = setTimeout(flush, 400);
    };
    doc.on("update", onUpdate);
    window.addEventListener("pagehide", flush);
    let alive = true;
    const set = (status: SyncStatus) => alive && setState((s) => (s.status === status && s.doc === doc ? s : { doc, status }));
    setState({ doc, status: "connecting" });
    const provider = new HocuspocusProvider({
      url: syncUrl(),
      name: canvasDocName(canvasId),
      document: doc,
      onStatus: ({ status }) => set(status === "connected" ? "connected" : status === "connecting" ? "connecting" : "disconnected"),
      onSynced: ({ state: synced }) => synced && set("synced"),
    });
    return () => {
      alive = false;
      window.removeEventListener("pagehide", flush);
      doc.off("update", onUpdate);
      flush();
      provider.destroy();
      doc.destroy();
    };
  }, [canvasId, injected]);
  return state;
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
