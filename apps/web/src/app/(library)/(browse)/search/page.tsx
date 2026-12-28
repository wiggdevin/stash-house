import { getStore } from "@stash/data";
import type { Metadata } from "next";
import { pageStoreScope } from "@/lib/auth/page-context";
import { KeepSearch } from "@/library/boards/Smart";
import { GridCount, LibraryGrid } from "@/library/LibraryGrid";
import { SearchTypeRow } from "@/library/pills/ReferenceTypeChips";
import { allBoards, listItems, type Page } from "@/library/server/catalog";
import { resolveImageQuery } from "@/library/server/image-query";
import { Swatch } from "@/ui";
import { SearchFilters } from "./SearchFilters";
import { emptyText, itemsQueryFor, parseSearchParams, type SearchParamsInput } from "./search-query";

export const dynamic = "force-dynamic";
type Props = { searchParams: Promise<SearchParamsInput> };

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  await pageStoreScope();
  const { q, filters, extra } = parseSearchParams(await searchParams);
  return { title: extra?.imageQueryId ? "Similar pictures" : q ? `Search: ${q}` : filters.favorite ? "Favourites" : "Search" };
}

export default async function SearchPage({ searchParams }: Props) {
  const store = getStore(await pageStoreScope());
  const state = parseSearchParams(await searchParams);
  const { q, filters } = state;
  const query = itemsQueryFor(state);
  // Same rules as GET /api/items: one ordering at a time, and an image query that is pending, expired or unknown
  // renders empty here so the grid's own fetch reports its state.
  let initial: Page = { items: [], nextCursor: null, total: 0 };
  if (query.imageQueryId !== undefined) {
    const resolved = query.nearColor === undefined ? resolveImageQuery(store.scope, query.imageQueryId) : null;
    if (resolved?.ok) initial = listItems(query, store, { image: resolved.features });
  } else initial = listItems(query, store);
  const heading = (
    <div className="flex items-center gap-stack py-stack has-[[role=alert]]:flex-wrap">
      <h1 className="min-w-0 truncate text-base text-white sm:text-xl" data-testid="search-heading">
        {query.imageQueryId ? "Similar pictures" : q ? <><span className="sr-only">Results for </span>{q}</> : query.nearColor ? (
          <span className="flex items-center gap-float"><Swatch color={"#" + query.nearColor} />#{query.nearColor}</span>
        ) : filters.favorite ? "Your favourites" : "Search the library"}
      </h1>
      <div className="mr-auto shrink-0"><GridCount /></div>
      {initial.total > 0 && <KeepSearch query={query} />}
    </div>
  );
  return (
    <LibraryGrid heading={heading} filters={
      <SearchTypeRow query={query}>
        <SearchFilters q={q} filters={filters} boards={allBoards(store)} extra={state.extra} />
      </SearchTypeRow>
    } query={query} initial={{ items: initial.items, pageInfo: { nextCursor: initial.nextCursor, total: initial.total } }}
      label={query.imageQueryId ? "Similar pictures" : q ? `Results for ${q}` : filters.favorite ? "Favourites" : "Library"} empty={emptyText(state)} />
  );
}
