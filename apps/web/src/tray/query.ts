import { appPath, ItemsPageSchema, MADE_BOARD_ID, type ItemKind, type ItemSummary, type ItemsPage, type TrayTab } from "@stash/schema";
import type { LibraryFilterValue } from "@/favorites/LibraryFilters";

const TRAY_PAGE = 40, NEAR_END_PX = 600;
export interface TrayQuery { q: string; favorite?: "1"; board?: string; kind?: string; kinds?: string; }
export interface TrayPlace { tab: TrayTab; board: string | null; kind: ItemKind | null; }
export const TRAY_START: TrayPlace = { tab: "all", board: null, kind: null };

export function trayQuery(q: string, place: TrayPlace, f: LibraryFilterValue): TrayQuery | null {
  switch (place.tab) {
    case "all": return { q, ...(f.favorite ? { favorite: "1" } : {}), ...(f.board ? { board: f.board } : {}), ...(f.kind ? { kind: f.kind } : {}) };
    case "favourites": return { q, favorite: "1" };
    case "made": return { q, board: MADE_BOARD_ID };
    case "boards": return place.board ? { q, board: place.board } : null;
    case "kinds": return place.kind ? { q, kinds: place.kind } : null;
  }
}

export async function fetchTrayPage(query: TrayQuery, cursor: string | null, signal?: AbortSignal): Promise<ItemsPage> {
  const params = new URLSearchParams({ limit: String(TRAY_PAGE) });
  for (const [k, v] of Object.entries(query)) if (v) params.set(k, v);
  if (cursor) params.set("cursor", cursor);
  const res = await fetch(appPath(`/api/items?${params}`), { signal });
  if (!res.ok) throw new Error(`GET /api/items failed: ${res.status}`);
  const parsed = ItemsPageSchema.safeParse(await res.json());
  if (!parsed.success) throw new Error("GET /api/items: response does not match the contract");
  return parsed.data;
}

export const nearEnd = (el: { scrollTop: number; clientHeight: number; scrollHeight: number }) =>
  el.scrollHeight > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - NEAR_END_PX;

export async function allMatches(query: TrayQuery, visible: readonly string[], total: number, signal: AbortSignal, progress: (count: number) => void) {
  const matches = new Map<string, ItemSummary>(), endpoint = appPath("/api/items"), cursors = new Set<string>();
  let cursor: string | null = null, rows = 0;
  do {
    const page = await fetchTrayPage(query, cursor, signal);
    signal.throwIfAborted();
    if (appPath("/api/items") !== endpoint || page.pageInfo.total !== total) return null;
    for (const item of page.items) {
      if (matches.has(item.id)) continue;
      if (matches.size < visible.length && visible[matches.size] !== item.id) return null;
      matches.set(item.id, item);
    }
    rows += page.items.length;
    progress(matches.size);
    cursor = page.pageInfo.nextCursor;
    if (cursor !== null) {
      if (!cursor || !page.items.length || cursors.has(cursor) || cursors.size >= total) return null;
      cursors.add(cursor);
    }
  } while (cursor !== null);
  return matches.size < visible.length || (matches.size !== total && rows !== total) ? null : { items: [...matches.values()], duplicates: rows - matches.size };
}
