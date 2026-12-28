"use client";
import { SemanticSearchResponseSchema } from "@stash/schema";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Button, SectionHeader } from "@/ui";
import { call, itemsUrl, type ItemsQuery } from "./api-client";
import { readPage } from "./ranked-page";
import { MasonryGrid } from "./MasonryGrid";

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
  if (!items.length && !result.isPaused && !result.isError && !result.isFetching) return null;
  return <section className="space-y-stack pt-block pb-16 text-sm text-muted-foreground">
    {first && items.length > 0 && <>
      <SectionHeader><span aria-live="polite">Looks or feels like it <span className="text-xs font-normal tabular-nums">{result.data?.pages.at(-1)?.pageInfo.total}</span></span></SectionHeader>
      {first.coverage.analysed < first.coverage.total && <p>{first.coverage.analysed} of {first.coverage.total} pictures checked</p>}
      <MasonryGrid items={items} trackOrder={false} label="Looks or feels like it" />
      {result.hasNextPage && !result.isError && <Button variant="secondary" busy={result.isFetching} onClick={() => void result.fetchNextPage()}>More like this</Button>}
    </>}
    {result.isPaused ? <p role="status">Offline. Reconnect to see similar pictures.</p>
      : result.isError ? <div role="alert" className="flex flex-wrap items-center gap-stack text-destructive">Similar pictures aren’t available. <Button variant="secondary" size="sm" onClick={() => result.hasNextPage ? void result.fetchNextPage() : void result.refetch()}>Retry</Button></div>
      : result.isFetching && <p role="status">Looking for similar pictures…</p>}
  </section>;
}
