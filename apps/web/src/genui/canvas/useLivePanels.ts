"use client";
/** Pinned panels on a canvas, re-read after each doc update; the same array until a panel changes. */
import { listLivePanels } from "@stash/doc";
import type { LivePanelNode } from "@stash/schema";
import { useMemo, useRef, useSyncExternalStore } from "react";
import type * as Y from "yjs";

const NONE: LivePanelNode[] = [];

export function useLivePanels(doc: Y.Doc | null): LivePanelNode[] {
  const cache = useRef<{ doc: Y.Doc | null; key: string; panels: LivePanelNode[] }>({ doc: null, key: "[]", panels: NONE });
  const store = useMemo(() => {
    const refresh = () => {
      if (!doc) return false;
      const panels = listLivePanels(doc);
      const key = JSON.stringify(panels);
      if (cache.current.doc === doc && cache.current.key === key) return false;
      cache.current = { doc, key, panels: panels.length ? panels : NONE };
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
      read() {
        if (!doc) return NONE;
        if (cache.current.doc !== doc) refresh();
        return cache.current.panels;
      },
    };
  }, [doc]);
  return useSyncExternalStore(store.subscribe, store.read, () => NONE);
}
