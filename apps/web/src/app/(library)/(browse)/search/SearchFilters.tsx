"use client";
import { appPath } from "@stash/schema";
/**
 * Filter bar of the search page (owner: Agent-C). The URL holds the state: a change pushes a new /search URL and the
 * server page re-renders the grid for it. Values arrive as props from the page, not from useSearchParams.
 */
import type { Board } from "@stash/schema";
import { useRouter } from "next/navigation";
import { LibraryFilters, type LibraryFilterValue } from "@/favorites/LibraryFilters";
import { searchHref } from "./search-query";

export function SearchFilters({ q, filters, boards }: { q: string; filters: LibraryFilterValue; boards: Board[] }) {
  const router = useRouter();
  return (
    <LibraryFilters
      value={filters}
      onChange={(next) => router.push(appPath(searchHref({ q, filters: next })), { scroll: false })}
      boards={boards}
      testIdPrefix="search-filter"
      className="pb-2"
    />
  );
}
