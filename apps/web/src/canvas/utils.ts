import { useMemo, useRef, useSyncExternalStore } from "react";
import type * as Y from "yjs";

export type Listener = [EventTarget, string, EventListenerOrEventListenerObject, (AddEventListenerOptions | boolean)?];

export function on(...specs: Listener[]): () => void {
  for (const [t, ev, fn, o] of specs) t.addEventListener(ev, fn, o);
  return () => { for (const [t, ev, fn, o] of specs) t.removeEventListener(ev, fn, o); };
}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const composing = (e: { isComposing?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean } }) =>
  !!(e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229);

export const scaledSize = (n: { width: number; height: number; scaleX?: number; scaleY?: number }) => ({
  w: n.width * (n.scaleX || 1),
  h: n.height * (n.scaleY || 1),
});

export function navIndex(key: string, at: number, len: number, opts: { wrap?: boolean; vertical?: boolean } = {}): number | null {
  if (!len) return null;
  if (key === "Home") return 0;
  if (key === "End") return len - 1;
  const [prev, next] = opts.vertical ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
  const step = key === next ? 1 : key === prev ? -1 : 0;
  if (!step) return null;
  return opts.wrap !== false ? (at + step + len) % len : Math.max(0, Math.min(len - 1, at + step));
}

export function useDocStore<T>(
  doc: Y.Doc | null,
  read: (doc: Y.Doc) => T,
  empty: T,
  subscribe?: (doc: Y.Doc, cb: () => void) => () => void,
): T {
  const cache = useRef<{ doc: Y.Doc | null; key: string; value: T }>({ doc: null, key: "", value: empty });
  const readRef = useRef(read);
  readRef.current = read;
  const subRef = useRef(subscribe);
  subRef.current = subscribe;
  const store = useMemo(() => {
    const refresh = () => {
      if (!doc) return false;
      const value = readRef.current(doc), key = JSON.stringify(value);
      if (cache.current.doc === doc && cache.current.key === key) return false;
      cache.current = { doc, key, value };
      return true;
    };
    return {
      subscribe(cb: () => void) {
        if (!doc) return () => {};
        const onChange = () => { if (refresh()) cb(); };
        const off = subRef.current ? subRef.current(doc, onChange) : (doc.on("update", onChange), () => doc.off("update", onChange));
        if (refresh()) cb();
        return off;
      },
      read: () => (!doc ? empty : (cache.current.doc !== doc && refresh(), cache.current.value)),
    };
  }, [doc, empty]);
  return useSyncExternalStore(store.subscribe, store.read, () => empty);
}
