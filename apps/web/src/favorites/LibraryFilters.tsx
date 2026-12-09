"use client";
/**
 * Favourite, board and kind filters (owner: Agent-C), shared by the canvas tray and the search page. Chips follow
 * the DESIGN.md chip style (28px, radius 6px, gray-700 border on gray-800, 12px medium). Board and kind are native
 * selects styled as chips, so keyboard and screen-reader behaviour come from the platform.
 */
import { ITEM_KINDS, type Board, type ItemKind } from "@stash/schema";
import { ChevronDown, Star } from "lucide-react";
import type { ReactNode } from "react";
import { KIND_RENDERERS } from "@/kinds/registry";
import { cn } from "@/lib/cn";

export interface LibraryFilterValue {
  favorite: boolean;
  board: string | null;
  kind: ItemKind | null;
}

export const NO_FILTERS: LibraryFilterValue = { favorite: false, board: null, kind: null };

export const hasFilters = (v: LibraryFilterValue): boolean => v.favorite || v.board !== null || v.kind !== null;

const CHIP =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-gray-700 bg-gray-800 px-2.5 text-xs font-medium text-gray-300 transition-colors duration-over hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const ON = "border-gray-400 text-white";

/** A native select styled as a chip, with a chevron so it reads as a menu. */
function SelectChip({ children }: { children: ReactNode }) {
  return (
    <span className="relative inline-flex">
      {children}
      <ChevronDown aria-hidden className="pointer-events-none absolute top-1/2 right-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
    </span>
  );
}

export function LibraryFilters({
  value,
  onChange,
  onClear,
  boards,
  testIdPrefix,
  className,
}: {
  value: LibraryFilterValue;
  onChange: (next: LibraryFilterValue) => void;
  /** Optional clear action for a filter owned by the caller, even when this group is empty. */
  onClear?: () => void;
  /** Boards for the picker; user boards are listed first. */
  boards: readonly Board[];
  /** data-testid prefix: `${prefix}-favorite`, `${prefix}-board`, `${prefix}-kind`, `${prefix}-clear`. */
  testIdPrefix: string;
  className?: string;
}) {
  const user = boards.filter((b) => b.origin === "user");
  const library = boards.filter((b) => b.origin !== "user");
  // A board from the URL that is not in the list (still loading, or deleted) keeps an option so the select shows it.
  const unknownBoard = value.board !== null && !boards.some((b) => b.id === value.board);
  return (
    <div role="group" aria-label="Filters" className={cn("flex flex-wrap items-center gap-1.5", className)}>
      <button
        type="button"
        data-testid={`${testIdPrefix}-favorite`}
        aria-pressed={value.favorite}
        onClick={() => onChange({ ...value, favorite: !value.favorite })}
        className={cn(CHIP, value.favorite && ON)}
      >
        <Star aria-hidden className={cn("size-3.5", value.favorite && "fill-like text-like")} />
        Favourites
      </button>
      <SelectChip>
        <select
          data-testid={`${testIdPrefix}-board`}
          aria-label="Board"
          value={value.board ?? ""}
          onChange={(e) => onChange({ ...value, board: e.target.value || null })}
          className={cn(CHIP, "max-w-[11rem] cursor-pointer appearance-none pr-7", value.board && ON)}
        >
          <option value="">All boards</option>
          {unknownBoard ? <option value={value.board!}>{value.board}</option> : null}
          {user.length ? (
            <optgroup label="Your boards">
              {user.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title}
                </option>
              ))}
            </optgroup>
          ) : null}
          {library.length ? (
            <optgroup label="Library boards">
              {library.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title}
                </option>
              ))}
            </optgroup>
          ) : null}
        </select>
      </SelectChip>
      <SelectChip>
        <select
          data-testid={`${testIdPrefix}-kind`}
          aria-label="Kind"
          value={value.kind ?? ""}
          onChange={(e) => onChange({ ...value, kind: (e.target.value || null) as ItemKind | null })}
          className={cn(CHIP, "cursor-pointer appearance-none pr-7", value.kind && ON)}
        >
          <option value="">All kinds</option>
          {ITEM_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_RENDERERS[k].label}
            </option>
          ))}
        </select>
      </SelectChip>
      {hasFilters(value) || onClear ? (
        <button
          type="button"
          data-testid={`${testIdPrefix}-clear`}
          onClick={onClear ?? (() => onChange(NO_FILTERS))}
          className="h-7 px-1.5 text-xs font-medium text-muted-foreground hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
        >
          Clear
        </button>
      ) : null}
    </div>
  );
}
