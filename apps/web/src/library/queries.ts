"use client";
import { acceptsSaves } from "@/library/types";
import { hashKey, useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { appPath, InsightsStatusResponseSchema, type ItemsPage } from "@stash/schema";
import { readPage, waitForPicture } from "./ranked-page";
import { api, call, keys, type ItemsQuery } from "./api-client";

export function usePictureProgress(watchPending?: boolean) {
  return useQuery({
    queryKey: ["picture-progress"], enabled: watchPending ?? true, retry: false, staleTime: 14000,
    queryFn: ({ signal }) => call(appPath("/api/insights/status"), InsightsStatusResponseSchema, { signal }),
    refetchIntervalInBackground: false,
    refetchInterval: ({ state: { data } }) => data?.worker.enabled && (watchPending || data.items.pending || (data.worker.catchUp && data.library.pending)) ? 15000 : false,
  });
}

export function useItems(query: ItemsQuery, initial?: ItemsPage) {
  const result = useInfiniteQuery({
    queryKey: keys.items(query),
    queryFn: context => readPage(context, (cursor, signal) => api.items(query, cursor, signal)),
    ...(query.imageQueryId && {
      staleTime: 0,
      ...waitForPicture,
    }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.pageInfo.nextCursor,
    initialData: initial ? ({ pages: [initial], pageParams: [null] } satisfies InfiniteData<ItemsPage, string | null>) : undefined,
  });
  const pending = result.data?.pages.some(page => page.items.some(item => item.insight?.status === "pending"));
  const progress = usePictureProgress(!!pending);
  const client = useQueryClient(), key = hashKey(keys.items(query));
  const last = useRef<{ key: string; counts: string; at: number } | null>(null);
  const latest = useRef(query);
  latest.current = query;
  useEffect(() => {
    if (!pending || !progress.data || document.visibilityState === "hidden") return;
    const counts = JSON.stringify([progress.data.items, progress.data.library]);
    if (last.current?.key !== key) {
      last.current = { key, counts, at: Date.now() };
      return;
    }
    if (last.current.counts === counts || Date.now() - last.current.at < 60000) return;
    const params = latest.current, queryKey = keys.items(params);
    const before = client.getQueryData<InfiniteData<ItemsPage, string | null>>(queryKey);
    if (!before || client.isFetching({ queryKey, exact: true })) return;
    const abort = new AbortController();
    last.current.at = Date.now();
    // Refresh pending pages only, preserving cursor boundaries and the order under the reader.
    const refresh = async () => {
      const pages = [];
      for (const [index, page] of before.pages.entries()) {
        if (!page.items.some(item => item.insight?.status === "pending")) { pages.push(page); continue; }
        if (document.visibilityState === "hidden" || abort.signal.aborted) return;
        const fresh = await api.items(params, before.pageParams[index], abort.signal);
        const byId = new Map(fresh.items.map(item => [item.id, item]));
        pages.push({ ...page, items: page.items.map(item => byId.get(item.id) ?? item) });
      }
      if (abort.signal.aborted || client.getQueryData(queryKey) !== before) return;
      last.current = { key, counts, at: Date.now() };
      client.setQueryData(queryKey, { ...before, pages });
    };
    void refresh().catch(() => { /* Keep the current pages. A later status poll can retry. */ });
    return () => abort.abort();
  }, [client, key, pending, progress.data, progress.dataUpdatedAt]);
  return result;
}

export function useUserBoards() {
  const q = useQuery({ queryKey: keys.boards(), queryFn: ({ signal }) => api.boards(signal) });
  return { ...q, data: q.data?.filter(acceptsSaves) };
}

export function useLatestMutation<TVars, TData>(fn: (v: TVars) => Promise<TData>, onLatestSuccess?: (data: TData, vars: TVars) => void) {
  const seq = useRef(0);
  return useMutation({
    mutationFn: async (v: TVars) => { const ticket = ++seq.current; return { data: await fn(v), ticket }; },
    onSuccess: ({ data, ticket }, vars) => { if (ticket === seq.current) onLatestSuccess?.(data, vars); },
  });
}

export function invalidateLibrary(qc: QueryClient): void {
  for (const queryKey of [["inbox"], ["items"], ["facets"], ["canvas-tray"], keys.boards(), ["board"], ["saves"]]) void qc.invalidateQueries({ queryKey });
}
export function useInvalidateLibrary() {
  const qc = useQueryClient();
  return () => invalidateLibrary(qc);
}
