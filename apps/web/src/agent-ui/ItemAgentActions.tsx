"use client";
/**
 * Item page header actions (owner: Agent-B): "Ask" opens the library dock with this item as context, and "Remix"
 * (image items, and video items with a poster) shows a prompt, the estimate and runs; the result is a new user item
 * and the status links to it. While mounted it registers the open item, so the dock's own launcher uses it too.
 */
import type { StashItem } from "@stash/schema";
import { MessageCircle } from "lucide-react";
import { useEffect } from "react";
import { RemixPopover, actionBtn } from "./RemixPopover";
import { openItem, openLibraryDock } from "./store";

export function itemIsRemixable(item: StashItem): boolean {
  if (item.kind === "image") return true;
  if (item.kind === "video") return !!item.payload.poster;
  return false;
}

export function ItemAgentActions({ item }: { item: StashItem }) {
  useEffect(() => {
    openItem.set(item.id);
    return () => {
      if (openItem.get() === item.id) openItem.set(null);
    };
  }, [item.id]);

  return (
    <>
      <button
        type="button"
        data-testid="item-ask"
        aria-label="Ask the agent about this item"
        title="Ask the agent about this item"
        onClick={() => openLibraryDock({ surface: "item", itemIds: [item.id] })}
        className={actionBtn}
      >
        <MessageCircle className="size-4" aria-hidden />
        <span className="hidden sm:inline">Ask</span>
      </button>
      {itemIsRemixable(item) ? <RemixPopover sources={[{ itemId: item.id, part: null }]} placement="down" /> : null}
    </>
  );
}
