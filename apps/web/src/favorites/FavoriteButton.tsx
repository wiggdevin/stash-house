"use client";
/**
 * Favourite star (owner: Agent-C). On grid tiles (compact, in the hover actions), on the item page header and in
 * the canvas tray. Optimistic toggle through useFavorites; PUT/DELETE /api/favorites/:itemId. DESIGN.md: lucide
 * Star, outline at rest, filled in the `like` colour when on.
 */
import { Star } from "lucide-react";
import { showToast } from "@/library/Toast";
import { cn } from "@/lib/cn";
import { useFavorites } from "./useFavorites";

export function FavoriteButton({ itemId, itemTitle, compact = false, className }: { itemId: string; itemTitle?: string; compact?: boolean; className?: string }) {
  const favorites = useFavorites();
  const on = favorites.isFavorite(itemId);
  const target = itemTitle || (compact ? itemId : "");
  const label = on ? "Remove from favourites" : "Add to favourites";
  return (
    <button
      type="button"
      data-testid={`favorite-${itemId}`}
      aria-label={target ? `${label} · ${target}` : label}
      title={label}
      aria-pressed={on}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        favorites.toggle(itemId).catch(() => showToast({ message: on ? "Could not remove the favourite." : "Could not add the favourite.", tone: "error" }));
      }}
      className={cn(
        "inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-gray-900 text-white transition-colors duration-over hover:bg-gray-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        compact && "size-8 bg-gray-900/85 backdrop-blur",
        className,
      )}
    >
      <Star aria-hidden className={cn("size-4", on && "fill-like text-like")} strokeWidth={on ? 1.5 : 2} />
    </button>
  );
}
