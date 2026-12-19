import { getStore, listPills, pillBySlug } from "@stash/data";
import { pageStoreScope } from "@/lib/auth/page-context";
import { browseQuery } from "@/library/browse-query";
import { LibraryGrid } from "@/library/LibraryGrid";
import { PillRow } from "@/library/pills/PillRow";
import { listItems } from "@/library/server/catalog";

export const dynamic = "force-dynamic";

export default async function HomePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const store = getStore(await pageStoreScope());
  const { tab, type } = await searchParams;
  const filters = browseQuery({ tab, type });
  const pill = filters.tab && filters.tab !== "all" ? pillBySlug(store, filters.tab) : null;
  const query = { ...filters, tab: pill?.slug, limit: 60 };
  const initial = listItems(query, store);
  return (
    <>
      <h1 className="sr-only">Library{pill ? `: ${pill.label}` : ""}</h1>
      <PillRow active={pill?.slug ?? "all"} initial={listPills(store)} query={query} />
      <LibraryGrid key={JSON.stringify(query)} query={query} initial={{ items: initial.items, pageInfo: { nextCursor: initial.nextCursor, total: initial.total } }} label={pill ? pill.label : "Library"} empty={pill ? `Nothing in ${pill.label} yet.` : undefined} />
    </>
  );
}
