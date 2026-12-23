"use client";
import { ITEM_KINDS, type Board, type ItemKind } from "@stash/schema";
import { ChevronDown, Star } from "lucide-react";
import type { ReactNode } from "react";
import { KIND_RENDERERS } from "@/kinds/registry";
import { Button, FilterChip, control } from "@/ui";
import { cn } from "@/lib/cn";

export interface LibraryFilterValue { favorite: boolean; board: string | null; kind: ItemKind | null; }
export const NO_FILTERS: LibraryFilterValue = { favorite: false, board: null, kind: null };

const select = (active: boolean, defaultWidth: string) => cn(control(active ? "primary" : "secondary", "sm"),
  "max-w-44 cursor-pointer appearance-none pr-7 max-sm:pl-2 max-sm:pr-6", !active && defaultWidth);

const SelectChip = ({ children }: { children: ReactNode }) => (
  <span className="relative inline-flex">
    {children}
    <ChevronDown aria-hidden className="pointer-events-none absolute top-1/2 right-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
  </span>
);

export function LibraryFilters({ value, onChange, onClear, boards, testIdPrefix }: {
  value: LibraryFilterValue;
  onChange: (next: LibraryFilterValue) => void;
  onClear?: () => void;
  boards: readonly Board[];
  testIdPrefix: string;
}) {
  const user = boards.filter((b) => b.origin === "user");
  const library = boards.filter((b) => b.origin !== "user");
  const unknownBoard = value.board !== null && !boards.some((b) => b.id === value.board);
  const groups = [{ label: "Your boards", items: user }, { label: "Library boards", items: library }];
  return (
    <div role="group" aria-label="Filters" className="flex items-center gap-1 sm:gap-2">
      <FilterChip className="max-sm:gap-1 max-sm:px-2" data-testid={`${testIdPrefix}-favorite`} selected={value.favorite} onClick={() => onChange({ ...value, favorite: !value.favorite })}>
        <Star aria-hidden className={cn("size-3.5", value.favorite && "fill-like text-like")} />
        Favourites
      </FilterChip>
      <SelectChip>
        <select data-testid={`${testIdPrefix}-board`} aria-label="Board" value={value.board ?? ""} onChange={(e) => onChange({ ...value, board: e.target.value || null })} className={select(!!value.board, "max-sm:w-25")}>
          <option value="">All boards</option>
          {unknownBoard && <option value={value.board!}>{value.board}</option>}
          {groups.map((g) => g.items.length > 0 && (
            <optgroup key={g.label} label={g.label}>
              {g.items.map((b) => <option key={b.id} value={b.id}>{b.title}</option>)}
            </optgroup>
          ))}
        </select>
      </SelectChip>
      <SelectChip>
        <select data-testid={`${testIdPrefix}-kind`} aria-label="Kind" value={value.kind ?? ""} onChange={(e) => onChange({ ...value, kind: (e.target.value || null) as ItemKind | null })} className={select(!!value.kind, "max-sm:w-23")}>
          <option value="">All kinds</option>
          {ITEM_KINDS.map((k) => <option key={k} value={k}>{KIND_RENDERERS[k].label}</option>)}
        </select>
      </SelectChip>
      {(value.favorite || value.board !== null || value.kind !== null || onClear) && (
        <Button size="sm" variant="quiet" data-testid={`${testIdPrefix}-clear`} onClick={onClear ?? (() => onChange(NO_FILTERS))}>
          Clear
        </Button>
      )}
    </div>
  );
}
