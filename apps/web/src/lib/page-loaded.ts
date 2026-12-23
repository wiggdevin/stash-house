"use client";
import { useSyncExternalStore } from "react";

const loadListeners = new Set<() => void>();
function subscribeLoad(cb: () => void) {
  if (typeof window === "undefined" || document.readyState === "complete") return () => {};
  if (!loadListeners.size) window.addEventListener("load", () => { for (const l of [...loadListeners]) l(); loadListeners.clear(); }, { once: true });
  loadListeners.add(cb);
  return () => { loadListeners.delete(cb); };
}
/** True once the window load event has fired. Tile players (full GIFs, videos) wait for it so the page's posters load first. */
export const usePageLoaded = () => useSyncExternalStore(subscribeLoad, () => document.readyState === "complete", () => false);
