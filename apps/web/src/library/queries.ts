"use client";
/**
 * React Query hooks (owner: A). Query keys carry every input, so a newer query never shows an older answer;
 * queryFns pass React Query's AbortSignal so superseded requests are cancelled (newest request wins).
 * Mutations go through useLatestMutation: only the newest call may write UI state.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useRef } from "react";
import type { Board, ItemsPage } from "@stash/schema";
import { api, keys, type ItemsQuery } from "./api-client";

export function useItems(query: ItemsQuery, initial?: ItemsPage) {
  return useInfiniteQuery({
    queryKey: keys.items(query),
    queryFn: ({ pageParam, signal }) => api.items(query, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.pageInfo.nextCursor,
    initialData: initial ? ({ pages: [initial], pageParams: [null] } satisfies InfiniteData<ItemsPage, string | null>) : undefined,
  });
}

export function useBoards(initial?: Board[]) {
  return useQuery({ queryKey: keys.boards(), queryFn: ({ signal }) => api.boards(signal), initialData: initial });
}

export function useUserBoards() {
  const q = useBoards();
  return { ...q, data: q.data?.filter((b) => b.origin === "user") };
}

/** Wraps a mutation so callbacks from a superseded call are dropped (PRIOR-SAVEE rule 5). */
export function useLatestMutation<TVars, TData>(fn: (v: TVars) => Promise<TData>, onLatestSuccess?: (data: TData, vars: TVars) => void) {
  const seq = useRef(0);
  const m = useMutation({
    mutationFn: async (v: TVars) => {
      const ticket = ++seq.current;
      const data = await fn(v);
      return { data, ticket };
    },
    onSuccess: ({ data, ticket }, vars) => {
      if (ticket === seq.current) onLatestSuccess?.(data, vars);
    },
  });
  return m;
}

export function useInvalidateLibrary() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ["items"] });
    void qc.invalidateQueries({ queryKey: keys.boards() });
    void qc.invalidateQueries({ queryKey: ["board"] });
    void qc.invalidateQueries({ queryKey: ["saves"] });
  };
}
