"use client";
import { AlertCircle, Loader2, SquareMousePointer } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
import type { ItemSummary, ItemsPage } from "@stash/schema";
import { SelectionAgentActions } from "@/agent-ui/SelectionAgentActions";
import { SetupAction } from "@/agent-ui/setup/SetupAction";
import { appPath, BATCH_SAVES_MAX, NearColorSchema } from "@stash/schema";
import { Button } from "@/ui";
import { Tray } from "./Tray";
import { RelatedMatches } from "./RelatedMatches";
import { ApiError, type ItemsQuery } from "./api-client";
import { SmartPicks } from "./boards/Smart";
import { BoardSelection } from "./boards/BoardSelection";
import { BoardSelectionContext, type SourceBoard } from "./boards/board-saves";
import { bucketOf } from "./color-filter";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { MasonryGrid } from "./MasonryGrid";
import { CatchUp } from "./PictureStatus";
import { useItems } from "./queries";
import { SelectionCanvas } from "./SelectionCanvas";
import { SaveButton } from "./SaveToBoard";
import { clearSelection, nudgeColumns, selection, toggleSelectMode, useSelection } from "./stores";

const Count = createContext<ReactNode>(null);
export function GridCount() {
  return useContext(Count);
}

export function LibraryGrid({ filters, heading, smartId, query, writableBoard, initial, noun = "saves", label, empty = "Nothing here yet.", toolbar = true, secondary = false, exclude }: {
  filters?: ReactNode; heading?: ReactNode; smartId?: string; query: ItemsQuery; writableBoard?: SourceBoard; initial?: ItemsPage; noun?: string; label?: string; empty?: string; toolbar?: boolean; secondary?: boolean; exclude?: string;
}) {
  const board = !secondary && writableBoard?.id === query.board ? writableBoard : undefined;
  const router = useRouter(), params = useSearchParams();
  const colors = secondary ? query.colors : (params?.get("colors")?.replace(/(^|,)#/g, "$1") ?? query.colors);
  const color = colors ? bucketOf(colors.split(",")[0]!) : null;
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
  useHotkey("escape", clearSelection, "grid", !secondary && !toolbar);
  const queryKey = JSON.stringify(query);
  useEffect(() => (secondary ? undefined : () => clearSelection()), [secondary, queryKey]);

  const problem = q.isPaused ? <p role="status">Offline. Reconnect to see your results.</p>
    : q.isError && <p role="alert" className="py-10 text-center text-sm text-muted-foreground">
      <AlertCircle aria-hidden className="mr-1 inline size-4 text-destructive" />{message} {error !== 403 &&
        <button className="min-h-11 min-w-11 text-white underline" onClick={() => {
          if (replacePicture) window.dispatchEvent(new Event("stash:pick-picture"));
          else if (q.isFetchNextPageError) void fetchNextPage();
          else void q.refetch();
        }}>{replacePicture ? "Add picture" : "Retry"}</button>}
    </p>;
  const boardPage = !!query.board && !filters;
  const unit = board && !heading ? "items" : noun;
  const active = nearColor ? "#" + nearColor : color;
  const count = <span className="text-xs text-muted-foreground tabular-nums" data-testid="grid-count" aria-live="polite">
    {total.toLocaleString("en-US")} {total === 1 ? unit.replace(/s$/, "") : unit}
    {active && <span className="sr-only"> in {active}</span>}
  </span>;
  const grid = (
    <Count.Provider value={count}>
      {toolbar && !secondary && <Tray board={boardPage} filters={filters} color={color} exact={nearColor} />}
      {toolbar && !heading && <GridStatus secondary={secondary} />}
      {heading}
      <section aria-label={label ?? "Grid"} data-testid={secondary ? "related-grid" : "library-grid"}>
        {toolbar && heading && !secondary && <CatchUp />}
        {items.length > 0
          ? <MasonryGrid key={queryKey} items={items} onNearEnd={related || problem ? undefined : onNearEnd} label={label} trackOrder={!secondary} />
          : problem ? null : q.isPending ? <p className="py-10 text-center text-sm text-muted-foreground" aria-live="polite"><Loader2 aria-hidden className="mr-1 inline size-4 motion-safe:animate-spin" />{query.imageQueryId ? "Looking at this picture…" : "Loading…"}</p>
          : <p className="py-10 text-center text-sm text-muted-foreground" data-testid="grid-empty">{query.imageQueryId ? "No similar pictures found." : color ? `No ${color} items here.` : empty}{!secondary && !query.board && (query.q || query.imageQueryId || color || nearColor) && <button className="ml-3 min-h-11 text-white underline" onClick={() => router.push(appPath("/"))}>Clear search</button>}</p>}
        {problem}
        {related && !problem && hasNextPage && <button className="my-3 min-h-11 rounded-full bg-gray-900 px-4 text-sm text-white" disabled={isFetchingNextPage} onClick={onNearEnd}>More matches</button>}
        {related && <RelatedMatches query={effective} />}
        {isFetchingNextPage && <p className="py-6 text-center text-xs text-muted-foreground" aria-live="polite">Loading more…</p>}
        {!secondary && !board && <SelectionBar items={items} unavailable={q.isError || q.isPending} />}
      </section>
    </Count.Provider>
  );
  if (smartId) return <SmartPicks id={smartId}>{grid}</SmartPicks>;
  return board ? <BoardSelection key={board.id} board={board} items={items} partial={!!nearColor || !!color || hasNextPage || items.length !== total}>{grid}</BoardSelection> : grid;
}

export function BoardSelect() {
  const { active } = useSelection();
  return <Button size="sm" variant={active ? "primary" : "secondary"} aria-pressed={active} aria-keyshortcuts="M"
    icon={SquareMousePointer} onClick={toggleSelectMode}>{active ? "Done" : "Select"}</Button>;
}

function GridStatus({ secondary }: { secondary: boolean }) {
  const board = useContext(BoardSelectionContext);
  return (
    <div className="grid-status flex flex-wrap items-center gap-2 py-stack empty:hidden">
      <GridCount />
      {!secondary && <CatchUp />}
      {board && <div className="ml-auto flex flex-wrap items-center gap-1" role="group" aria-label="Board controls">
        {board.selectAll && <Button variant="quiet" disabled={board.selectAll.disabled} onClick={board.selectAll.onClick}>{board.selectAll.label}</Button>}
        <BoardSelect />
      </div>}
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
