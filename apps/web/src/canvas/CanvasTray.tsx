"use client";
/**
 * Library tray v2 (Maker-B; v1 owner C). Docked to the canvas's left edge, resizable 280..640px (default 360, kept per
 * viewer), full width below 641px. All clears active filters. Favorites, Boards (a board
 * list, then that board) and Kind can be combined. Made opens the Made board. Pages load as the
 * list nears its end. Tiles drag onto the canvas with the host's pointer drag (CanvasHost.startTrayDrag, not HTML5
 * drag and drop, so touch and headless drags work). Cmd/Ctrl-click or the check button selects; dragging a selected
 * tile drags the selection (up to 24). Picks (Background / Component) feed the canvas agent through maker/picks.ts.
 * Look: docs/design/DESIGN.md, Maker-B tray panel and pick role chips.
 */
import { MADE_BOARD_ID, PICKS_MAX, TRAY_TABS, type ItemKind, type ItemSummary, type Pick as PickT, type TrayTab } from "@stash/schema";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ChevronLeft, Search, SquareCheck, SquareMousePointer, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { NO_FILTERS, type LibraryFilterValue } from "@/favorites/LibraryFilters";
import { useFavorites } from "@/favorites/useFavorites";
import { KIND_RENDERERS } from "@/kinds/registry";
import { api, keys } from "@/library/api-client";
import { makerApi, makerKeys } from "@/library/maker-api";
import { cn } from "@/lib/cn";
import { addPick, clearPicks, removePick, setPickRole, usePicks } from "@/maker/picks";
import { useTrayCanvasId } from "@/tray/canvas-id";
import { splitColumns } from "@/tray/columns";
import { TRAY_START, fetchTrayPage, nearEnd, trayQuery, type TrayPlace } from "@/tray/query";
import { ResizeHandle } from "@/tray/ResizeHandle";
import { TRAY_DRAG_MAX, dragItems } from "@/tray/selection";
import { useTraySelection } from "@/tray/useTraySelection";
import type { AddSelection } from "@/tray/placement";
import { useKeyboardInset } from "@/lib/useKeyboardInset";
import { PicksBar, SelectionBar } from "@/tray/TrayBars";
import { BoardList, KindList } from "@/tray/TrayLists";
import { TrayTile } from "@/tray/TrayTile";
import { readTrayWidth, trayColumns, writeTrayWidth } from "@/tray/width";
import { TRAY_WIDTH } from "@stash/schema";

/** dataTransfer type for items dragged in from outside the canvas (native drag and drop). */
export const STASH_ITEM_MIME = "application/x-stash-item";

const TAB_LABEL: Record<TrayTab, string> = { all: "All", favourites: "Favorites", boards: "Boards", kinds: "Kind", made: "Made" };

export interface CanvasTrayProps {
  onAdd: (summary: ItemSummary) => void;
  onAddSelection?: AddSelection;
  /**
   * Pointer went down on a tile: the host follows the pointer and drops the item(s) where it is released. Tray v2
   * passes every selected tile (up to TRAY_DRAG_MAX, in order); a frame under the drop point is Maker-A's to handle.
   */
  onDragStart: (summaries: ItemSummary | readonly ItemSummary[], e: ReactPointerEvent) => void;
  onClose: () => void;
  /** Every summary the tray has seen (the agent's place() resolves kinds from these). */
  onSeen: (items: ItemSummary[]) => void;
  /** The canvas the picks belong to. Falls back to the /canvas/<id> path; with neither, picks are hidden. */
  canvasId?: string;
  /** The tray's current width in px, on mount and on every resize (the host keeps the Direction card beside it). */
  onWidthChange?: (width: number) => void;
  /**
   * W2-4a: the tray body inside the canvas sidebar's Assets tab. The sidebar owns the left slot, the width and the
   * resize handle; the body fills it. Without it the tray stands alone as before (docked left, its own width).
   */
  embedded?: { width: number };
}

const otherRole = (p: PickT) => (p.role === "background" ? "component" : "background");

