"use client";
import { appPath } from "@stash/schema";
/**
 * Favourites state (owner: Agent-C): one react-query cache of GET /api/favorites (item ids, newest first), with an
 * optimistic toggle and rollback on error. A settled toggle invalidates item lists queried with favorite=1 (the
 * library grid and the canvas tray), so a star cleared there drops the tile.
 * A failed GET leaves the set empty (stars show off); it never throws into the tree. Outside a QueryClientProvider
 * (a bare MasonryGrid) it uses a private client, so a star never breaks the grid it sits in.
 */
import { FavoriteResponseSchema, FavoritesListSchema } from "@stash/schema";
import { QueryClient, QueryClientContext, useQuery, type Query } from "@tanstack/react-query";
import { useCallback, useContext, useMemo } from "react";

export interface FavoritesApi {
  ids: ReadonlySet<string>;
  isFavorite(itemId: string): boolean;
  toggle(itemId: string): Promise<void>;
}

export const FAVORITES_KEY = ["favorites"] as const;

/** Query keys of lists that show only favourites: ["items", {favorite: "1"}] and ["canvas-tray", {favorite: "1"}]. */
export function isFavoriteListQuery(query: Pick<Query, "queryKey">): boolean {
  const [scope, params] = query.queryKey;
  return (scope === "items" || scope === "canvas-tray") && typeof params === "object" && params !== null && (params as { favorite?: unknown }).favorite === "1";
}

async function fetchFavorites(signal?: AbortSignal): Promise<string[]> {
  const res = await fetch(appPath("/api/favorites"), { signal });
  if (!res.ok) throw new Error(`GET /api/favorites failed: ${res.status}`);
  return FavoritesListSchema.parse(await res.json()).itemIds;
}

async function sendFavorite(itemId: string, on: boolean): Promise<boolean> {
  const res = await fetch(appPath(`/api/favorites/${encodeURIComponent(itemId)}`), { method: on ? "PUT" : "DELETE" });
  if (!res.ok) throw new Error(`${on ? "PUT" : "DELETE"} /api/favorites failed: ${res.status}`);
  return FavoriteResponseSchema.parse(await res.json()).favorite;
}

const EMPTY: readonly string[] = [];
/** Newest toggle per item: an older answer for the same item may not write state (newest request wins). */
const latest = new Map<string, number>();
let ticketSeq = 0;
let pending = 0;
/** Writes per item go out one at a time, in click order: the server applies them as they arrive. */
const queue = new Map<string, Promise<unknown>>();
function inOrder<T>(itemId: string, send: () => Promise<T>): Promise<T> {
  const next = (queue.get(itemId) ?? Promise.resolve()).then(send);
  const tail = next.catch(() => undefined);
  queue.set(itemId, tail);
  void tail.then(() => {
    if (queue.get(itemId) === tail) queue.delete(itemId);
  });
  return next;
}

function writeId(qc: QueryClient, itemId: string, on: boolean): void {
  qc.setQueryData<string[]>(FAVORITES_KEY, (prev = []) => {
    const rest = prev.filter((id) => id !== itemId);
    return on ? [itemId, ...rest] : rest;
  });
}

let fallback: QueryClient | null = null;

export function useFavorites(): FavoritesApi {
  const qc = useContext(QueryClientContext) ?? (fallback ??= new QueryClient());
  const { data } = useQuery({ queryKey: FAVORITES_KEY, queryFn: ({ signal }) => fetchFavorites(signal), retry: 1, staleTime: 30_000 }, qc);
  const list = data ?? EMPTY;
  const ids = useMemo<ReadonlySet<string>>(() => new Set(list), [list]);

  const toggle = useCallback(
    async (itemId: string) => {
      const was = (qc.getQueryData<string[]>(FAVORITES_KEY) ?? EMPTY).includes(itemId);
      const ticket = ++ticketSeq;
      latest.set(itemId, ticket);
      pending++;
      writeId(qc, itemId, !was);
      try {
        const now = await inOrder(itemId, () => sendFavorite(itemId, !was));
        if (latest.get(itemId) === ticket) writeId(qc, itemId, now);
      } catch (err) {
        if (latest.get(itemId) === ticket) writeId(qc, itemId, was);
        throw err;
      } finally {
        if (latest.get(itemId) === ticket) latest.delete(itemId);
        pending--;
        void qc.invalidateQueries({ predicate: isFavoriteListQuery });
        // Resync with the server once nothing is in flight (an optimistic write may have landed before the first GET).
        if (pending === 0) void qc.invalidateQueries({ queryKey: FAVORITES_KEY });
      }
    },
    [qc],
  );

  return { ids, isFavorite: (id) => ids.has(id), toggle };
}
