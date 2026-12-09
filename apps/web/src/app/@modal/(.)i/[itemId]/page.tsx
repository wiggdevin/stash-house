import { getStore as scopedStore } from "@stash/data";
import { pageStoreScope } from "@/lib/auth/page-context";
/** Item as a URL-driven modal over the grid (owner: A). The grid stays mounted underneath. */
import { notFound } from "next/navigation";
import { ItemModal } from "@/library/ItemModal";
import { boardsForItem, findItem } from "@/library/server/catalog";
import { safeDecode } from "@/library/server/http";

export const dynamic = "force-dynamic";

export default async function ItemModalPage({ params }: { params: Promise<{ itemId: string }> }) {
  const storeScope = await pageStoreScope();
  const item = findItem(safeDecode((await params).itemId), scopedStore(storeScope));
  if (!item) notFound();
  return <ItemModal item={item} boards={boardsForItem(item, scopedStore(storeScope))} />;
}
