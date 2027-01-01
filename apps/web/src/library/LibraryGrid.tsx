"use client";
import { AlertCircle, Loader2, SquareMousePointer } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
import type { ItemSummary, ItemsPage } from "@stash/schema";
import { SelectionActions, SelectionBar } from "./SelectionBar";
import { appPath, BATCH_SAVES_MAX, NearColorSchema } from "@stash/schema";
import { Button, EmptyState } from "@/ui";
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

export function LibraryGrid({ filters, heading, smartId, query, writableBoard, initial, noun = "saves", label, empty = "Nothing here yet.", toolbar = true, secondary = false, exclude, status }: {
  filters?: ReactNode; heading?: ReactNode; smartId?: string; query: ItemsQuery; writableBoard?: SourceBoard; initial?: ItemsPage; noun?: string; label?: string; empty?: string; toolbar?: boolean; secondary?: boolean; exclude?: string; status?: ReactNode;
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

  const problem = q.isPaused ? <p role="status" className="py-10 text-center text-sm text-muted-foreground">Offline. Reconnect to see your results.</p>
    : q.isError && <p role="alert" className="py-10 text-center text-sm text-muted-foreground">
      <AlertCircle aria-hidden className="mr-1 inline size-4 text-destructive" />{message} {error !== 403 &&
        <Button variant="quiet" size="sm" onClick={() => {
          if (replacePicture) window.dispatchEvent(new Event("stash:pick-picture"));
          else if (q.isFetchNextPageError) void fetchNextPage();
          else void q.refetch();
        }}>{replacePicture ? "Add picture" : "Retry"}</Button>}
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
      {toolbar && !heading && <GridStatus secondary={secondary} status={status} />}
      {heading}
      <section aria-label={label ?? "Grid"} data-testid={secondary ? "related-grid" : "library-grid"}>
        {toolbar && heading && !secondary && <CatchUp />}
        {items.length > 0
          ? <MasonryGrid key={queryKey} items={items} onNearEnd={related || problem ? undefined : onNearEnd} label={label} trackOrder={!secondary} />
          : problem ? null : q.isPending ? <p className="py-10 text-center text-sm text-muted-foreground" aria-live="polite"><Loader2 aria-hidden className="mr-1 inline size-4 motion-safe:animate-spin" />{query.imageQueryId ? "Looking at this picture…" : "Loading…"}</p>
          : <div data-testid="grid-empty"><EmptyState action={!secondary && !query.board && (query.q || query.imageQueryId || color || nearColor)
              && <Button variant="secondary" size="sm" onClick={() => router.push(appPath("/"))}>{query.q || query.imageQueryId ? "Clear search" : "Show all"}</Button>}>
              {query.imageQueryId ? "No similar pictures found." : color ? `No ${color} items here.` : empty}
            </EmptyState></div>}
        {problem}
        {related && !problem && hasNextPage && <Button variant="secondary" size="sm" className="my-stack" busy={isFetchingNextPage} onClick={onNearEnd}>More matches</Button>}
        {related && <RelatedMatches query={effective} />}
        {!related && isFetchingNextPage && <p className="py-6 text-center text-xs text-muted-foreground" aria-live="polite">Loading more…</p>}
        {!secondary && !board && <LibrarySelection items={items} unavailable={q.isError || q.isPending} />}
      </section>
    </Count.Provider>
  );
  if (smartId) return <SmartPicks id={smartId}>{grid}</SmartPicks>;
  return board ? <BoardSelection key={board.id} board={board} items={items} partial={!!nearColor || !!color || hasNextPage || items.length !== total}>{grid}</BoardSelection> : grid;
}

export function BoardSelect() {
  const { active } = useSelection();
  return <Button size="sm" variant="secondary" pressed={active} aria-keyshortcuts="M"
    icon={SquareMousePointer} onClick={toggleSelectMode}>Select</Button>;
}

function GridStatus({ secondary, status }: { secondary: boolean; status?: ReactNode }) {
  const board = useContext(BoardSelectionContext);
  return (
    <div className="grid-status flex flex-wrap items-center gap-2 py-stack empty:hidden">
      <GridCount />
      {!secondary && <CatchUp />}
      {status && <div className="ml-auto">{status}</div>}
      {board && <div className="ml-auto flex flex-wrap items-center gap-1" role="group" aria-label="Board controls">
        <BoardSelect />
      </div>}
    </div>
  );
}

function LibrarySelection({ items, unavailable }: { items: ItemSummary[]; unavailable: boolean }) {
  const sel = useSelection();
  if (!sel.active) return null;
  const visible = new Set(items.map((item) => item.id));
  const stale = unavailable || sel.ids.some((id) => !visible.has(id));
  const overLimit = sel.ids.length > BATCH_SAVES_MAX;
  return (
    <SelectionBar label="Library selection" count={sel.ids.length}
      selectAll={() => { if (!unavailable) selection.set({ active: true, ids: [...visible] }); }}
      notice={overLimit ? `Choose up to ${BATCH_SAVES_MAX} items for a canvas.` : undefined}>
      {sel.ids.length > 0 && (
        <SelectionActions itemIds={sel.ids} stale={stale} picks={sel.saves ? undefined : sel.ids.map(itemId => ({ itemId, part: null }))}>
          {!overLimit && !sel.saves && <SelectionCanvas variant="quiet" title="Library selection" disabled={stale}
            picks={sel.ids.map(itemId => ({ itemId }))} retain={remaining => selection.set({ active: true, ids: remaining.map(p => p.itemId) })} />}
          <SaveButton selection="bar" itemIds={[...sel.ids]} onDone={clearSelection} />
        </SelectionActions>
      )}
    </SelectionBar>
  );
}
