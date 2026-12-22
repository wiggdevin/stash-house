"use client";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useRef } from "react";
import type { ItemsPage } from "@stash/schema";
import { ApiError, api, keys, type ItemsQuery } from "./api-client";

export const useItems = (query: ItemsQuery, initial?: ItemsPage) => useInfiniteQuery({
  queryKey: keys.items(query),
  queryFn: ({ pageParam, signal }) => api.items(query, pageParam, signal),
  ...(query.imageQueryId && {
    staleTime: 0,
    retry: (count: number, e: Error) => e instanceof ApiError && e.status === 202 && count < 15,
    retryDelay: 1000,
  }),
  refetchInterval: q => q.state.data?.pages.some(page => page.items.some(item => item.insight?.status === "pending")) ? 15000 : false,
  initialPageParam: null as string | null,
  getNextPageParam: (last) => last.pageInfo.nextCursor,
  initialData: initial ? ({ pages: [initial], pageParams: [null] } satisfies InfiniteData<ItemsPage, string | null>) : undefined,
});

export function useUserBoards() {
  const q = useQuery({ queryKey: keys.boards(), queryFn: ({ signal }) => api.boards(signal) });
  return { ...q, data: q.data?.filter((b) => b.origin === "user" && b.kind !== "smart") };
}

export function useLatestMutation<TVars, TData>(fn: (v: TVars) => Promise<TData>, onLatestSuccess?: (data: TData, vars: TVars) => void) {
  const seq = useRef(0);
  return useMutation({
    mutationFn: async (v: TVars) => { const ticket = ++seq.current; return { data: await fn(v), ticket }; },
    onSuccess: ({ data, ticket }, vars) => { if (ticket === seq.current) onLatestSuccess?.(data, vars); },
  });
}

export function useInvalidateLibrary() {
  const qc = useQueryClient();
  return () => { for (const queryKey of [["inbox"], ["items"], keys.boards(), ["board"], ["saves"]]) void qc.invalidateQueries({ queryKey }); };
}
