import { getStore } from "@stash/data";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { pageStoreScope } from "@/lib/auth/page-context";
import { ItemDetail } from "@/library/ItemDetail";
import { boardsForItem, findItem } from "@/library/server/catalog";
import { safeDecode } from "@/library/server/http";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ itemId: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const store = getStore(await pageStoreScope());
  return { title: findItem(safeDecode((await params).itemId), store)?.title || "Item" };
}

export default async function ItemPage({ params }: Props) {
  const store = getStore(await pageStoreScope());
  const item = findItem(safeDecode((await params).itemId), store);
  if (!item) notFound();
  return <ItemDetail item={item} boards={boardsForItem(item, store)} mode="page" />;
}
