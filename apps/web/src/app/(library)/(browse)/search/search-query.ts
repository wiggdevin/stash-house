import { ItemKindSchema, type ListItemsQuery } from "@stash/schema";
import type { LibraryFilterValue } from "@/favorites/LibraryFilters";
import { browseQuery } from "@/library/browse-query";
import { queryString } from "@/library/maker-api";

export type SearchParamsInput = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export interface SearchState {
  q: string;
  filters: LibraryFilterValue;
  extra?: Omit<ListItemsQuery, "q" | "kind" | "board" | "favorite" | "limit" | "cursor">;
}

export function parseSearchParams(sp: SearchParamsInput): SearchState {
  const board = first(sp.board)?.trim();
  const { q: _q, kind: _kind, board: _board, favorite: _favorite, ...extra } = browseQuery(sp);
  return {
    q: (first(sp.q) ?? "").trim(),
    ...(Object.keys(extra).length ? { extra } : {}),
    filters: { favorite: first(sp.favorite) === "1", board: board || null, kind: ItemKindSchema.safeParse(first(sp.kind)).data ?? null },
  };
}

export function searchHref({ q, filters, extra }: SearchState): string {
  const p = new URLSearchParams();
  if (q) p.set("q", q);
  if (filters.favorite) p.set("favorite", "1");
  if (filters.board) p.set("board", filters.board);
  if (filters.kind) p.set("kind", filters.kind);
  for (const [k, v] of new URLSearchParams(queryString(extra ?? {}))) p.set(k, v);
  const s = p.toString();
  return s ? `/search?${s}` : "/search";
}

export const itemsQueryFor = ({ q, filters, extra }: SearchState, limit = 60): ListItemsQuery => ({
  ...extra, q: q || undefined, kind: filters.kind ?? undefined, board: filters.board ?? undefined, favorite: filters.favorite ? "1" : undefined, limit,
});

export function emptyText({ q, filters, extra }: SearchState): string {
  if (q) return `No results for “${q}”.`;
  return filters.favorite && !filters.board && !filters.kind && !extra?.type ? "No favourites yet. Star an item to keep it here." : "Nothing matches these filters.";
}
