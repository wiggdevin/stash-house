"use client";
/** Item detail body (owner: A): renders only through KIND_RENDERERS[kind].Detail. Shared by page and modal. */
import { useState } from "react";
import type { StashItem } from "@stash/schema";
import type { KindRenderer } from "@/contracts";
import { KIND_RENDERERS } from "@/kinds/registry";

export function ItemView({ item }: { item: StashItem }) {
  const [part, setPart] = useState<string | null>(null);
  const Detail = (KIND_RENDERERS[item.kind] as KindRenderer).Detail;
  return <Detail item={item} part={part} onPartChange={setPart} />;
}
