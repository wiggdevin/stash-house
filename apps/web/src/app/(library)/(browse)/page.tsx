import { getStore as scopedStore } from "@stash/data";
import { pageStoreScope } from "@/lib/auth/page-context";
import { getStore, listPills, pillBySlug } from "@stash/data";
import { PillSlugSchema } from "@stash/schema";
import { listItems } from "@/library/server/catalog";
import { LibraryGrid } from "@/library/LibraryGrid";
import { PillRow } from "@/library/pills/PillRow";

export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** Home: the pill row (`/?tab=<slug>`, Maker-B) over the library grid. An unknown tab shows All. */
export default async function HomePage({ searchParams }: Props) {
  const storeScope = await pageStoreScope();
  const raw = (await searchParams).tab;
  const slug = PillSlugSchema.safeParse(Array.isArray(raw) ? raw[0] : raw);
  const store = getStore(storeScope);
  const pill = slug.success && slug.data !== "all" ? pillBySlug(store, slug.data) : null;
  const query = pill ? { limit: 60, tab: pill.slug } : { limit: 60 };
  const initial = listItems(query, scopedStore(storeScope));
  return (
    <>
      <h1 className="sr-only">Library{pill ? `: ${pill.label}` : ""}</h1>
      <PillRow active={pill?.slug ?? "all"} initial={listPills(store)} />
      <LibraryGrid
        key={pill?.slug ?? "all"}
        query={query}
        initial={{ items: initial.items, pageInfo: { nextCursor: initial.nextCursor, total: initial.total } }}
        label={pill ? pill.label : "Library"}
        empty={pill ? `Nothing in ${pill.label} yet.` : undefined}
      />
    </>
  );
}
