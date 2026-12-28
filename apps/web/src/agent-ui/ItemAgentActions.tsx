"use client";
import type { StashItem } from "@stash/schema";
import { MessageCircle } from "lucide-react";
import { useEffect } from "react";
import { IconButton, Row } from "@/ui";
import { useAgentCapabilities } from "./capabilities";
import { openItem, openLibraryDock } from "./store";

export const itemIsRemixable = (item: StashItem) => item.kind === "image" || item.kind === "gif" || (item.kind === "video" && !!item.payload.poster);

export function useItemAgentActions(item: StashItem, phone: boolean) {
  const { agent, generation } = useAgentCapabilities();
  useEffect(() => { if (!agent) return; openItem.set(item.id); return () => { if (openItem.get() === item.id) openItem.set(null); }; }, [item.id, agent]);
  const ask = {
    "data-testid": "item-ask",
    onClick: () => openLibraryDock({ surface: "item", itemIds: [item.id] }),
  };
  return {
    ask: agent && (phone
      ? <Row {...ask}><MessageCircle aria-hidden className="size-4" />Ask</Row>
      : <IconButton {...ask} size="lg" className="max-sm:hidden" icon={MessageCircle} label="Ask the agent about this item" />),
    remix: agent && generation && itemIsRemixable(item),
  };
}
