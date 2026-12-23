"use client";
import { Star } from "lucide-react";
import { showToast } from "@/library/Toast";
import { cn } from "@/lib/cn";
import { IconButton } from "@/ui";
import { useFavorites } from "./useFavorites";

export function FavoriteButton({ itemId, itemTitle, compact = false, className }: { itemId: string; itemTitle?: string; compact?: boolean; className?: string }) {
  const favorites = useFavorites();
  const on = favorites.isFavorite(itemId);
  const target = itemTitle || (compact ? itemId : "");
  const label = on ? "Remove from favourites" : "Add to favourites";
  return (
    <IconButton icon={Star} size={compact ? "sm" : "lg"}
      data-testid={`favorite-${itemId}`}
      label={target ? `${label} · ${target}` : label}
      pressed={on}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        favorites.toggle(itemId).catch(() => showToast({ message: on ? "Could not remove the favourite." : "Could not add the favourite.", tone: "error" }));
      }}
      className={cn(
        on && "bg-transparent ring-0 actionable:hover:bg-gray-800 [&_svg]:fill-like [&_svg]:text-like",
        compact && "bg-gray-900/85 text-white backdrop-blur",
        className,
      )}
    />
  );
}
