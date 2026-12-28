"use client";
import type { ItemSummary, Pick as PickT } from "@stash/schema";
import { Check, Pin, Plus } from "lucide-react";
import type { MouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { FavoriteButton } from "@/favorites/FavoriteButton";
import { KIND_RENDERERS } from "@/kinds/registry";
import { cn } from "@/lib/cn";
import { Button, IconButton } from "@/ui";
import { ROLE_LABEL, iconButton, tileRole } from "./style";

const HOVER_SHOW = "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 max-[641px]:pointer-events-auto max-[641px]:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 disabled:opacity-0 group-hover:disabled:opacity-50 group-focus-within:disabled:opacity-50 max-[641px]:disabled:opacity-50 pointer-coarse:disabled:opacity-50";

export function TrayTile({ s, selected, disabled, selectMode, favorite, pick, picksOn, onPress, onSelect, onAdd, onPick, onRole }: {
  s: ItemSummary; selected: boolean; disabled: boolean; selectMode: boolean; favorite: boolean; pick: PickT | null; picksOn: boolean;
  onPress: (s: ItemSummary, e: ReactPointerEvent) => void; onSelect: (s: ItemSummary, e: MouseEvent) => void;
  onAdd: (s: ItemSummary) => void; onPick: (s: ItemSummary) => void; onRole: (p: PickT) => void;
}) {
  const Card = KIND_RENDERERS[s.kind].Card, caption = (s.kind === "palette" && s.colors.length > 0) || (s.kind === "link" && !!s.cover);
  const lowerEdge = caption ? "bottom-9" : "bottom-0", show = (on: boolean) => (on ? "opacity-100 disabled:opacity-100" : HOVER_SHOW);
  return (
    <li data-testid={`canvas-tray-item-${s.id}`} aria-label={`${KIND_RENDERERS[s.kind].label}: ${s.title}`} data-selected={selected || undefined} onPointerDown={(e) => { if (!disabled && !(e.target as HTMLElement).closest("button")) onPress(s, e); }} onClick={(e) => { if (!disabled && !(e.target as HTMLElement).closest("button") && (selectMode || e.metaKey || e.ctrlKey || e.shiftKey)) onSelect(s, e); }} className="group relative mb-2 min-h-[88px] cursor-grab touch-pan-y overflow-hidden rounded-row bg-gray-900 select-none">
      <div className={cn("pointer-events-none", caption && "[&_figure>div]:min-h-[124px]", favorite ? "[&_[data-tile-label]]:px-6" : "max-[641px]:[&_[data-tile-label]]:px-6 pointer-coarse:[&_[data-tile-label]]:px-6")}><Card summary={s} size="small" inView={false} /></div>
      {selected && <span aria-hidden className="pointer-events-none absolute inset-0 z-[1] rounded-row ring-2 ring-white ring-inset" />}
      <FavoriteButton itemId={s.id} itemTitle={s.title} compact className={cn(iconButton, "top-0 left-0", show(favorite))} />
      <IconButton icon={Plus} label={`Add ${s.title} to the canvas`} data-testid={`canvas-tray-add-${s.id}`} disabled={disabled} onClick={() => onAdd(s)} className={cn(iconButton, "top-0 right-0 disabled:opacity-50")} />
      <IconButton icon={Check} label={selected ? `Deselect ${s.title}` : `Select ${s.title}`} pressed={selected} data-testid={`canvas-tray-select-${s.id}`} disabled={disabled} onClick={(e: MouseEvent) => onSelect(s, e)}
        className={cn(iconButton, "right-0", lowerEdge, show(selected || selectMode), selected && "text-black actionable:hover:text-black before:bg-white actionable:hover:before:bg-gray-200")} />
      {picksOn && (pick
        ? <Button size="sm" variant="quiet" data-testid={`canvas-tray-role-${s.id}`} aria-label={`${s.title} is picked as ${ROLE_LABEL[pick.role]}; switch role`} onClick={() => onRole(pick)} className={cn(tileRole(pick.role), lowerEdge)}><span className="relative truncate">{ROLE_LABEL[pick.role]}</span></Button>
        : <IconButton icon={Pin} label={`Pick ${s.title} for the agent`} data-testid={`canvas-tray-pick-${s.id}`} disabled={disabled} onClick={() => onPick(s)} className={cn(iconButton, "left-0", lowerEdge, show(false))} />)}
    </li>
  );
}
