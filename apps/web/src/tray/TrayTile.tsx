"use client";
/**
 * One tray tile: the kind's small Card, the favourite star, Add, Pick, a selection ring and the pick role chip.
 * A press starts the host's pointer drag (the whole selection when this tile is in it). Cmd/Ctrl-click toggles the
 * tile in the selection, Shift-click selects a range; in select mode a plain click toggles.
 */
import type { ItemSummary, Pick as PickT } from "@stash/schema";
import { Check, Pin, Plus } from "lucide-react";
import type { MouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { FavoriteButton } from "@/favorites/FavoriteButton";
import { KIND_RENDERERS } from "@/kinds/registry";
import { cn } from "@/lib/cn";
import { ROLE_LABEL, iconButton, roleChip } from "./style";

export interface TrayTileProps {
  s: ItemSummary;
  selected: boolean;
  disabled: boolean;
  selectMode: boolean;
  favorite: boolean;
  pick: PickT | null;
  picksOn: boolean;
  onPress: (s: ItemSummary, e: ReactPointerEvent) => void;
  onSelect: (s: ItemSummary, e: MouseEvent) => void;
  onAdd: (s: ItemSummary) => void;
  onPick: (s: ItemSummary) => void;
  onRole: (p: PickT) => void;
}

export function TrayTile({ s, selected, disabled, selectMode, favorite, pick, picksOn, onPress, onSelect, onAdd, onPick, onRole }: TrayTileProps) {
  const Card = KIND_RENDERERS[s.kind].Card;
  // Palette names and link domains sit inside the artwork. Keep both rows
  // of 44px controls above their caption even on a wide, short cover.
  const caption = (s.kind === "palette" && s.colors.length > 0) || (s.kind === "link" && !!s.cover);
  const lowerEdge = caption ? "bottom-9" : "bottom-0";
  const show = (on: boolean) => (on ? "opacity-100" : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 max-[641px]:pointer-events-auto max-[641px]:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100");
  return (
    <li
      data-testid={`canvas-tray-item-${s.id}`}
      aria-label={`${KIND_RENDERERS[s.kind].label}: ${s.title}`}
      data-selected={selected || undefined}
      onPointerDown={(e) => {
        if (disabled || (e.target as HTMLElement).closest("button")) return;
        onPress(s, e);
      }}
      onClick={(e) => {
        if (disabled || (e.target as HTMLElement).closest("button")) return;
        if (selectMode || e.metaKey || e.ctrlKey || e.shiftKey) onSelect(s, e);
      }}
      className={cn(
        "group relative mb-2 min-h-[88px] cursor-grab touch-pan-y overflow-hidden rounded-[12px] bg-gray-900 select-none",
        selected && "outline-2 -outline-offset-2 outline-[#fdfdfd]",
      )}
    >
      <div className={cn("pointer-events-none", caption && "[&_figure>div]:min-h-[124px]")}>
        <Card summary={s} size="small" inView={false} />
      </div>
      {selected ? <span aria-hidden className="pointer-events-none absolute inset-0 z-[1] rounded-[12px] ring-2 ring-[#fdfdfd] ring-inset" /> : null}
      <FavoriteButton itemId={s.id} compact className={cn(iconButton, "top-0 left-0", show(favorite))} />
      <button
        type="button"
        data-testid={`canvas-tray-add-${s.id}`}
        aria-label={`Add ${s.title} to the canvas`}
        disabled={disabled}
        onClick={() => onAdd(s)}
        className={cn(iconButton, "top-0 right-0 disabled:opacity-50")}
      >
        <Plus className="size-4" strokeWidth={2.15} aria-hidden />
      </button>
      <button
        type="button"
        data-testid={`canvas-tray-select-${s.id}`}
        aria-label={selected ? `Deselect ${s.title}` : `Select ${s.title}`}
        aria-pressed={selected}
        disabled={disabled}
        onClick={(e) => onSelect(s, e)}
        className={cn(iconButton, "right-0", lowerEdge, show(selected || selectMode), selected && "text-black before:bg-white hover:before:bg-gray-200")}
      >
        <Check className="size-4" aria-hidden strokeWidth={2.15} />
      </button>
      {picksOn &&
        (pick ? (
          <button
            type="button"
            data-testid={`canvas-tray-role-${s.id}`}
            aria-label={`${s.title} is picked as ${ROLE_LABEL[pick.role]}; switch role`}
            onClick={() => onRole(pick)}
            className={cn(roleChip(pick.role, "tile"), "absolute left-0 max-w-[calc(100%-44px)] px-2 text-xs", lowerEdge)}
          >
            <span className="truncate">{ROLE_LABEL[pick.role]}</span>
          </button>
        ) : (
          <button
            type="button"
            data-testid={`canvas-tray-pick-${s.id}`}
            aria-label={`Pick ${s.title} for the agent`}
            onClick={() => onPick(s)}
            disabled={disabled}
            className={cn(iconButton, "left-0", lowerEdge, show(false))}
          >
            <Pin className="size-4" strokeWidth={2.15} aria-hidden />
          </button>
        ))}
    </li>
  );
}
