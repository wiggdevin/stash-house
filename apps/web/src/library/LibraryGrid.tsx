"use client";
/**
 * A paged, virtualised masonry over GET /api/items (owner: A). React Query keys carry the whole query, so
 * the newest query wins; load-more is keyed on the item count. Toolbar after board-1440.png: the count on the
 * left in Savee's large dim type, the palette (colour filter) icon on the right. Multi-select (M) and fewer (=)
 * / more (-) columns sit in a grid-settings menu (G) next to it, so touch screens can still reach them.
 * The items API has no colour parameter, so the colour filter runs on the client: while a colour is on, the
 * grid keeps fetching pages to the end so the matches and the count are complete.
 */
import { Check, Columns3, Minus, Palette, Plus, Settings2, SquareMousePointer } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ItemSummary, ItemsPage } from "@stash/schema";
import { SelectionAgentActions } from "@/agent-ui/SelectionAgentActions";
import { cn } from "@/lib/cn";
import type { ItemsQuery } from "./api-client";
import { COLOR_BUCKETS, matchesColor, type ColorBucket } from "./color-filter";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { MasonryGrid } from "./MasonryGrid";
import { Popover } from "./Popover";
import { useItems } from "./queries";
import { SaveButton } from "./SaveToBoard";
import { clearSelection, nudgeColumns, toggleSelectMode, useSelection } from "./stores";

export interface LibraryGridProps {
  query: ItemsQuery;
  initial?: ItemsPage;
  /** Noun for the count label ("items", "saves", "results"). */
  noun?: string;
  label?: string;
  empty?: string;
  toolbar?: boolean;
  /** Secondary grid (related items): no hotkeys, no order tracking. */
  secondary?: boolean;
  exclude?: string;
}

export function LibraryGrid({ query, initial, noun = "saves", label, empty = "Nothing here yet.", toolbar = true, secondary = false, exclude }: LibraryGridProps) {
  const q = useItems(query, initial);
  const [color, setColor] = useState<ColorBucket | null>(null);
  const items = useMemo(() => {
    const seen = new Set<string>();
    const out: ItemSummary[] = [];
    for (const p of q.data?.pages ?? [])
      for (const s of p.items) if (!seen.has(s.id) && s.id !== exclude && (!color || matchesColor(s, color))) (seen.add(s.id), out.push(s));
    return out;
  }, [q.data, exclude, color]);
  const total = q.data?.pages[0]?.pageInfo.total ?? 0;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = q;
  const onNearEnd = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  // Colour filter: read every page so the matches and the count are complete.
  const filtering = color !== null && Boolean(hasNextPage);
  useEffect(() => {
    if (color && hasNextPage && !isFetchingNextPage && !q.isError) void fetchNextPage();
  }, [color, hasNextPage, isFetchingNextPage, fetchNextPage, q.isError]);

  useHotkeyScope("grid", { active: !secondary });
  useHotkey("m", toggleSelectMode, "grid", !secondary);
  useHotkey("=", () => nudgeColumns(-0.1), "grid", !secondary);
  useHotkey("-", () => nudgeColumns(0.1), "grid", !secondary);
  useHotkey("escape", clearSelection, "grid", !secondary);
  useEffect(() => (secondary ? undefined : () => clearSelection()), [secondary]);

  return (
    <section aria-label={label ?? "Grid"} data-testid={secondary ? "related-grid" : "library-grid"}>
      {toolbar ? (
        <GridToolbar count={color ? items.length : total} counting={filtering} noun={noun} secondary={secondary} color={color} onColor={setColor} />
      ) : null}
      {q.isError ? (
        <p role="alert" className="py-10 text-center text-sm text-muted-foreground">
          Could not load items. <button className="text-white underline" onClick={() => void q.refetch()}>Retry</button>
        </p>
      ) : q.isPending ? (
        <p className="py-10 text-center text-sm text-muted-foreground" aria-live="polite">Loading…</p>
      ) : items.length === 0 && filtering ? (
        <p className="py-10 text-center text-sm text-muted-foreground" aria-live="polite">Looking for that colour…</p>
      ) : items.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground" data-testid="grid-empty">
          {color ? `No ${color} items here.` : empty}
        </p>
      ) : (
        <MasonryGrid items={items} onNearEnd={onNearEnd} label={label} trackOrder={!secondary} />
      )}
      {isFetchingNextPage && !filtering ? <p className="py-6 text-center text-xs text-muted-foreground" aria-live="polite">Loading more…</p> : null}
      {!secondary ? <SelectionBar /> : null}
    </section>
  );
}

