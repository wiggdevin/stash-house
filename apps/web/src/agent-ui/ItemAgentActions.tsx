"use client";
import type { StashItem } from "@stash/schema";
import { MessageCircle } from "lucide-react";
import { useEffect } from "react";
import { useAgentCapabilities } from "./capabilities";
import { actionBtn, RemixPopover } from "./RemixPopover";
import { openItem, openLibraryDock } from "./store";

export const itemIsRemixable = (item: StashItem) => item.kind === "image" || (item.kind === "video" && !!item.payload.poster);

export function ItemAgentActions({ item }: { item: StashItem }) {
  const { agent, generation } = useAgentCapabilities();
  useEffect(() => { if (!agent) return; openItem.set(item.id); return () => { if (openItem.get() === item.id) openItem.set(null); }; }, [item.id, agent]);
  if (!agent) return null;
  return (
    <>
      <button type="button" data-testid="item-ask" aria-label="Ask the agent about this item" title="Ask the agent about this item" onClick={() => openLibraryDock({ surface: "item", itemIds: [item.id] })} className={actionBtn}><MessageCircle className="size-4" aria-hidden /><span className="hidden sm:inline">Ask</span></button>
      {generation && itemIsRemixable(item) && <RemixPopover sources={[{ itemId: item.id, part: null }]} placement="down" />}
    </>
  );
}
