import { appPath } from "@stash/schema";
/**
 * Tray v2 queries: each tab is a base filter on GET /api/items (ListItemsQuerySchema), paged by cursor. The query key
 * stays ["canvas-tray", query] with `favorite: "1"` on favourites-only lists, so useFavorites' invalidation finds them.
 */
import { ItemsPageSchema, MADE_BOARD_ID, type ItemKind, type ItemSummary, type ItemsPage, type TrayTab } from "@stash/schema";
import type { LibraryFilterValue } from "@/favorites/LibraryFilters";

export const TRAY_PAGE = 40;

export interface TrayQuery {
  q: string;
  favorite?: "1";
  board?: string;
  kind?: string;
  kinds?: string;
}

/** Where the tray is: the tab, plus the board or kind opened inside the Boards / Kinds tabs. */
export interface TrayPlace {
  tab: TrayTab;
  board: string | null;
  kind: ItemKind | null;
}

export const TRAY_START: TrayPlace = { tab: "all", board: null, kind: null };

/** The items query for a place, or null while Boards / Kinds show their list instead of items. */
export function trayQuery(q: string, place: TrayPlace, f: LibraryFilterValue): TrayQuery | null {
  switch (place.tab) {
    case "all":
      return { q, ...(f.favorite ? { favorite: "1" } : {}), ...(f.board ? { board: f.board } : {}), ...(f.kind ? { kind: f.kind } : {}) };
    case "favourites":
      return { q, favorite: "1" };
    case "made":
      return { q, board: MADE_BOARD_ID };
    case "boards":
      return place.board ? { q, board: place.board } : null;
    case "kinds":
      return place.kind ? { q, kinds: place.kind } : null;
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

/** Endless scroll: load more once the list is within this many px of its end. */
export const NEAR_END_PX = 600;
export const nearEnd = (el: { scrollTop: number; clientHeight: number; scrollHeight: number }): boolean =>
  el.scrollHeight > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - NEAR_END_PX;

/** Read a fresh snapshot without mounting the whole library in the scrolling grid. Board order
 * (including seeded random order) is the server's, just as it is for the visible pages. */
export async function allMatches(
  query: TrayQuery,
  visible: readonly string[],
  total: number,
  signal: AbortSignal,
  progress: (count: number) => void,
) {
  const matches = new Map<string, ItemSummary>();
  const endpoint = appPath("/api/items");
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let rows = 0;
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
  // Some pages overlap, others count repeated rows in total. Never accept an incomplete tail.
  if (matches.size < visible.length || (matches.size !== total && rows !== total)) return null;
  return { items: [...matches.values()], duplicates: rows - matches.size };
}
