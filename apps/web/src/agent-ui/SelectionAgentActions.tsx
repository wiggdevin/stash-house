"use client";
import { GEN_MAX_SOURCES, type ItemsPage, type StashItem } from "@stash/schema";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { MessageCircle } from "lucide-react";
import { useMemo } from "react";
import { useAgentCapabilities } from "./capabilities";
import { RemixPopover } from "./RemixPopover";
import { openLibraryDock } from "./store";

const btn = "inline-flex h-9 items-center gap-2 rounded-full bg-gray-800 px-4 text-sm font-medium text-white transition-colors duration-over hover:bg-gray-700";

function knownKinds(qc: ReturnType<typeof useQueryClient>, ids: readonly string[]) {
  const want = new Set(ids), out = new Map<string, { kind: string; poster: boolean }>();
  for (const [, data] of qc.getQueriesData<InfiniteData<ItemsPage> | ItemsPage>({ queryKey: ["items"] })) {
    if (!data) continue;
    for (const p of "pages" in data ? data.pages : [data]) for (const s of p?.items ?? []) if (want.has(s.id) && !out.has(s.id)) out.set(s.id, { kind: s.kind, poster: !!s.cover });
  }
  for (const id of ids) {
    if (out.has(id)) continue;
    const item = qc.getQueryData<StashItem | null>(["item", id]);
    if (item) out.set(id, { kind: item.kind, poster: item.kind === "video" ? !!item.payload.poster : false });
  }
  return out;
}

export function SelectionAgentActions({ itemIds }: { itemIds: readonly string[] }) {
  const capabilities = useAgentCapabilities(), qc = useQueryClient();
  const remixable = useMemo(() => {
    if (itemIds.length < 1 || itemIds.length > GEN_MAX_SOURCES) return false;
    const kinds = knownKinds(qc, itemIds);
    return itemIds.every((id) => { const k = kinds.get(id); return !!k && (k.kind === "image" || (k.kind === "video" && k.poster)); });
  }, [qc, itemIds]);
  if (!capabilities.agent) return null;
  return (
    <>
      <button type="button" data-testid="selection-ask" aria-label={`Ask the agent about ${itemIds.length} selected ${itemIds.length === 1 ? "item" : "items"}`}
        title="Ask the agent about the selection" onClick={() => openLibraryDock({ surface: "library", itemIds: [...itemIds] })} className={btn}>
        <MessageCircle className="size-4" aria-hidden /><span className="hidden sm:inline">Ask</span>
      </button>
      {capabilities.generation && remixable && <RemixPopover sources={itemIds.map((itemId) => ({ itemId, part: null }))} placement="up" />}
    </>
  );
}
