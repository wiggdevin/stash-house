"use client";
import { listLivePanels } from "@stash/doc";
import type { LivePanelNode } from "@stash/schema";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type * as Y from "yjs";

export function useDocSnapshot<T>(doc: Y.Doc | null, read: () => T, fallback: T): T {
  const cache = useRef<{ doc: Y.Doc | null; read: (() => T) | null; key: string; val: T }>({ doc: null, read: null, key: "", val: fallback });
  const store = useMemo(() => {
    const refresh = () => {
      if (!doc) return false;
      const val = read();
      const key = JSON.stringify(val);
      if (cache.current.doc === doc && cache.current.read === read && cache.current.key === key) return false;
      cache.current = { doc, read, key, val };
      return true;
    };
    return {
      subscribe(cb: () => void) {
        if (!doc) return () => {};
        const onUpdate = () => refresh() && cb();
        doc.on("update", onUpdate);
        if (refresh()) cb();
        return () => doc.off("update", onUpdate);
      },
      get() {
        if (!doc) return fallback;
        if (cache.current.doc !== doc || cache.current.read !== read) refresh();
        return cache.current.val;
      },
    };
  }, [doc, read, fallback]);
  return useSyncExternalStore(store.subscribe, store.get, () => fallback);
}

const NONE: LivePanelNode[] = [];

export function useLivePanels(doc: Y.Doc | null): LivePanelNode[] {
  const read = useCallback(() => {
    const panels = doc ? listLivePanels(doc) : NONE;
    return panels.length ? panels : NONE;
  }, [doc]);
  return useDocSnapshot(doc, read, NONE);
}
