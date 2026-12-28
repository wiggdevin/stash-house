"use client";
import { PICKS_MAX, type Pick as PickT, type PickRole } from "@stash/schema";
import { X } from "lucide-react";
import { Button, IconButton, SectionHeader } from "@/ui";
import { ROLE_LABEL, roleVariant } from "./style";

export const SelectionBar = ({ count, picksOn, canPick, onAddAll, onPickAll, onClear }: {
  count: number; picksOn: boolean; canPick: boolean; onAddAll: () => void; onPickAll: (role: PickRole) => void; onClear: () => void;
}) => (
  <div role="toolbar" aria-label="Selection" data-testid="canvas-tray-selection" className="flex flex-wrap items-center gap-1 border-t border-white/10 px-3 py-2">
    <span className="shrink-0 text-xs font-medium text-white tabular-nums">{count} selected</span>
    <IconButton icon={X} label="Clear selection" data-testid="canvas-tray-selection-clear" onClick={onClear} />
    <Button size="sm" className="ml-auto" data-testid="canvas-tray-selection-add" aria-label={`Add all ${count} to the canvas`} onClick={onAddAll}>Add all {count}</Button>
    {picksOn && (canPick ? (
      <div role="group" aria-label="Pick for the agent" className="flex w-full items-center">
        <span className="text-xs text-muted-foreground">Pick as</span>
        <Button size="sm" variant="quiet" data-testid="canvas-tray-selection-background" onClick={() => onPickAll("background")}>Background</Button>
        <Button size="sm" variant="quiet" data-testid="canvas-tray-selection-component" onClick={() => onPickAll("component")}>Component</Button>
      </div>
    ) : <p className="w-full py-1 text-xs text-muted-foreground">Choose fewer items to stay within {PICKS_MAX} picks.</p>)}
  </div>
);

export const PicksBar = ({ picks, titleOf, onRole, onRemove, onClear }: {
  picks: readonly PickT[]; titleOf: (id: string) => string; onRole: (p: PickT) => void; onRemove: (p: PickT) => void; onClear: () => void;
}) => !picks.length ? null : (
  <section aria-label="Picks for the agent" data-testid="canvas-tray-picks" className="border-t border-white/10 px-3 py-2">
    <SectionHeader action={<Button size="sm" variant="quiet" className="-mr-3" data-testid="canvas-tray-picks-clear" onClick={onClear}>Clear</Button>}>Picks <span className="tabular-nums">{picks.length}</span></SectionHeader>
    <ul className="flex flex-wrap gap-x-2 gap-y-1">
      {picks.map((p) => {
        const title = titleOf(p.itemId);
        return (
          <li key={`${p.itemId}:${p.part ?? ""}`} className="flex max-w-full min-w-0 items-center">
            <Button size="sm" variant={roleVariant(p.role)} className="min-w-0 shrink" data-testid={`canvas-tray-pick-role-${p.itemId}`} aria-label={`${title}: ${ROLE_LABEL[p.role]}; switch role`} onClick={() => onRole(p)}><span className="truncate">{ROLE_LABEL[p.role]} · {title}</span></Button>
            <IconButton icon={X} label={`Remove ${title} from picks`} data-testid={`canvas-tray-pick-remove-${p.itemId}`} onClick={() => onRemove(p)} />
          </li>
        );
      })}
    </ul>
  </section>
);
