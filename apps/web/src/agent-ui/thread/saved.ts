import { SAVED_ITEMS_MAX } from "@stash/schema";
import { useEffect } from "react";
import { api } from "@/library/api-client";
import { createStore, useStore } from "../shared";

type Load = (ids: readonly string[]) => Promise<{ itemId: string; boardIds: string[] }[]>;
const store = createStore<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
let asked = new Set<string>();
const writes = new Map<string, number>();

async function loadSaved(ids: readonly string[], load: Load): Promise<void> {
  for (let i = 0; i < ids.length; i += SAVED_ITEMS_MAX) {
    const chunk = ids.slice(i, i + SAVED_ITEMS_MAX), seen = new Map(chunk.map((id) => [id, writes.get(id) ?? 0]));
    chunk.forEach((id) => asked.add(id));
    let rows: { itemId: string; boardIds: string[] }[];
    try { rows = await load(chunk); } catch { chunk.forEach((id) => asked.delete(id)); continue; }
    const byId = new Map(rows.map((r) => [r.itemId, r.boardIds])), next = new Map(store.get());
    for (const id of chunk) {
      if ((writes.get(id) ?? 0) !== seen.get(id)) continue;
      const boards = byId.get(id);
      if (boards?.length) next.set(id, new Set(boards)); else next.delete(id);
    }
    store.set(next);
  }
}
export const refreshSaved = (itemIds: readonly string[], load: Load = api.savedBoards) => loadSaved([...new Set(itemIds)], load);
export function useHydrateSaved(itemIds: readonly string[]) {
  const key = itemIds.join("\n");
  useEffect(() => { if (key) void loadSaved([...new Set(key.split("\n"))].filter((id) => !asked.has(id)), api.savedBoards); }, [key]);
}
export function markSaved(boardId: string, itemIds: readonly string[]) {
  const next = new Map(store.get());
  for (const id of itemIds) { next.set(id, new Set([...(next.get(id) ?? []), boardId])); writes.set(id, (writes.get(id) ?? 0) + 1); }
  store.set(next);
}
export const savedTo = (map: ReadonlyMap<string, ReadonlySet<string>>, boardId: string, itemIds: readonly string[]) => itemIds.length > 0 && itemIds.every((id) => map.get(id)?.has(boardId));
export const useSaved = () => useStore(store);
export function resetSaved() { asked = new Set(); writes.clear(); store.set(new Map()); }
