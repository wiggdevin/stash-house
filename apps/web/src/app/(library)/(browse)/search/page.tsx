import { getStore } from "@stash/data";
import type { Metadata } from "next";
import { pageStoreScope } from "@/lib/auth/page-context";
import { LibraryGrid } from "@/library/LibraryGrid";
import { SearchTypeRow } from "@/library/pills/ReferenceTypeChips";
import { allBoards, listItems } from "@/library/server/catalog";
import { SearchFilters } from "./SearchFilters";
import { emptyText, itemsQueryFor, parseSearchParams, type SearchParamsInput } from "./search-query";

export const dynamic = "force-dynamic";
type Props = { searchParams: Promise<SearchParamsInput> };

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  await pageStoreScope();
  const { q, filters } = parseSearchParams(await searchParams);
  return { title: q ? `Search: ${q}` : filters.favorite ? "Favourites" : "Search" };
}

export default async function SearchPage({ searchParams }: Props) {
  const store = getStore(await pageStoreScope());
  const state = parseSearchParams(await searchParams);
  const { q, filters } = state;
  const query = itemsQueryFor(state);
  const initial = listItems(query, store);
  return (
    <>
      <h1 className="pt-2 pb-1 text-2xl text-gray-500" data-testid="search-heading">
        {q ? <>Showing results for <span className="text-white">{q}</span></> : filters.favorite ? "Your favourites" : "Search the library"}
      </h1>
      <SearchFilters q={q} filters={filters} boards={allBoards(store)} extra={state.extra} />
      <SearchTypeRow query={query} />
      <LibraryGrid key={JSON.stringify(query)} query={query} initial={{ items: initial.items, pageInfo: { nextCursor: initial.nextCursor, total: initial.total } }} noun="results" label={q ? `Results for ${q}` : filters.favorite ? "Favourites" : "Library"} empty={emptyText(state)} />
    </>
  );
}
