"use client";
import { appPath } from "@stash/schema";
/**
 * Filter bar of the search page (owner: Agent-C). The URL holds the state: a change pushes a new /search URL and the
 * server page re-renders the grid for it. Values arrive as props from the page, not from useSearchParams.
 */
import type { Board } from "@stash/schema";
import { useRouter } from "next/navigation";
import { LibraryFilters, NO_FILTERS, type LibraryFilterValue } from "@/favorites/LibraryFilters";
import { searchHref, type SearchState } from "./search-query";

export function SearchFilters({ q, filters, boards, extra }: { q: string; filters: LibraryFilterValue; boards: Board[]; extra?: SearchState["extra"] }) {
  const router = useRouter();
  return (
    <LibraryFilters
      value={filters}
      onChange={(next) => router.push(appPath(searchHref({ q, filters: next, extra })), { scroll: false })}
      onClear={extra?.type ? () => router.push(appPath(searchHref({ q, filters: NO_FILTERS, extra: { ...extra, type: undefined } })), { scroll: false }) : undefined}
      boards={boards}
      testIdPrefix="search-filter"
      className="pb-2"
    />
  );
}
