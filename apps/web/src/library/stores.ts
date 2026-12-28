import type { Save } from "@stash/schema";
import { useMemo, useSyncExternalStore } from "react";
import { DEFAULT_MASONRY, type MasonrySettings } from "./masonry";

function createStore<T>(initial: T) {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(next: T | ((prev: T) => T)) {
      const v = typeof next === "function" ? (next as (p: T) => T)(value) : next;
      if (!Object.is(v, value)) { value = v; for (const s of subs) s(); }
    },
    subscribe(fn: () => void) { subs.add(fn); return () => void subs.delete(fn); },
  };
}
const useStore = <T,>(store: ReturnType<typeof createStore<T>>, serverValue?: T): T => useSyncExternalStore(store.subscribe, store.get, () => serverValue ?? store.get());

export const gridOrder = createStore<readonly string[]>([]);
export function neighbourIds(id: string): { prev: string | null; next: string | null } {
  const ids = gridOrder.get(), i = ids.indexOf(id);
  return i < 0 ? { prev: null, next: null } : { prev: ids[i - 1] ?? null, next: ids[i + 1] ?? null };
}

export const selection = createStore<{ active: boolean; ids: readonly string[]; saves?: readonly Save[] }>({ active: false, ids: [] });
export const useSelection = () => useStore(selection);
export const toggleSelectMode = () => selection.set((s) => ({ active: !s.active, ids: s.active ? [] : s.ids }));
export const toggleSelected = (id: string) => selection.set((s) => ({ ...s, ids: s.ids.includes(id) ? s.ids.filter((x) => x !== id) : [...s.ids, id] }));
export const clearSelection = () => selection.set({ active: false, ids: [] });

const SETTINGS_KEY = "stash.grid.settings";
function readSettings(): MasonrySettings {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage.getItem(SETTINGS_KEY) : null;
    if (!raw) return DEFAULT_MASONRY;
    const v = JSON.parse(raw) as Partial<MasonrySettings>;
    const ok = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 1;
    return { columnsRatio: ok(v.columnsRatio) ? v.columnsRatio : 0.5, spacingRatio: ok(v.spacingRatio) ? v.spacingRatio : 0.75 };
  } catch { return DEFAULT_MASONRY; }
}
const gridSettings = createStore<MasonrySettings>(DEFAULT_MASONRY);
let settingsLoaded = false;
export function useGridSettings(): MasonrySettings {
  if (!settingsLoaded && typeof window !== "undefined") { settingsLoaded = true; queueMicrotask(() => gridSettings.set(readSettings())); }
  return useStore(gridSettings, DEFAULT_MASONRY);
}
export function nudgeColumns(delta: number): void {
  gridSettings.set((s) => {
    const next = { ...s, columnsRatio: Math.min(1, Math.max(0, Math.round((s.columnsRatio + delta) * 100) / 100)) };
    try { window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(next)); } catch { /* storage blocked */ }
    return next;
  });
}

export const infoPanel = createStore<boolean>(true);
export const useInfoPanel = () => useStore(infoPanel, true);

export type TrayMode = "Filters" | "Colour" | "View";
export function useTrayMode(viewer: string, filters: boolean) {
  const key = `stash.tray.${filters ? "library" : "board"}.${viewer}`;
  const initial = filters ? "Filters" : "View";
  const store = useMemo(() => {
    let saved = null;
    try { if (typeof window !== "undefined") saved = window.localStorage.getItem(key); } catch { /* storage blocked */ }
    const open = filters ? saved !== "closed" : saved === "open";
    return createStore<TrayMode | null>(open ? initial : null);
  }, [key, initial, filters]);
  const snapshot = useSyncExternalStore<TrayMode | null | undefined>(store.subscribe, store.get, () => undefined);
  function setMode(next: TrayMode | null) {
    store.set(next);
    try { window.localStorage.setItem(key, next ? "open" : "closed"); } catch { /* storage blocked */ }
  }
  return { mode: snapshot === undefined ? initial : snapshot, setMode, key, hydrating: snapshot === undefined };
}
