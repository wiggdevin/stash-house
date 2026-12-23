"use client";
import { AlertCircle, Check, Columns3, Loader2, Minus, Palette, Plus, Settings2, SquareMousePointer, X } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ItemSummary, ItemsPage } from "@stash/schema";
import { SelectionAgentActions } from "@/agent-ui/SelectionAgentActions";
import { SetupAction } from "@/agent-ui/setup/SetupAction";
import { cn } from "@/lib/cn";
import { appPath, BATCH_SAVES_MAX, NearColorSchema } from "@stash/schema";
import { ExactColour } from "./ExactColour";
import { RelatedMatches } from "./RelatedMatches";
import { ApiError, type ItemsQuery } from "./api-client";
import { SmartPicks } from "./boards/Smart";
import { BoardSelection } from "./boards/BoardSelection";
import { BoardSelectionContext, selectSaves, type SourceBoard } from "./boards/board-saves";
import { COLOR_BUCKETS, bucketOf, type ColorBucket } from "./color-filter";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { MasonryGrid } from "./MasonryGrid";
import { CatchUp } from "./PictureStatus";
import { Popover } from "./Popover";
import { useItems } from "./queries";
import { SelectionCanvas } from "./SelectionCanvas";
import { SaveButton } from "./SaveToBoard";
import { clearSelection, nudgeColumns, selection, toggleSelectMode, useSelection } from "./stores";

