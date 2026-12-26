"use client";
import { appPath, FavoriteResponseSchema, FavoritesListSchema } from "@stash/schema";
import { QueryClient, QueryClientContext, useQuery, type Query } from "@tanstack/react-query";
import { useCallback, useContext, useMemo } from "react";
import { draftState, markKept } from "@/agent-ui/drafts";
import { invalidateLibrary } from "@/library/queries";

const FAVORITES_KEY = ["favorites"] as const;
const EMPTY: readonly string[] = [];
const latest = new Map<string, number>();
const queue = new Map<string, Promise<unknown>>();
let ticketSeq = 0;
let pending = 0;
let fallback: QueryClient | null = null;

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
  if (on) markKept([itemId]);
  return FavoriteResponseSchema.parse(await res.json()).favorite;
}

function inOrder<T>(itemId: string, send: () => Promise<T>): Promise<T> {
  const next = (queue.get(itemId) ?? Promise.resolve()).then(send);
  const tail = next.catch(() => undefined);
  queue.set(itemId, tail);
  void tail.then(() => { if (queue.get(itemId) === tail) queue.delete(itemId); });
  return next;
}

function writeId(qc: QueryClient, itemId: string, on: boolean): void {
  qc.setQueryData<string[]>(FAVORITES_KEY, (prev = []) => {
    const rest = prev.filter((id) => id !== itemId);
    return on ? [itemId, ...rest] : rest;
  });
}

export function useFavorites() {
  const qc = useContext(QueryClientContext) ?? (fallback ??= new QueryClient());
  const { data } = useQuery({ queryKey: FAVORITES_KEY, queryFn: ({ signal }) => fetchFavorites(signal), retry: 1, staleTime: 30_000 }, qc);
  const list = data ?? EMPTY;
  const ids = useMemo<ReadonlySet<string>>(() => new Set(list), [list]);

  const toggle = useCallback(async (itemId: string) => {
    const was = (qc.getQueryData<string[]>(FAVORITES_KEY) ?? EMPTY).includes(itemId);
    const ticket = ++ticketSeq, unsaved = draftState(itemId) === "draft";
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
      if (unsaved) invalidateLibrary(qc); else void qc.invalidateQueries({ predicate: isFavoriteListQuery });
      if (pending === 0) void qc.invalidateQueries({ queryKey: FAVORITES_KEY });
    }
  }, [qc]);

  return { ids, isFavorite: (id: string) => ids.has(id), toggle };
}
