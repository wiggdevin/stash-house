"use client";
/**
 * Bottom bars of tray v2: the selection bar (count, Add all, pick the selection as Background or Component, clear)
 * and the picks strip (32px role chips; a chip toggles its role, x removes it, Clear empties the picks).
 */
import { PICKS_MAX, type Pick as PickT, type PickRole } from "@stash/schema";
import { X } from "lucide-react";
import { cn } from "@/lib/cn";
import { TRAY_DRAG_MAX } from "./selection";
import { ROLE_LABEL, roleChip } from "./style";

const barBtn =
  "inline-flex h-8 shrink-0 items-center rounded-full px-2 text-[13px] font-medium text-foreground outline-none transition-colors duration-150 hover:bg-white/[.08] hover:text-white focus-visible:ring-2 focus-visible:ring-gray-400";

export function SelectionBar({
  count,
  picksOn,
  canPick,
  onAddAll,
  onPickAll,
  onClear,
}: {
  count: number;
  picksOn: boolean;
  canPick: boolean;
  onAddAll: () => void;
  onPickAll: (role: PickRole) => void;
  onClear: () => void;
}) {
  return (
    <div role="toolbar" aria-label="Selection" data-testid="canvas-tray-selection" className="flex flex-wrap items-center gap-0.5 border-t border-white/[.06] px-2 py-2">
      <span className="shrink-0 px-2 text-[13px] font-medium text-white tabular-nums">{count} selected</span>
      <button type="button" data-testid="canvas-tray-selection-clear" aria-label="Clear selection" className={cn(barBtn, "w-7 justify-center px-0")} onClick={onClear}>
        <X aria-hidden className="size-4" strokeWidth={2.15} />
      </button>
      <span className="min-w-0 flex-1" />
      <button type="button" data-testid="canvas-tray-selection-add" aria-label={`Add all ${count} to the canvas`} className={cn(barBtn, "bg-white px-3 text-black hover:bg-gray-200 hover:text-black")} onClick={onAddAll}>
        Add all {count}
      </button>
      {count > TRAY_DRAG_MAX && (
        <p className="w-full px-2 py-1 text-xs text-muted-foreground">Add all places {TRAY_DRAG_MAX} at a time. Drag up to {TRAY_DRAG_MAX}.</p>
      )}
      {picksOn && !canPick && (
        <p className="w-full px-2 py-1 text-xs text-muted-foreground">Choose fewer items to stay within {PICKS_MAX} picks.</p>
      )}
      {picksOn && canPick && (
        <>
          <button type="button" data-testid="canvas-tray-selection-background" className={barBtn} onClick={() => onPickAll("background")}>
            Background
          </button>
          <button type="button" data-testid="canvas-tray-selection-component" className={barBtn} onClick={() => onPickAll("component")}>
            Component
          </button>
        </>
      )}
    </div>
  );
}

export function PicksBar({
  picks,
  titleOf,
  onRole,
  onRemove,
  onClear,
}: {
  picks: readonly PickT[];
  titleOf: (id: string) => string;
  onRole: (p: PickT) => void;
  onRemove: (p: PickT) => void;
  onClear: () => void;
}) {
  if (!picks.length) return null;
  return (
    <section aria-label="Picks for the agent" data-testid="canvas-tray-picks" className="border-t border-white/[.06] px-3 pt-2 pb-3">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-[13px] font-medium text-muted-foreground">
          Picks <span className="text-[#737373] tabular-nums">{picks.length}</span>
        </h3>
        <button type="button" data-testid="canvas-tray-picks-clear" className="text-[13px] text-muted-foreground hover:text-white" onClick={onClear}>
          Clear
        </button>
      </div>
      <ul className="flex flex-wrap gap-1.5">
        {picks.map((p) => {
          const title = titleOf(p.itemId);
          return (
            <li key={`${p.itemId}:${p.part ?? ""}`} className={cn(roleChip(p.role, "panel"), "max-w-full pr-1.5")}>
              <button
                type="button"
                data-testid={`canvas-tray-pick-role-${p.itemId}`}
                aria-label={`${title}: ${ROLE_LABEL[p.role]}; switch role`}
                className="min-w-0 truncate rounded-full outline-none"
                onClick={() => onRole(p)}
              >
                <span className="opacity-60">{ROLE_LABEL[p.role]} · </span>
                {title}
              </button>
              <button
                type="button"
                data-testid={`canvas-tray-pick-remove-${p.itemId}`}
                aria-label={`Remove ${title} from picks`}
                className="grid size-5 shrink-0 place-items-center rounded-full opacity-60 hover:opacity-100"
                onClick={() => onRemove(p)}
              >
                <X aria-hidden className="size-4" strokeWidth={2.15} />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