export function CanvasTray({ onAdd, onAddSelection, onDragStart, onClose, onSeen, canvasId: givenCanvasId, onWidthChange, embedded }: CanvasTrayProps) {
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  const [filters, setFilters] = useState<LibraryFilterValue>(NO_FILTERS);
  const [place, setPlace] = useState<TrayPlace>(TRAY_START);
  const base = trayQuery(debounced, place, filters);
  const combined = [filters.board, filters.kind, filters.favorite].filter(Boolean).length > 1;
  const query = base && combined ? trayQuery(debounced, TRAY_START, filters) : base;
  const keyboard = useKeyboardInset(true);

  const [ownWidth, setWidth] = useState<number>(TRAY_WIDTH.default);
  useEffect(() => setWidth(readTrayWidth()), []);
  const width = embedded?.width ?? ownWidth;
  useEffect(() => onWidthChange?.(width), [width, onWidthChange]);
  const cols = trayColumns(width);

  const items = useInfiniteQuery({
    queryKey: ["canvas-tray", query ?? { q: debounced, list: place.tab }],
    queryFn: ({ pageParam, signal }) => fetchTrayPage(query!, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last, pages, _cursor, cursors) => {
      const next = last.pageInfo.nextCursor;
      return next && !cursors.includes(next) && pages.length <= last.pageInfo.total ? next : null;
    },
    enabled: query !== null,
  });
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = items;
  const list = useMemo(() => {
    const seen = new Set<string>();
    const out: ItemSummary[] = [];
    for (const p of items.data?.pages ?? []) for (const s of p.items) if (!seen.has(s.id)) (seen.add(s.id), out.push(s));
    return out;
  }, [items.data]);
  const total = items.data?.pages[0]?.pageInfo.total ?? 0;

  // Every summary seen in this tray session: the selection and the picks keep their titles across tabs.
  const known = useRef(new Map<string, ItemSummary>());
  useEffect(() => {
    if (!list.length) return;
    for (const s of list) known.current.set(s.id, s);
    onSeen(list);
  }, [list, onSeen]);

  const boards = useQuery({ queryKey: keys.boards(), queryFn: ({ signal }) => api.boards(signal), retry: false });
  const facets = useQuery({
    queryKey: makerKeys.facets({ q: debounced }),
    queryFn: ({ signal }) => makerApi.facets(debounced ? { q: debounced } : {}, signal),
    enabled: place.tab === "kinds",
    retry: false,
  });
  const favorites = useFavorites();

  const canvasId = useTrayCanvasId(givenCanvasId);
  const picks = usePicks(canvasId ?? "");
  const picksOn = canvasId !== null;
  const pickOf = (id: string) => picks.find((p) => p.itemId === id && !p.part) ?? null;

  const [selectMode, setSelectMode] = useState(false);
  const order = useMemo(() => list.map((s) => s.id), [list]);
  const scope = JSON.stringify([canvasId, place, query, q.trim()]);
  const selection = useTraySelection(scope, order, total, known.current, onAdd, onAddSelection);
  const { selected, allSelected, busy } = selection;
  const selectedIds = new Set(selected);
  const pendingSearch = q.trim() !== debounced;
  const press = (s: ItemSummary, e: ReactPointerEvent) => {
    if (busy || pendingSearch) return;
    if (!selectedIds.has(s.id)) return onDragStart(s, e);
    const group = dragItems(selected, s, known.current);
    if (group.length) onDragStart(group, e);
    else selection.setMessage(`Drag up to ${TRAY_DRAG_MAX} items. Use Add all for this selection.`);
  };
  const room = PICKS_MAX - picks.length;
  const canPick = selected.length <= PICKS_MAX && selected.filter((id) => !pickOf(id)).length <= room;
  const selectLabel = allSelected ? "Deselect all" : total ? `Select all ${total}` : "Select all";

  const scroller = useRef<HTMLDivElement>(null);
  const more = useCallback(() => {
    const el = scroller.current;
    if (el && nearEnd(el) && hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  // A short first page that does not fill the panel: keep loading until it scrolls (or the list ends).
  useEffect(more, [more, list.length]);

  const go = (next: TrayPlace) => {
    scroller.current?.scrollTo?.({ top: 0 });
    if (next.tab === "favourites" && filters.favorite) {
      setFilters({ ...filters, favorite: false });
      if (place.tab === "favourites") {
        if (filters.kind) setPlace({ ...TRAY_START, tab: "kinds", kind: filters.kind });
        else if (filters.board) setPlace({ ...TRAY_START, tab: "boards", board: filters.board });
        else setPlace(TRAY_START);
      }
      return;
    }
    setFilters((current) => {
      if (next.tab === "made" || next.tab === "all") return NO_FILTERS;
      if (next.tab === "favourites") return { ...current, favorite: true };
      if (next.tab === "boards") return { ...current, board: next.board };
      return { ...current, kind: next.kind };
    });
    setPlace(next);
  };
  const board = filters.board && (boards.data?.find((b) => b.id === filters.board)?.title ?? "Board");
  const kind = filters.kind && KIND_RENDERERS[filters.kind].label;
  const sub = place.tab === "boards" ? board : place.tab === "kinds" ? kind : null;
  const context = [filters.favorite && place.tab !== "favourites" && "Favorites", place.tab !== "boards" && board, place.tab !== "kinds" && kind].filter(Boolean).join(" · ");
  const emptyText = () => {
    if (combined) return "No items match these filters";
    if (place.tab === "favourites") return "No favourites yet";
    if (place.tab === "made") return debounced ? "Nothing made matches" : "Nothing made yet. Save a make from the canvas and it lands here.";
    return debounced ? "No items match" : "No items";
  };

  const Root = embedded ? "div" : "aside";
  return (
    <Root
      data-testid="canvas-tray"
      data-hotkey-boundary
      data-canvas-undo
      aria-label="Library"
      style={embedded ? { marginBottom: keyboard } : { width, bottom: keyboard }}
      className={cn(
        "max-[641px]:[&_button]:min-h-11 max-[641px]:[&_button]:min-w-11 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11",
        "[&_button:focus-visible]:outline-2 [&_button:focus-visible]:-outline-offset-3 [&_button:focus-visible]:outline-gray-300",
        embedded
          ? "flex min-h-0 flex-1 flex-col"
          : "absolute top-0 bottom-0 left-0 z-20 flex max-w-full flex-col rounded-r-[20px] border-r border-white/[.06] bg-gray-950 shadow-[8px_0_40px_rgba(0,0,0,.35)] max-[640px]:!w-full max-[640px]:rounded-none max-[640px]:z-[45]",
      )}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        // The tray owns its keys (the host skips a hotkey boundary); Escape closes it unless a field is being edited.
        if (e.key === "Escape" && !(e.target instanceof HTMLElement && e.target.closest("input, textarea, select"))) onClose();
      }}
    >
      {embedded ? null : <ResizeHandle width={width} onWidth={setWidth} onCommit={writeTrayWidth} />}
      <div className="flex shrink-0 items-center border-b border-white/[.06] px-3">
        <div
          role="tablist"
          aria-label="Library views"
          onKeyDown={(e) => {
            const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
            if (!step && e.key !== "Home" && e.key !== "End") return;
            e.preventDefault();
            const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
            const at = tabs.indexOf(e.target as HTMLButtonElement);
            const next = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : (at + step + tabs.length) % tabs.length;
            tabs[next]?.focus();
          }}
          className="flex min-w-0 flex-1 justify-between gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {TRAY_TABS.map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={place.tab === t}
              title={t === "favourites" && filters.favorite ? "Remove Favorites filter" : undefined}
              tabIndex={place.tab === t ? 0 : -1}
              data-testid={`canvas-tray-tab-${t}`}
              onClick={() => go({ tab: t, board: null, kind: null })}
              className={cn(
                "h-9 shrink-0 border-b-2 px-1 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-gray-400 focus-visible:ring-inset max-sm:h-11 pointer-coarse:h-11",
                place.tab === t ? "border-white text-white" : "border-transparent text-muted-foreground hover:text-white",
              )}
            >
              {TAB_LABEL[t]}
            </button>
          ))}
        </div>
        {!embedded && (
          <button type="button" data-testid="canvas-tray-close" aria-label="Close library" onClick={onClose} className="ml-1 grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-white/[.06] hover:text-white">
            <X className="size-4" strokeWidth={2.15} aria-hidden />
          </button>
        )}
      </div>
      {context && (
        <div className="flex items-center gap-2 px-3 pt-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{context}</span>
          <button type="button" className="shrink-0 text-foreground hover:text-white" onClick={() => go(TRAY_START)}>Clear filters</button>
        </div>
      )}
      {sub !== null && (
        <div className="flex items-center gap-1 px-2 pb-1">
          <button
            type="button"
            data-testid="canvas-tray-back"
            aria-label={place.tab === "boards" ? "Back to boards" : "Back to kinds"}
            onClick={() => go({ ...place, board: null, kind: null })}
            className="grid size-8 place-items-center rounded-full text-[#a3a3a3] hover:bg-white/[.06] hover:text-white"
          >
            <ChevronLeft className="size-4" strokeWidth={2.15} aria-hidden />
          </button>
          <h2 className="min-w-0 flex-1 truncate text-[15px] font-medium text-white">{sub}</h2>
        </div>
      )}
      <div
        ref={scroller}
        role="tabpanel"
        aria-label={sub ?? TAB_LABEL[place.tab]}
        data-testid="canvas-tray-list"
        onScroll={more}
        className="min-h-0 flex-1 scroll-pb-20 overflow-y-auto overscroll-contain px-3 pt-2 pb-20"
      >
        {place.tab === "boards" && !place.board ? (
          <BoardList boards={boards.data ?? []} loading={boards.isLoading} onOpen={(b) => go({ tab: "boards", board: b.id, kind: null })} />
        ) : place.tab === "kinds" && !place.kind ? (
          <KindList facets={facets.data} loading={facets.isLoading} onOpen={(k: ItemKind) => go({ tab: "kinds", board: null, kind: k })} />
        ) : (
          <>
            {items.isLoading ? <p className="py-6 text-center text-sm text-muted-foreground">Loading</p> : null}
            {items.isError ? <p className="py-6 text-center text-sm text-muted-foreground">The library did not load.</p> : null}
            {items.data && !list.length ? (
              <p data-testid="canvas-tray-empty" className="px-4 py-6 text-center text-sm text-muted-foreground">
                {emptyText()}
              </p>
            ) : null}
            {list.length > 0 && (
              <p className="pb-2 text-[12px] text-muted-foreground tabular-nums" data-testid="canvas-tray-count">
                {list.length < total ? `${list.length} of ${total}` : `${total}`} {place.tab === "made" || query?.board === MADE_BOARD_ID ? "made" : "items"}
              </p>
            )}
            <div className="flex gap-2" role="group" aria-label="Items">
              {splitColumns(list, cols).map((col, i) => (
                <ul key={i} className="flex min-w-0 flex-1 flex-col">
                  {col.map((s) => (
                    <TrayTile
                      key={s.id}
                      s={s}
                      selected={selectedIds.has(s.id)}
                      disabled={busy || pendingSearch}
                      selectMode={selectMode}
                      favorite={favorites.isFavorite(s.id)}
                      pick={picksOn ? pickOf(s.id) : null}
                      picksOn={picksOn}
                      onPress={press}
                      onSelect={(item, e) => selection.select(item.id, e.shiftKey)}
                      onAdd={onAdd}
                      onPick={(x) => {
                        if (!room) return selection.setMessage(`All ${PICKS_MAX} picks are in use. Remove a pick first.`);
                        if (canvasId) addPick(canvasId, { itemId: x.id, role: "component" });
                      }}
                      onRole={(p) => canvasId && setPickRole(canvasId, p, otherRole(p))}
                    />
                  ))}
                </ul>
              ))}
            </div>
            {isFetchingNextPage ? <p className="py-3 text-center text-[12px] text-muted-foreground">Loading more</p> : null}
          </>
        )}
      </div>
      {(selected.length > 0 || selection.message || (picksOn && picks.length > 0)) && (
        <div className="mb-16 max-h-[35%] shrink-0 overflow-y-auto overscroll-contain">
          {(busy || selection.message) && (
            <div role="status" className="sticky top-0 z-10 flex items-center justify-between gap-2 border-t border-white/[.06] bg-gray-950 px-3 py-2 text-[13px] text-white tabular-nums">
              {selection.message}
              {busy && (
                <button type="button" data-testid="canvas-tray-stop" autoFocus className="h-8 shrink-0 rounded-full bg-gray-800 px-4 font-medium hover:bg-gray-700" onClick={selection.stop}>
                  Stop
                </button>
              )}
            </div>
          )}
          {!busy && selected.length > 0 && (
            <SelectionBar
              count={selected.length}
              picksOn={picksOn}
              canPick={canPick}
              onAddAll={selection.addAll}
              onPickAll={(role) => {
                if (!canvasId || !canPick) return;
                for (const itemId of selected) addPick(canvasId, { itemId, role });
                selection.clear();
              }}
              onClear={() => selection.clear()}
            />
          )}
          {picksOn && canvasId && (
            <PicksBar
              picks={picks}
              titleOf={(id) => known.current.get(id)?.title ?? id}
              onRole={(p) => setPickRole(canvasId, p, otherRole(p))}
              onRemove={(p) => removePick(canvasId, p)}
              onClear={() => clearPicks(canvasId)}
            />
          )}
        </div>
      )}
      <div className="pointer-events-none relative z-10 -mt-16 flex h-16 shrink-0 items-center px-3" data-testid="canvas-tray-search-bar">
        <div role="search" aria-label="Assets" className="pointer-events-auto flex h-11 w-full max-[641px]:h-12 pointer-coarse:h-12 items-center rounded-full border border-gray-700 bg-gray-900 pl-3.5 text-muted-foreground shadow-xl focus-within:ring-2 focus-within:ring-gray-400">
          <Search className="mr-2 size-[18px] shrink-0" strokeWidth={2.15} aria-hidden />
          <input
            data-testid="canvas-tray-search"
            aria-label="Search the library"
            placeholder="Search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="h-11 min-w-11 flex-1 bg-transparent text-sm text-white outline-none placeholder:text-muted-foreground max-sm:text-base"
          />
          <button
            type="button"
            data-testid="canvas-tray-select-mode"
            aria-label="Select several"
            title="Select several"
            aria-pressed={selectMode}
            onClick={() => setSelectMode((v) => !v)}
            className="grid size-10 shrink-0 place-items-center rounded-full hover:text-white focus-visible:ring-2 focus-visible:ring-gray-400 aria-pressed:bg-gray-700 aria-pressed:text-white max-sm:size-11"
          >
            <SquareMousePointer className="size-[18px]" strokeWidth={2.15} aria-hidden />
          </button>
          <button
            type="button"
            data-testid="canvas-tray-select-all"
            title={selectLabel}
            aria-label={selectLabel}
            aria-pressed={allSelected}
            disabled={busy || pendingSearch || !query || !total || !order.length}
            onClick={() => query && selection.selectAll(query, onSeen, () => void items.refetch())}
            className="mr-1 flex h-9 shrink-0 items-center justify-center gap-1 rounded-full bg-gray-800 px-2.5 text-xs font-medium text-white hover:bg-gray-700 disabled:opacity-40"
          >
            {width >= 320 && <SquareCheck className="size-4" strokeWidth={2.15} aria-hidden />}
            {allSelected ? "Clear" : selectLabel}
          </button>
        </div>
      </div>
    </Root>
  );
}
