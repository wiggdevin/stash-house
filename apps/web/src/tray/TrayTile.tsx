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

export function TrayTile({ s, selected, selectMode, favorite, pick, picksOn, onPress, onSelect, onAdd, onPick, onRole }: TrayTileProps) {
  const Card = KIND_RENDERERS[s.kind].Card;
  const show = (on: boolean) => (on ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100");
  return (
    <li
      data-testid={`canvas-tray-item-${s.id}`}
      aria-label={`${KIND_RENDERERS[s.kind].label}: ${s.title}`}
      data-selected={selected || undefined}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        onPress(s, e);
      }}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        if (selectMode || e.metaKey || e.ctrlKey || e.shiftKey) onSelect(s, e);
      }}
      className={cn(
        "group relative mb-2 cursor-grab touch-pan-y overflow-hidden rounded-[12px] bg-[#1b1b1b] select-none",
        selected && "outline-2 -outline-offset-2 outline-[#fdfdfd]",
      )}
    >
      <div className="pointer-events-none">
        <Card summary={s} size="small" inView={false} />
      </div>
      {selected ? <span aria-hidden className="pointer-events-none absolute inset-0 z-[1] rounded-[12px] ring-2 ring-[#fdfdfd] ring-inset" /> : null}
      <FavoriteButton itemId={s.id} compact className={cn("absolute top-1.5 left-1.5 size-7 bg-black/70 focus-visible:opacity-100", show(favorite))} />
      <div className="absolute top-1.5 right-1.5 flex gap-1">
        <button
          type="button"
          data-testid={`canvas-tray-select-${s.id}`}
          aria-label={selected ? `Deselect ${s.title}` : `Select ${s.title}`}
          aria-pressed={selected}
          onClick={(e) => onSelect(s, e)}
          className={cn(iconButton, show(selected || selectMode), selected && "bg-[#fdfdfd] text-[#0e0e0e]")}
        >
          <Check className="size-3.5" aria-hidden strokeWidth={2.5} />
        </button>
        <button type="button" data-testid={`canvas-tray-add-${s.id}`} aria-label={`Add ${s.title} to the canvas`} onClick={() => onAdd(s)} className={cn(iconButton, show(false))}>
          <Plus className="size-4" aria-hidden />
        </button>
      </div>
      {picksOn &&
        (pick ? (
          <button
            type="button"
            data-testid={`canvas-tray-role-${s.id}`}
            aria-label={`${s.title} is picked as ${ROLE_LABEL[pick.role]}; switch role`}
            onClick={() => onRole(pick)}
            className={cn(roleChip(pick.role, "tile"), "absolute bottom-1.5 left-1.5")}
          >
            {ROLE_LABEL[pick.role]}
          </button>
        ) : (
          <button
            type="button"
            data-testid={`canvas-tray-pick-${s.id}`}
            aria-label={`Pick ${s.title} for the agent`}
            onClick={() => onPick(s)}
            className={cn(iconButton, "absolute bottom-1.5 left-1.5", show(false))}
          >
            <Pin className="size-3.5" aria-hidden />
          </button>
        ))}
    </li>
  );
}
