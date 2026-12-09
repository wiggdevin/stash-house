import { getStore as scopedStore } from "@stash/data";
import { pageStoreScope } from "@/lib/auth/page-context";
/** Full item page (owner: A): a direct load of /i/<id>. Soft navigation from a grid opens the modal instead. */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ItemDetail } from "@/library/ItemDetail";
import { boardsForItem, findItem } from "@/library/server/catalog";
import { safeDecode } from "@/library/server/http";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ itemId: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const storeScope = await pageStoreScope();
  const item = findItem(safeDecode((await params).itemId), scopedStore(storeScope));
  return { title: item?.title || "Item" };
}

export default async function ItemPage({ params }: Props) {
  const storeScope = await pageStoreScope();
  const item = findItem(safeDecode((await params).itemId), scopedStore(storeScope));
  if (!item) notFound();
  return <ItemDetail item={item} boards={boardsForItem(item, scopedStore(storeScope))} mode="page" />;
}
