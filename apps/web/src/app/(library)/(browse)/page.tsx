import { getStore, listPills, pillBySlug } from "@stash/data";
import { cookies } from "next/headers";
import { pageStoreScope } from "@/lib/auth/page-context";
import { browseQuery } from "@/library/browse-query";
import { LibraryGrid } from "@/library/LibraryGrid";
import { MY_WORK_COOKIE, MY_WORK_SHOWN } from "@/library/my-work";
import { MyWorkToggle } from "@/library/MyWorkToggle";
import { PillRow } from "@/library/pills/PillRow";
import { listItems } from "@/library/server/catalog";

export const dynamic = "force-dynamic";

export default async function HomePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const store = getStore(await pageStoreScope());
  const { tab, type } = await searchParams;
  const filters = browseQuery({ tab, type });
  const pill = filters.tab && filters.tab !== "all" ? pillBySlug(store, filters.tab) : null;
  const shown = (await cookies()).get(MY_WORK_COOKIE)?.value === MY_WORK_SHOWN;
  const query = { ...filters, tab: pill?.slug, work: shown ? undefined : "hide" as const, limit: 60 };
  const initial = listItems(query, store);
  return (
    <>
      <h1 className="sr-only">Library{pill ? `: ${pill.label}` : ""}</h1>
      <LibraryGrid status={<MyWorkToggle shown={shown} />} filters={<PillRow active={pill?.slug ?? "all"} initial={listPills(store)} query={query} />}
        query={query} initial={{ items: initial.items, pageInfo: { nextCursor: initial.nextCursor, total: initial.total } }} label={pill ? pill.label : "Library"} empty={pill ? `Nothing in ${pill.label} yet.` : undefined} />
    </>
  );
}
