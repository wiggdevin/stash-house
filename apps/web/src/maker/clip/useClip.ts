"use client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { clipApi, type ClipApi } from "./client";
import { ClipController, type ClipView } from "./controller";

const editors = new WeakMap<Y.Doc, Map<string, ClipController>>();
export const clipEditor = (doc: Y.Doc, makeId: string): ClipController | undefined => editors.get(doc)?.get(makeId);

export function useClip(doc: Y.Doc, makeId: string, api: ClipApi = clipApi): { c: ClipController; view: ClipView } {
  const [c] = useState(() => new ClipController(makeId, api));
  const mounts = useRef(0);
  useEffect(() => {
    const byMake = editors.get(doc) ?? new Map<string, ClipController>();
    byMake.set(makeId, c);
    editors.set(doc, byMake);
    mounts.current++;
    void c.load();
    return () => {
      mounts.current--;
      void c.flush().finally(() => {
        if (mounts.current === 0) {
          if (byMake.get(makeId) === c) byMake.delete(makeId);
          c.stop();
        }
      });
    };
  }, [c, doc, makeId]);
  return { c, view: useSyncExternalStore(c.subscribe, c.get, c.get) };
}
