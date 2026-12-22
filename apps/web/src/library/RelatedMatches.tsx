"use client";
import { SemanticSearchResponseSchema } from "@stash/schema";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { call, itemsUrl, type ItemsQuery } from "./api-client";

import { readPage } from "./ranked-page";
import { MasonryGrid } from "./MasonryGrid";
import { pill } from "./Panel";

export function RelatedMatches({ query }: { query: ItemsQuery }) {
  const result = useInfiniteQuery({
    queryKey: ["related-matches", query],
    queryFn: context => readPage(context, (cursor, signal) => call(itemsUrl(query, cursor, true), SemanticSearchResponseSchema, { signal })),
    initialPageParam: null as string | null,
    getNextPageParam: page => page.pageInfo.nextCursor,
    retry: false,
  });
  const items = useMemo(() => {
    const seen = new Set<string>();
    return result.data?.pages.flatMap(page => page.items.filter(item => !seen.has(item.id) && seen.add(item.id))) ?? [];
  }, [result.data]);
  const first = result.data?.pages[0];
  return <section className="space-y-4 pt-6 pb-16 text-sm text-muted-foreground">
    {first && items.length > 0 && <>
      <h2 className="text-xl text-white" aria-live="polite">Looks or feels like it <span className="text-gray-400">{result.data?.pages.at(-1)?.pageInfo.total}</span></h2>
      {first.coverage.analysed < first.coverage.total && <p>{first.coverage.analysed} of {first.coverage.total} pictures checked</p>}
      <MasonryGrid items={items} trackOrder={false} label="Looks or feels like it" />
      {result.hasNextPage && !result.isError && <button className={pill} disabled={result.isFetching} onClick={() => void result.fetchNextPage()}>More like this</button>}
    </>}
    {result.isPaused ? <p role="status">Offline. Reconnect to see similar pictures.</p>
      : result.isError ? <p role="status">Similar pictures aren’t available. <button className={pill} onClick={() => result.hasNextPage ? void result.fetchNextPage() : void result.refetch()}>Retry</button></p>
      : result.isFetching && <p role="status">Looking for similar pictures…</p>}
  </section>;
}
