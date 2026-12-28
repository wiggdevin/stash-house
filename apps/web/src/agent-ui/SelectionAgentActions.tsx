"use client";
import { GEN_MAX_SOURCES, type ItemsPage, type StashItem } from "@stash/schema";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { MessageCircle } from "lucide-react";
import { useMemo } from "react";
import { Button, Tooltip } from "@/ui";
import { useAgentCapabilities } from "./capabilities";
import { RemixPopover } from "./RemixPopover";
import { plural } from "./shared";
import { openLibraryDock } from "./store";

export function useSelectionActions(itemIds: readonly string[]) {
  const { agent, generation } = useAgentCapabilities(), qc = useQueryClient();
  const remixable = useMemo(() => {
    if (itemIds.length < 1 || itemIds.length > GEN_MAX_SOURCES) return false;
    const want = new Set(itemIds), out = new Map<string, boolean>();
    for (const [, data] of qc.getQueriesData<InfiniteData<ItemsPage> | ItemsPage>({ queryKey: ["items"] }))
      if (data) for (const p of "pages" in data ? data.pages : [data]) for (const s of p?.items ?? []) if (want.has(s.id) && !out.has(s.id)) out.set(s.id, s.kind === "image" || s.kind === "gif" || (s.kind === "video" && !!s.cover));
    for (const id of itemIds) if (!out.has(id)) { const item = qc.getQueryData<StashItem | null>(["item", id]); if (item) out.set(id, item.kind === "image" || item.kind === "gif" || (item.kind === "video" && !!item.payload.poster)); }
    return itemIds.every((id) => out.get(id));
  }, [qc, itemIds]);
  return {
    ask: agent && (
      <Tooltip instant label="Ask">
        <Button variant="quiet" size="lg" icon={MessageCircle} className="w-11 px-0 text-sm sm:w-auto sm:px-3"
          data-testid="selection-ask" aria-label={`Ask the agent about ${plural(itemIds.length, "selected item", "selected items")}`}
          onClick={() => openLibraryDock({ surface: "library", itemIds: [...itemIds] })}>
          <span className="hidden sm:inline">Ask</span>
        </Button>
      </Tooltip>
    ),
    remix: agent && generation && remixable,
  };
}

export function SelectionAgentActions({ itemIds }: { itemIds: readonly string[] }) {
  const { ask, remix } = useSelectionActions(itemIds);
  return <>{ask}{remix && <RemixPopover sources={itemIds.map((itemId) => ({ itemId, part: null }))} placement="up" />}</>;
}