function GridToolbar({
  count,
  counting,
  noun,
  secondary,
  color,
  onColor,
}: {
  count: number;
  counting: boolean;
  noun: string;
  secondary: boolean;
  color: ColorBucket | null;
  onColor: (c: ColorBucket | null) => void;
}) {
  const sel = useSelection();
  const [menu, setMenu] = useState<"color" | "grid" | null>(null);
  const close = useCallback(() => setMenu(null), []);
  useHotkey("g", () => setMenu((m) => (m === "grid" ? null : "grid")), "grid", !secondary);
  const icon = "inline-flex size-9 items-center justify-center rounded-full text-gray-400 transition-colors duration-over hover:bg-gray-900 hover:text-white";
  const row = "flex h-9 w-full items-center gap-3 rounded-lg px-3 text-left text-sm text-gray-300 hover:bg-white/5 hover:text-white";
  const active = COLOR_BUCKETS.find((b) => b.id === color);
  return (
    <div className="flex items-center justify-between pt-1 pb-4">
      <p className="text-2xl text-gray-600" data-testid="grid-count" aria-live="polite">
        {count.toLocaleString("en-US")}
        {counting ? "+" : ""} {noun}
        {active ? <span className="sr-only"> in {active.label.toLowerCase()}</span> : null}
      </p>
      {!secondary ? (
        <div className="flex items-center gap-1" role="toolbar" aria-label="Grid settings">
          <div className="relative">
            <button
              type="button"
              data-testid="grid-color"
              aria-label={active ? `Colour filter: ${active.label}` : "Colour filter"}
              title="Colour filter"
              aria-haspopup="dialog"
              aria-expanded={menu === "color"}
              onClick={() => setMenu((m) => (m === "color" ? null : "color"))}
              className={cn(icon, (menu === "color" || active) && "text-white")}
            >
              {active ? (
                <span aria-hidden className="size-5 rounded-full border-[1.5px] border-white/40" style={{ background: active.swatch }} />
              ) : (
                <Palette aria-hidden className="size-6" strokeWidth={1.5} />
              )}
            </button>
            <Popover open={menu === "color"} onClose={close} label="Colour filter" testId="grid-color-menu" className="w-[232px]">
              <div className="grid grid-cols-6 gap-2 p-1">
                {COLOR_BUCKETS.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    data-testid={`grid-color-${b.id}`}
                    aria-label={b.label}
                    title={b.label}
                    aria-pressed={color === b.id}
                    onClick={() => {
                      onColor(color === b.id ? null : b.id);
                      close();
                    }}
                    className={cn(
                      "size-7 rounded-full border-[1.5px] border-white/15 transition-transform duration-over hover:scale-110",
                      color === b.id && "ring-2 ring-white ring-offset-2 ring-offset-gray-950",
                    )}
                    style={{ background: b.swatch }}
                  />
                ))}
              </div>
              {color ? (
                <button
                  type="button"
                  data-testid="grid-color-clear"
                  onClick={() => {
                    onColor(null);
                    close();
                  }}
                  className={cn(row, "mt-1")}
                >
                  Clear colour
                </button>
              ) : null}
            </Popover>
          </div>
          <div className="relative">
            <button
              type="button"
              data-testid="grid-settings"
              aria-label="Grid settings (G)"
              title="Grid settings (G)"
              aria-haspopup="dialog"
              aria-expanded={menu === "grid"}
              onClick={() => setMenu((m) => (m === "grid" ? null : "grid"))}
              className={cn(icon, (menu === "grid" || sel.active) && "text-white")}
            >
              <Settings2 aria-hidden className="size-5" strokeWidth={1.5} />
            </button>
            <Popover open={menu === "grid"} onClose={close} label="Grid settings" testId="grid-settings-menu" className="w-56">
              <button
                type="button"
                data-testid="grid-select"
                aria-pressed={sel.active}
                onClick={() => {
                  toggleSelectMode();
                  close();
                }}
                className={row}
              >
                <SquareMousePointer aria-hidden className="size-4" />
                <span className="flex-1">Multi-select</span>
                {sel.active ? <Check aria-hidden className="size-4" /> : <kbd className="text-xs text-gray-500">M</kbd>}
              </button>
              <div className="flex items-center gap-1 px-1 pt-1">
                <Columns3 aria-hidden className="mx-2 size-4 text-gray-500" />
                <span className="flex-1 text-sm text-gray-300">Columns</span>
                <button type="button" data-testid="grid-fewer" aria-label="Fewer columns (=)" title="Fewer columns (=)" onClick={() => nudgeColumns(-0.1)} className={icon}>
                  <Minus aria-hidden className="size-4" />
                </button>
                <button type="button" data-testid="grid-more" aria-label="More columns (-)" title="More columns (-)" onClick={() => nudgeColumns(0.1)} className={icon}>
                  <Plus aria-hidden className="size-4" />
                </button>
              </div>
            </Popover>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function SelectionBar() {
  const sel = useSelection();
  if (!sel.active) return null;
  return (
    <div
      data-testid="selection-bar"
      className="fixed bottom-6 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-full border-[1.5px] border-white/10 bg-gray-900/80 py-2 pr-2 pl-5 text-sm text-white backdrop-blur-[50px]"
    >
      <span aria-live="polite">{sel.ids.length} selected</span>
      {sel.ids.length ? <SelectionAgentActions itemIds={sel.ids} /> : null}
      {sel.ids.length ? <SaveButton itemIds={[...sel.ids]} onDone={clearSelection} /> : null}
      <button type="button" data-testid="selection-cancel" onClick={clearSelection} className="h-9 rounded-full px-4 text-muted-foreground hover:text-white">
        Cancel
      </button>
    </div>
  );
}