export function LibraryGrid({ smartId, query, writableBoard, initial, noun = "saves", label, empty = "Nothing here yet.", toolbar = true, secondary = false, exclude }: {
  smartId?: string; query: ItemsQuery; writableBoard?: SourceBoard; initial?: ItemsPage; noun?: string; label?: string; empty?: string; toolbar?: boolean; secondary?: boolean; exclude?: string;
}) {
  const board = !secondary && writableBoard?.id === query.board ? writableBoard : undefined;
  const router = useRouter(), params = useSearchParams();
  const colors = secondary ? query.colors : (params?.get("colors")?.replace(/(^|,)#/g, "$1") ?? query.colors);
  const color = colors ? bucketOf(colors) : null;
  const nearColor = query.imageQueryId ? undefined : secondary ? query.nearColor : NearColorSchema.safeParse(params?.get("nearColor")).data ?? query.nearColor;
  const effective = { ...query, colors, nearColor };
  const related = !secondary && query.q && !query.imageQueryId && !nearColor && !query.similarTo;
  const q = useItems(effective, !query.imageQueryId && colors === query.colors && nearColor === query.nearColor ? initial : undefined);
  const error = q.error instanceof ApiError && q.error.code !== "cursor_expired" ? q.error.status : null;
  const replacePicture = !!query.imageQueryId && (error === 404 || error === 410 || error === 422);
  useEffect(() => {
    if (replacePicture) window.dispatchEvent(new CustomEvent("stash:expired-picture", { detail: query.imageQueryId }));
  }, [query.imageQueryId, replacePicture]);
  const message = error === 404 && replacePicture ? "This picture is no longer available." : error === 410 ? "This picture expired." : error === 422 ? "This picture may be damaged or unsupported." : error === 202 ? "This is taking longer than usual." : error === 403 ? "You don’t have access." : "Could not load items.";
  const items = useMemo(() => {
    const seen = new Set<string>(), out: ItemSummary[] = [];
    for (const p of q.data?.pages ?? []) for (const s of p.items) if (!seen.has(s.id) && s.id !== exclude) (seen.add(s.id), out.push(s));
    return out;
  }, [q.data, exclude]);
  const total = q.data?.pages.at(-1)?.pageInfo.total ?? 0, { hasNextPage, isFetchingNextPage, fetchNextPage } = q;
  const onNearEnd = useCallback(() => { if (hasNextPage && !isFetchingNextPage) void fetchNextPage(); }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  useHotkeyScope("grid", { active: !secondary });
  useHotkey("m", toggleSelectMode, "grid", !secondary);
  useHotkey("=", () => nudgeColumns(-0.1), "grid", !secondary);
  useHotkey("-", () => nudgeColumns(0.1), "grid", !secondary);
  useHotkey("escape", clearSelection, "grid", !secondary);
  useEffect(() => (secondary ? undefined : () => clearSelection()), [secondary, query.board]);

  const onColor = (value: ColorBucket | null, exact?: string) => {
    if (board && selection.get().active) selectSaves([]);
    const url = new URL(window.location.href), swatch = COLOR_BUCKETS.find((b) => b.id === value);
    if (exact) { url.searchParams.set("nearColor", exact); url.searchParams.delete("imageQueryId"); }
    else url.searchParams.delete("nearColor");
    if (swatch) url.searchParams.set("colors", swatch.swatch.slice(1)); else url.searchParams.delete("colors");
    router.push(url.pathname + url.search + url.hash, { scroll: false });
  };

  const problem = q.isPaused ? <p role="status">Offline. Reconnect to see your results.</p>
    : q.isError && <p role="alert" className="py-10 text-center text-sm text-muted-foreground">
      <AlertCircle aria-hidden className="mr-1 inline size-4 text-destructive" />{message} {error !== 403 &&
        <button className="min-h-11 min-w-11 text-white underline" onClick={() => {
          if (replacePicture) window.dispatchEvent(new Event("stash:pick-picture"));
          else if (q.isFetchNextPageError) void fetchNextPage();
          else void q.refetch();
        }}>{replacePicture ? "Add picture" : "Retry"}</button>}
    </p>;
  const grid = (
    <section aria-label={label ?? "Grid"} data-testid={secondary ? "related-grid" : "library-grid"}>
      {toolbar && <GridToolbar count={total} exact={nearColor} noun={related ? "Matches" : board ? "items" : noun} secondary={secondary} color={color} onColor={onColor} />}
      {items.length > 0
        ? <MasonryGrid items={items} onNearEnd={related || problem ? undefined : onNearEnd} label={label} trackOrder={!secondary} />
        : problem ? null : q.isPending ? <p className="py-10 text-center text-sm text-muted-foreground" aria-live="polite"><Loader2 aria-hidden className="mr-1 inline size-4 motion-safe:animate-spin" />{query.imageQueryId ? "Looking at this picture…" : "Loading…"}</p>
        : <p className="py-10 text-center text-sm text-muted-foreground" data-testid="grid-empty">{query.imageQueryId ? "No similar pictures found." : color ? `No ${color} items here.` : empty}{!secondary && !query.board && (query.q || query.imageQueryId || color || nearColor) && <button className="ml-3 min-h-11 text-white underline" onClick={() => router.push(appPath("/"))}>Clear search</button>}</p>}
      {problem}
      {related && !problem && hasNextPage && <button className="my-3 min-h-11 rounded-full bg-gray-900 px-4 text-sm text-white" disabled={isFetchingNextPage} onClick={onNearEnd}>More matches</button>}
      {related && <RelatedMatches query={effective} />}
      {isFetchingNextPage && <p className="py-6 text-center text-xs text-muted-foreground" aria-live="polite">Loading more…</p>}
      {!secondary && !board && <SelectionBar items={items} unavailable={q.isError || q.isPending} />}
    </section>
  );
  if (smartId) return <SmartPicks id={smartId}>{grid}</SmartPicks>;
  return board ? <BoardSelection key={board.id} board={board} items={items} partial={!!nearColor || !!color || hasNextPage || items.length !== total}>{grid}</BoardSelection> : grid;
}

function GridToolbar({ exact, count, noun, secondary, color, onColor }: { count: number; noun: string; secondary: boolean; color: ColorBucket | null; exact?: string; onColor: (c: ColorBucket | null, exact?: string) => void }) {
  const sel = useSelection(), board = useContext(BoardSelectionContext), [menu, setMenu] = useState<"color" | "grid" | null>(null);
  const close = useCallback(() => setMenu(null), []);
  useHotkey("g", () => setMenu((m) => (m === "grid" ? null : "grid")), "grid", !secondary);
  const icon = "inline-flex size-11 shrink-0 items-center justify-center rounded-full text-gray-400 transition-colors duration-over hover:bg-gray-900 hover:text-white";
  const row = "flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm text-gray-300 hover:bg-white/5 hover:text-white";
  const active = exact ? { label: "#" + exact, swatch: "#" + exact } : COLOR_BUCKETS.find((b) => b.id === color);
  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-2 pt-1 pb-4", board && "flex-wrap gap-2")}>
      <p className="text-xl text-gray-400" data-testid="grid-count" aria-live="polite">{noun === "Matches" ? <>Matches {count.toLocaleString("en-US")}</> : <>{count.toLocaleString("en-US")} {count === 1 ? noun.replace(/s$/, "") : noun}</>}{active && <span className="sr-only"> in {active.label.toLowerCase()}</span>}</p>
      {!secondary && <CatchUp />}
      {!secondary && (
        <div className={cn("flex items-center gap-1", board && "ml-auto flex-wrap justify-end")} role="toolbar" aria-label="Grid settings">
          {board?.controls}
          {active && <button type="button" aria-label={`Remove colour ${active.label}`} onClick={() => onColor(null)} className="flex min-h-11 items-center gap-2 rounded-full bg-gray-900 px-3 text-sm text-white">{active.label}<X className="size-4" /></button>}
          <div className="relative">
            <button type="button" data-testid="grid-color" aria-label={active ? `Colour filter: ${active.label}` : "Colour filter"} title="Colour filter" aria-haspopup="dialog" aria-expanded={menu === "color"} onClick={() => setMenu((m) => (m === "color" ? null : "color"))} className={cn(icon, (menu === "color" || active) && "text-white")}>
              {active ? <span aria-hidden className="size-5 rounded-full border-[1.5px] border-white/40" style={{ background: active.swatch }} /> : <Palette aria-hidden className="size-6" strokeWidth={1.5} />}
            </button>
            <Popover open={menu === "color"} onClose={close} label="Colour filter" testId="grid-color-menu" className="w-[304px] max-w-[calc(100vw-1.5rem)] -right-11">
              <div className="grid grid-cols-6 gap-0.5 p-1">
                {COLOR_BUCKETS.map((b) => <button key={b.id} type="button" data-testid={`grid-color-${b.id}`} aria-label={b.label} title={b.label} aria-pressed={color === b.id} onClick={() => { onColor(color === b.id ? null : b.id); close(); }} className={cn("grid size-11 place-items-center rounded-full motion-safe:transition-colors duration-over hover:bg-white/10", color === b.id && "ring-2 ring-white ring-offset-2 ring-offset-gray-950")} ><span aria-hidden className="size-8 rounded-full border border-white/30" style={{ backgroundColor: b.swatch }} /></button>)}
              </div>
              <ExactColour value={exact} apply={hex => { onColor(null, hex); close(); }} />
              {(color || exact) && <button type="button" data-testid="grid-color-clear" onClick={() => { onColor(null); close(); }} className={cn(row, "mt-1")}>Clear colour</button>}
            </Popover>
          </div>
          <div className="relative">
            <button type="button" data-testid="grid-settings" aria-label="Grid settings (G)" title="Grid settings (G)" aria-haspopup="dialog" aria-expanded={menu === "grid"} onClick={() => setMenu((m) => (m === "grid" ? null : "grid"))} className={cn(icon, (menu === "grid" || sel.active) && "text-white")}><Settings2 aria-hidden className="size-5" strokeWidth={1.5} /></button>
            <Popover open={menu === "grid"} onClose={close} label="Grid settings" testId="grid-settings-menu" className="w-56">
              <button type="button" data-testid="grid-select" aria-pressed={sel.active} onClick={() => { toggleSelectMode(); close(); }} className={row}><SquareMousePointer aria-hidden className="size-4" /><span className="flex-1">Multi-select</span>{sel.active ? <Check aria-hidden className="size-4" /> : <kbd className="text-xs text-gray-500">M</kbd>}</button>
              <div className="flex items-center gap-1 px-1 pt-1">
                <Columns3 aria-hidden className="mx-2 size-4 text-gray-500" /><span className="flex-1 text-sm text-gray-300">Columns</span>
                <button type="button" data-testid="grid-fewer" aria-label="Fewer columns (=)" title="Fewer columns (=)" onClick={() => nudgeColumns(-0.1)} className={icon}><Minus aria-hidden className="size-4" /></button>
                <button type="button" data-testid="grid-more" aria-label="More columns (-)" title="More columns (-)" onClick={() => nudgeColumns(0.1)} className={icon}><Plus aria-hidden className="size-4" /></button>
              </div>
            </Popover>
          </div>
        </div>
      )}
    </div>
  );
}

function SelectionBar({ items, unavailable }: { items: ItemSummary[]; unavailable: boolean }) {
  const sel = useSelection();
  if (!sel.active) return null;
  const visible = new Set(items.map((item) => item.id));
  const stale = unavailable || sel.ids.some((id) => !visible.has(id));
  return (
    <div className="pb-72 sm:pb-44">
      <div data-testid="selection-bar" role="group" aria-label="Library selection" className="fixed bottom-24 left-1/2 z-40 flex w-max max-w-[calc(100%-1rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-3 rounded-[28px] border-[1.5px] border-white/10 bg-gray-900/80 py-2 pr-2 pl-5 text-sm text-white backdrop-blur-[50px] max-sm:gap-1 max-sm:px-2 max-sm:[&>div]:static [&_button]:min-h-11 [&_button]:min-w-11">
        <span aria-live="polite">{sel.ids.length} selected</span>
        {sel.ids.length > 0 && <SelectionAgentActions itemIds={sel.ids} />}
        {sel.ids.length > 0 && !sel.saves && <SetupAction picks={sel.ids.map((itemId) => ({ itemId, part: null }))} stale={stale} />}
        {sel.ids.length > BATCH_SAVES_MAX ? <span role="alert">Choose up to {BATCH_SAVES_MAX} items for a canvas.</span>
          : sel.ids.length > 0 && !sel.saves && <SelectionCanvas title="Library selection" disabled={stale}
            picks={sel.ids.map((itemId) => ({ itemId }))} retain={(remaining) => selection.set({ active: true, ids: remaining.map((p) => p.itemId) })} />}
        {sel.ids.length > 0 && <SaveButton itemIds={[...sel.ids]} onDone={clearSelection} />}
        <button type="button" data-testid="selection-cancel" onClick={clearSelection} className="h-9 rounded-full px-4 text-muted-foreground hover:text-white">Cancel</button>
      </div>
    </div>
  );
}
