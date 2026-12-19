import { SAVED_ITEMS_MAX } from "@stash/schema";
import { useEffect, useSyncExternalStore } from "react";
import { api } from "@/library/api-client";

type Load = (ids: readonly string[]) => Promise<{ itemId: string; boardIds: string[] }[]>;
let saved = new Map<string, ReadonlySet<string>>(), asked = new Set<string>();
const listeners = new Set<() => void>(), writes = new Map<string, number>();
const emit = () => { for (const l of listeners) l(); };

async function loadSaved(ids: readonly string[], load: Load): Promise<void> {
  for (let i = 0; i < ids.length; i += SAVED_ITEMS_MAX) {
    const chunk = ids.slice(i, i + SAVED_ITEMS_MAX), seen = new Map(chunk.map((id) => [id, writes.get(id) ?? 0]));
    chunk.forEach((id) => asked.add(id));
    let rows: { itemId: string; boardIds: string[] }[];
    try { rows = await load(chunk); } catch { chunk.forEach((id) => asked.delete(id)); continue; }
    const byId = new Map(rows.map((r) => [r.itemId, r.boardIds])), next = new Map(saved);
    for (const id of chunk) {
      if ((writes.get(id) ?? 0) !== seen.get(id)) continue;
      const boards = byId.get(id);
      if (boards?.length) next.set(id, new Set(boards)); else next.delete(id);
    }
    saved = next; emit();
  }
}

export const hydrateSaved = (itemIds: readonly string[], load: Load = api.savedBoards) => loadSaved([...new Set(itemIds)].filter((id) => !asked.has(id)), load);
export const refreshSaved = (itemIds: readonly string[], load: Load = api.savedBoards) => loadSaved([...new Set(itemIds)], load);
export function useHydrateSaved(itemIds: readonly string[]) {
  const key = itemIds.join("\n");
  useEffect(() => { if (key) void hydrateSaved(key.split("\n")); }, [key]);
}

export function markSaved(boardId: string, itemIds: readonly string[]) {
  const next = new Map(saved);
  for (const id of itemIds) { next.set(id, new Set([...(next.get(id) ?? []), boardId])); writes.set(id, (writes.get(id) ?? 0) + 1); }
  saved = next; emit();
}

export const savedTo = (map: ReadonlyMap<string, ReadonlySet<string>>, boardId: string, itemIds: readonly string[]) =>
  itemIds.length > 0 && itemIds.every((id) => map.get(id)?.has(boardId));

export const useSaved = (): ReadonlyMap<string, ReadonlySet<string>> =>
  useSyncExternalStore((l) => (listeners.add(l), () => void listeners.delete(l)), () => saved, () => saved);

export function resetSaved() { saved = new Map(); asked = new Set(); writes.clear(); emit(); }
