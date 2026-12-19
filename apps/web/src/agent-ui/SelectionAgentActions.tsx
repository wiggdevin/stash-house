"use client";
import { GEN_MAX_SOURCES, type ItemsPage, type StashItem } from "@stash/schema";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { MessageCircle } from "lucide-react";
import { useMemo } from "react";
import { useAgentCapabilities } from "./capabilities";
import { RemixPopover } from "./RemixPopover";
import { plural } from "./shared";
import { openLibraryDock } from "./store";

const btn = "inline-flex h-9 items-center gap-2 rounded-full bg-gray-800 px-4 text-sm font-medium text-white transition-colors duration-over hover:bg-gray-700";

export function SelectionAgentActions({ itemIds }: { itemIds: readonly string[] }) {
  const { agent, generation } = useAgentCapabilities(), qc = useQueryClient();
  const remixable = useMemo(() => {
    if (itemIds.length < 1 || itemIds.length > GEN_MAX_SOURCES) return false;
    const want = new Set(itemIds), out = new Map<string, boolean>();
    for (const [, data] of qc.getQueriesData<InfiniteData<ItemsPage> | ItemsPage>({ queryKey: ["items"] }))
      if (data) for (const p of "pages" in data ? data.pages : [data]) for (const s of p?.items ?? []) if (want.has(s.id) && !out.has(s.id)) out.set(s.id, s.kind === "image" || (s.kind === "video" && !!s.cover));
    for (const id of itemIds) if (!out.has(id)) { const item = qc.getQueryData<StashItem | null>(["item", id]); if (item) out.set(id, item.kind === "image" || (item.kind === "video" && !!item.payload.poster)); }
    return itemIds.every((id) => out.get(id));
  }, [qc, itemIds]);
  if (!agent) return null;
  return (
    <>
      <button type="button" data-testid="selection-ask" aria-label={`Ask the agent about ${plural(itemIds.length, "selected item", "selected items")}`} title="Ask the agent about the selection"
        onClick={() => openLibraryDock({ surface: "library", itemIds: [...itemIds] })} className={btn}><MessageCircle className="size-4" aria-hidden /><span className="hidden sm:inline">Ask</span></button>
      {generation && remixable && <RemixPopover sources={itemIds.map((itemId) => ({ itemId, part: null }))} placement="up" />}
    </>
  );
}
