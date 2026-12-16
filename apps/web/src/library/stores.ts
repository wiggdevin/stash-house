/**
 * Small module-level stores (owner: A): grid order (for prev/next in the item modal, like Savee's
 * CURRENT_PAGE_GRID_ITEMS), multi-select, grid settings and the info-panel toggle. Module level because the
 * @modal slot renders outside the (library) layout tree.
 */
import type { Save } from "@stash/schema";
import { useSyncExternalStore } from "react";
import { DEFAULT_MASONRY, type MasonrySettings } from "./masonry";

function createStore<T>(initial: T) {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(next: T | ((prev: T) => T)) {
      const v = typeof next === "function" ? (next as (p: T) => T)(value) : next;
      if (Object.is(v, value)) return;
      value = v;
      for (const s of subs) s();
    },
    subscribe(fn: () => void) {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
  };
}

function useStore<T>(store: ReturnType<typeof createStore<T>>, serverValue?: T): T {
  return useSyncExternalStore(store.subscribe, store.get, () => serverValue ?? store.get());
}

// grid order ---------------------------------------------------------------
export const gridOrder = createStore<readonly string[]>([]);

export function neighbourIds(id: string): { prev: string | null; next: string | null } {
  const ids = gridOrder.get();
  const i = ids.indexOf(id);
  if (i < 0) return { prev: null, next: null };
  return { prev: ids[i - 1] ?? null, next: ids[i + 1] ?? null };
}

// selection ----------------------------------------------------------------
export interface SelectionState {
  active: boolean;
  ids: readonly string[];
  /** Exact board entries. The agent and existing item actions still get unique item ids. */
  saves?: readonly Save[];
}
export const selection = createStore<SelectionState>({ active: false, ids: [] });
export const useSelection = () => useStore(selection);

export function toggleSelectMode(): void {
  selection.set((s) => ({ active: !s.active, ids: s.active ? [] : s.ids }));
}
export function toggleSelected(id: string): void {
  selection.set((s) => ({ ...s, ids: s.ids.includes(id) ? s.ids.filter((x) => x !== id) : [...s.ids, id] }));
}
export function clearSelection(): void {
  selection.set({ active: false, ids: [] });
}

// grid settings (per viewer: localStorage, wrapped) -------------------------
const SETTINGS_KEY = "stash.grid.settings";
function readSettings(): MasonrySettings {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage.getItem(SETTINGS_KEY) : null;
    if (!raw) return DEFAULT_MASONRY;
    const v = JSON.parse(raw) as Partial<MasonrySettings>;
    const ok = (n: unknown) => typeof n === "number" && n >= 0 && n <= 1;
    return { columnsRatio: ok(v.columnsRatio) ? v.columnsRatio! : 0.5, spacingRatio: ok(v.spacingRatio) ? v.spacingRatio! : 0.75 };
  } catch {
    return DEFAULT_MASONRY;
  }
}
export const gridSettings = createStore<MasonrySettings>(DEFAULT_MASONRY);
let settingsLoaded = false;
export function useGridSettings(): MasonrySettings {
  if (!settingsLoaded && typeof window !== "undefined") {
    settingsLoaded = true;
    queueMicrotask(() => gridSettings.set(readSettings()));
  }
  return useStore(gridSettings, DEFAULT_MASONRY);
}
/** "=" fewer columns, "-" more columns (Savee grid hotkeys). */
export function nudgeColumns(delta: number): void {
  gridSettings.set((s) => {
    const next = { ...s, columnsRatio: Math.min(1, Math.max(0, Math.round((s.columnsRatio + delta) * 100) / 100)) };
    try {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    } catch {
      /* storage blocked: keep in memory */
    }
    return next;
  });
}

// info panel ---------------------------------------------------------------
export const infoPanel = createStore<boolean>(true);
export const useInfoPanel = () => useStore(infoPanel, true);
