"use client";
/** Note and checklist cards on a canvas (W3 cards slice 1), re-read after each doc update; the same array until a card changes. */
import { listCards } from "@stash/doc";
import type { CanvasCardNode } from "@stash/schema";
import { useMemo, useRef, useSyncExternalStore } from "react";
import type * as Y from "yjs";

const NONE: CanvasCardNode[] = [];

export function useCanvasCards(doc: Y.Doc | null): CanvasCardNode[] {
  const cache = useRef<{ doc: Y.Doc | null; key: string; cards: CanvasCardNode[] }>({ doc: null, key: "[]", cards: NONE });
  const store = useMemo(() => {
    const refresh = () => {
      if (!doc) return false;
      const cards = listCards(doc);
      const key = JSON.stringify(cards);
      if (cache.current.doc === doc && cache.current.key === key) return false;
      cache.current = { doc, key, cards: cards.length ? cards : NONE };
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
        return cache.current.cards;
      },
    };
  }, [doc]);
  return useSyncExternalStore(store.subscribe, store.read, () => NONE);
}
