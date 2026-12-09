/**
 * Which result-card items this tab has saved, and to which boards (slice 2G). Every card that shows the same item reads
 * it, so a card saved in one turn shows Saved in the next. The server is the truth (saves are unique per board, item
 * and part, and a repeat POST adds nothing); this only drives the Saved state and skips a repeat request. Cards fill
 * it from `GET /api/saves?itemIds=` when they mount, so Saved survives a reload (review 2z), and the picker asks again
 * when it opens, so a save removed in another tab or client stops showing (verify round N4).
 */
import { useEffect, useSyncExternalStore } from "react";
import { SAVED_ITEMS_MAX } from "@stash/schema";
import { api } from "@/library/api-client";

let saved = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();
/** Item ids already asked of the server in this tab (a failed ask is forgotten, so the next mount asks again). */
let asked = new Set<string>();

type Load = (ids: readonly string[]) => Promise<{ itemId: string; boardIds: string[] }[]>;
/** Local writes per item id: a server answer does not overwrite an item this tab saved while the request was out. */
const writes = new Map<string, number>();

/**
 * Replace the Saved state of these items with the server's (verify round N4: a save removed elsewhere drops out), in
 * requests of at most SAVED_ITEMS_MAX. An item this tab saved while a request was out keeps its local state.
 */
async function loadSaved(ids: readonly string[], load: Load): Promise<void> {
  for (let i = 0; i < ids.length; i += SAVED_ITEMS_MAX) {
    const chunk = ids.slice(i, i + SAVED_ITEMS_MAX);
    const seen = new Map(chunk.map((id) => [id, writes.get(id) ?? 0]));
    for (const id of chunk) asked.add(id);
    let rows: { itemId: string; boardIds: string[] }[];
    try {
      rows = await load(chunk);
    } catch {
      for (const id of chunk) asked.delete(id);
      continue;
    }
    const byId = new Map(rows.map((r) => [r.itemId, r.boardIds]));
    const next = new Map(saved);
    for (const id of chunk) {
      if ((writes.get(id) ?? 0) !== seen.get(id)) continue;
      const boards = byId.get(id);
      if (boards?.length) next.set(id, new Set(boards));
      else next.delete(id);
    }
    saved = next;
    for (const l of listeners) l();
  }
}

/** Fill the Saved state of items not yet asked in this tab (cards call it on mount). */
export function hydrateSaved(itemIds: readonly string[], load: Load = api.savedBoards): Promise<void> {
  return loadSaved([...new Set(itemIds)].filter((id) => !asked.has(id)), load);
}

/** Ask again for these items (the picker calls it when it opens), so a save removed since then shows as not saved. */
export function refreshSaved(itemIds: readonly string[], load: Load = api.savedBoards): Promise<void> {
  return loadSaved([...new Set(itemIds)], load);
}

/** Ask the server which boards hold these cards' items, once per item per tab. */
export function useHydrateSaved(itemIds: readonly string[]) {
  const key = itemIds.join("\n");
  useEffect(() => {
    if (key) void hydrateSaved(key.split("\n"));
  }, [key]);
}

export function markSaved(boardId: string, itemIds: readonly string[]) {
  const next = new Map(saved);
  for (const id of itemIds) {
    next.set(id, new Set([...(next.get(id) ?? []), boardId]));
    writes.set(id, (writes.get(id) ?? 0) + 1);
  }
  saved = next;
  for (const l of listeners) l();
}

/** True when every one of `itemIds` is already saved to `boardId`. */
export function savedTo(map: ReadonlyMap<string, ReadonlySet<string>>, boardId: string, itemIds: readonly string[]) {
  return itemIds.length > 0 && itemIds.every((id) => map.get(id)?.has(boardId));
}

export function useSaved(): ReadonlyMap<string, ReadonlySet<string>> {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => saved,
    () => saved,
  );
}

/** Tests only. */
export function resetSaved() {
  saved = new Map();
  asked = new Set();
  writes.clear();
  for (const l of listeners) l();
}
