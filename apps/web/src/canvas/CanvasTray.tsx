"use client";
import { MADE_BOARD_ID, PICKS_MAX, TRAY_TABS, TRAY_WIDTH, type ItemKind, type ItemSummary, type Pick as PickT, type TrayTab } from "@stash/schema";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ChevronLeft, Search, SquareCheck, SquareMousePointer, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { NO_FILTERS, type LibraryFilterValue } from "@/favorites/LibraryFilters";
import { useFavorites } from "@/favorites/useFavorites";
import { KIND_RENDERERS } from "@/kinds/registry";
import { api, keys } from "@/library/api-client";
import { makerApi, makerKeys } from "@/library/maker-api";
import { cn } from "@/lib/cn";
import { useKeyboardInset } from "@/lib/useKeyboardInset";
import { useItemTitles } from "@/maker/brand/data";
import { addPick, clearPicks, removePick, setPickRole, usePicks } from "@/maker/picks";
import { useTrayCanvasId } from "@/tray/canvas-id";
import { splitColumns } from "@/tray/columns";
import type { AddSelection } from "@/tray/placement";
import { TRAY_START, fetchTrayPage, nearEnd, trayQuery, type TrayPlace } from "@/tray/query";
import { ResizeHandle } from "@/tray/ResizeHandle";
import { TRAY_DRAG_MAX, dragItems } from "@/tray/selection";
import { PicksBar, SelectionBar } from "@/tray/TrayBars";
import { BoardList, KindList, LoadError } from "@/tray/TrayLists";
import { TrayTile } from "@/tray/TrayTile";
import { useTraySelection } from "@/tray/useTraySelection";
import { readTrayWidth, trayColumns, writeTrayWidth } from "@/tray/width";
import { Button, IconButton, Tooltip } from "@/ui";
import { FLOAT, PANEL, SELECTED } from "./chrome";
import { navIndex } from "./utils";

export const STASH_ITEM_MIME = "application/x-stash-item";
const TAB_LABEL: Record<TrayTab, string> = { all: "All", favourites: "Favourites", boards: "Boards", kinds: "Kind", made: "Made" };
const REMOVE_FAVORITES = "Remove Favourites filter";
const otherRole = (p: PickT) => (p.role === "background" ? "component" : "background");

export interface CanvasTrayProps {
  onAdd: (summary: ItemSummary) => void; onAddSelection?: AddSelection;
  onDragStart: (summaries: ItemSummary | readonly ItemSummary[], e: ReactPointerEvent) => void;
  onClose: () => void; onSeen: (items: ItemSummary[]) => void; canvasId?: string;
  onWidthChange?: (width: number) => void; embedded?: { width: number };
}

export function CanvasTray({ onAdd, onAddSelection, onDragStart, onClose, onSeen, canvasId: givenCanvasId, onWidthChange, embedded }: CanvasTrayProps) {
  const [q, setQ] = useState(""), [debounced, setDebounced] = useState("");
  useEffect(() => { const t = setTimeout(() => setDebounced(q.trim()), 200); return () => clearTimeout(t); }, [q]);
  const [filters, setFilters] = useState<LibraryFilterValue>(NO_FILTERS), [place, setPlace] = useState<TrayPlace>(TRAY_START);
  const base = trayQuery(debounced, place, filters), combined = [filters.board, filters.kind, filters.favorite].filter(Boolean).length > 1;
  const query = base && combined ? trayQuery(debounced, TRAY_START, filters) : base, keyboard = useKeyboardInset(true);
  const [ownWidth, setWidth] = useState<number>(TRAY_WIDTH.default);
  useEffect(() => setWidth(readTrayWidth()), []);
  const width = embedded?.width ?? ownWidth, cols = trayColumns(width);
  useEffect(() => onWidthChange?.(width), [width, onWidthChange]);

  const items = useInfiniteQuery({
    queryKey: ["canvas-tray", query ?? { q: debounced, list: place.tab }],
    queryFn: ({ pageParam, signal }) => fetchTrayPage(query!, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last, pages, _c, cursors) => (last.pageInfo.nextCursor && !cursors.includes(last.pageInfo.nextCursor) && pages.length <= last.pageInfo.total ? last.pageInfo.nextCursor : null),
    enabled: query !== null,
  });
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = items;
  const known = useRef(new Map<string, ItemSummary>());
  const list = useMemo(() => {
    const seen = new Set<string>(), out: ItemSummary[] = [];
    for (const p of items.data?.pages ?? []) for (const s of p.items) if (!seen.has(s.id)) (seen.add(s.id), known.current.set(s.id, s), out.push(s));
    return out;
  }, [items.data]);
  const total = items.data?.pages[0]?.pageInfo.total ?? 0;
  useEffect(() => { if (list.length) onSeen(list); }, [list, onSeen]);

  const boards = useQuery({ queryKey: keys.boards(), queryFn: ({ signal }) => api.boards(signal), retry: false });
  const facets = useQuery({ queryKey: makerKeys.facets({ q: debounced }), queryFn: ({ signal }) => makerApi.facets(debounced ? { q: debounced } : {}, signal), enabled: place.tab === "kinds", retry: false });
  const favorites = useFavorites(), canvasId = useTrayCanvasId(givenCanvasId), picks = usePicks(canvasId ?? ""), picksOn = canvasId !== null;
  // Picks outlive the pages this tray has loaded. Only the first load waits, so a search keeps the titles.
  const pickTitles = useItemTitles(items.isLoading && !known.current.size ? [] : picks.filter((p) => !known.current.has(p.itemId)).map((p) => p.itemId));
  const pickOf = (id: string) => picks.find((p) => p.itemId === id && !p.part) ?? null;

  const [selectMode, setSelectMode] = useState(false), order = useMemo(() => list.map((s) => s.id), [list]);
  const selection = useTraySelection(JSON.stringify([canvasId, place, query, q.trim()]), order, total, known.current, onAdd, onAddSelection);
  const { selected, allSelected, busy } = selection, selectedIds = new Set(selected), pendingSearch = q.trim() !== debounced;
  const press = (s: ItemSummary, e: ReactPointerEvent) => {
    if (busy || pendingSearch) return;
    if (!selectedIds.has(s.id)) return onDragStart(s, e);
    const group = dragItems(selected, s, known.current);
    if (group.length) onDragStart(group, e); else selection.setMessage(`Drag up to ${TRAY_DRAG_MAX} items. Use Add all for this selection.`);
  };
  const room = PICKS_MAX - picks.length, canPick = selected.length <= PICKS_MAX && selected.filter((id) => !pickOf(id)).length <= room;
  const selectLabel = allSelected ? "Deselect all" : total ? `Select all ${total}` : "Select all";

  const scroller = useRef<HTMLDivElement>(null);
  const more = useCallback(() => { if (scroller.current && nearEnd(scroller.current) && hasNextPage && !isFetchingNextPage) void fetchNextPage(); }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  useEffect(more, [more, list.length]);

  const go = (next: TrayPlace) => {
    scroller.current?.scrollTo?.({ top: 0 });
    if (next.tab === "favourites" && filters.favorite) {
      setFilters({ ...filters, favorite: false });
      if (place.tab === "favourites") setPlace(filters.kind ? { ...TRAY_START, tab: "kinds", kind: filters.kind } : filters.board ? { ...TRAY_START, tab: "boards", board: filters.board } : TRAY_START);
      return;
    }
    setFilters((cur) => next.tab === "made" || next.tab === "all" ? NO_FILTERS : next.tab === "favourites" ? { ...cur, favorite: true } : next.tab === "boards" ? { ...cur, board: next.board } : { ...cur, kind: next.kind });
    setPlace(next);
  };
  const board = filters.board && (boards.data?.find((b) => b.id === filters.board)?.title ?? "Board");
  const kind = filters.kind && KIND_RENDERERS[filters.kind].label;
  const sub = place.tab === "boards" ? board : place.tab === "kinds" ? kind : null;
  const context = [filters.favorite && place.tab !== "favourites" && "Favourites", place.tab !== "boards" && board, place.tab !== "kinds" && kind].filter(Boolean).join(" · ");
  const emptyText = combined ? "No matches" : place.tab === "favourites" ? "No favourites yet"
    : place.tab === "made" ? (debounced ? "No matches" : "Nothing made yet.") : debounced ? "No matches" : "No items";
  const statusMsg = items.isLoading ? "Loading" : items.data && !list.length ? emptyText : null;
  const Root = embedded ? "div" : "aside";

  return (
    <Root data-testid="canvas-tray" data-hotkey-boundary data-canvas-undo aria-label="Library" style={embedded ? { marginBottom: keyboard } : { width, bottom: keyboard }}
      className={cn(
        // Touch size and focus for the library tiles and lists. Shared controls bring their own.
        "max-[641px]:[&_button:not(.ui-control)]:min-h-11 max-[641px]:[&_button:not(.ui-control)]:min-w-11 pointer-coarse:[&_button:not(.ui-control)]:min-h-11 pointer-coarse:[&_button:not(.ui-control)]:min-w-11 [&_button:not(.ui-control):focus-visible]:outline-2 [&_button:not(.ui-control):focus-visible]:-outline-offset-3 [&_button:not(.ui-control):focus-visible]:outline-gray-300",
        embedded ? "flex min-h-0 flex-1 flex-col" : ["absolute top-0 bottom-0 left-0 z-20 flex max-w-full flex-col min-[641px]:rounded-r-panel max-[640px]:!w-full max-[640px]:z-[45]", PANEL],
      )}
      onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => { if (e.key === "Escape" && !(e.target instanceof HTMLElement && e.target.closest("input, textarea, select"))) onClose(); }}>
      {!embedded && <ResizeHandle width={width} onWidth={setWidth} onCommit={writeTrayWidth} />}
      <div className={cn("flex shrink-0 items-center gap-1 px-3 pb-2", !embedded && "pt-3")}>
        <div role="tablist" aria-label="Library views" className="flex min-w-0 flex-1 gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          onKeyDown={(e) => {
            const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')), idx = navIndex(e.key, tabs.indexOf(e.target as HTMLButtonElement), tabs.length);
            if (idx !== null) { e.preventDefault(); tabs[idx]?.focus(); }
          }}>
          {TRAY_TABS.map((t) => {
            const removes = t === "favourites" && filters.favorite;
            const tab = (
              <Button key={t} role="tab" aria-selected={place.tab === t} aria-description={removes ? REMOVE_FAVORITES : undefined}
                tabIndex={place.tab === t ? 0 : -1} data-testid={`canvas-tray-tab-${t}`} onClick={() => go({ tab: t, board: null, kind: null })}
                size="sm" variant="quiet" className={cn(width < 334 ? "px-1" : "px-2.5", "focus-visible:-outline-offset-2", place.tab === t && SELECTED)}>
                {TAB_LABEL[t]}
              </Button>
            );
            // Muted, not unwrapped: a change of wrapper would remount the tab and drop its focus.
            return t === "favourites" ? <Tooltip key={t} label={REMOVE_FAVORITES} muted={!removes}>{tab}</Tooltip> : tab;
          })}
        </div>
        {!embedded && <IconButton data-testid="canvas-tray-close" label="Close library" icon={X} onClick={onClose} />}
      </div>
      {context && (
        <div className="flex items-center gap-2 px-3 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{context}</span>
          <Button size="sm" variant="quiet" onClick={() => go(TRAY_START)}>Clear filters</Button>
        </div>
      )}
      {sub !== null && (
        <div className="flex items-center gap-1 px-2 pb-1">
          <IconButton data-testid="canvas-tray-back" label={place.tab === "boards" ? "Back to boards" : "Back to kinds"} icon={ChevronLeft} onClick={() => go({ ...place, board: null, kind: null })} />
          <h2 className="min-w-0 flex-1 truncate text-sm font-medium text-white">{sub}</h2>
        </div>
      )}
      <div ref={scroller} role="tabpanel" aria-label={sub ?? TAB_LABEL[place.tab]} data-testid="canvas-tray-list" onScroll={more} className="min-h-0 flex-1 scroll-pb-20 overflow-y-auto overscroll-contain px-3 pt-2 pb-20">
        {place.tab === "boards" && !place.board ? <BoardList boards={boards.data ?? []} loading={boards.isLoading} error={boards.isError && !boards.data && <LoadError busy={boards.isFetching} retry={() => void boards.refetch()}>The boards did not load.</LoadError>} onOpen={(b) => go({ tab: "boards", board: b.id, kind: null })} />
          : place.tab === "kinds" && !place.kind ? <KindList facets={facets.data} loading={facets.isLoading} onOpen={(k: ItemKind) => go({ tab: "kinds", board: null, kind: k })} />
          : (
            <>
              {statusMsg && <p data-testid={items.data && !list.length ? "canvas-tray-empty" : undefined} className="px-4 py-6 text-center text-sm text-muted-foreground">{statusMsg}</p>}
              {items.isError && <LoadError busy={items.isFetching} retry={() => void (items.isFetchNextPageError ? fetchNextPage() : items.refetch())}>The library did not load.</LoadError>}
              {list.length > 0 && <p className="pb-2 text-xs text-muted-foreground tabular-nums" data-testid="canvas-tray-count">{list.length < total ? `${list.length} of ${total}` : `${total}`} {place.tab === "made" || query?.board === MADE_BOARD_ID ? "made" : "items"}</p>}
              <div className="flex gap-2" role="group" aria-label="Items">
                {splitColumns(list, cols).map((col, i) => (
                  <ul key={i} className="flex min-w-0 flex-1 flex-col">
                    {col.map((s) => (
                      <TrayTile key={s.id} s={s} selected={selectedIds.has(s.id)} disabled={busy || pendingSearch} selectMode={selectMode} favorite={favorites.isFavorite(s.id)} pick={picksOn ? pickOf(s.id) : null} picksOn={picksOn}
                        onPress={press} onSelect={(item, e) => selection.select(item.id, e.shiftKey)} onAdd={onAdd}
                        onPick={(x) => { if (!room) return selection.setMessage(`All ${PICKS_MAX} picks are in use. Remove a pick first.`); if (canvasId) addPick(canvasId, { itemId: x.id, role: "component" }); }}
                        onRole={(p) => canvasId && setPickRole(canvasId, p, otherRole(p))} />
                    ))}
                  </ul>
                ))}
              </div>
              {isFetchingNextPage && <p className="py-3 text-center text-xs text-muted-foreground">Loading more</p>}
            </>
          )}
      </div>
      {(selected.length > 0 || selection.message || (picksOn && picks.length > 0)) && (
        <div className="mb-16 max-h-[35%] shrink-0 overflow-y-auto overscroll-contain">
          {(busy || selection.message) && (
            <div role="status" className="sticky top-0 z-10 flex items-center justify-between gap-2 border-t border-white/10 bg-surface px-3 py-2 text-xs text-white tabular-nums">
              {selection.message}
              {busy && <Button size="sm" variant="secondary" data-testid="canvas-tray-stop" autoFocus onClick={selection.stop}>Stop</Button>}
            </div>
          )}
          {!busy && selected.length > 0 && <SelectionBar count={selected.length} picksOn={picksOn} canPick={canPick} onAddAll={selection.addAll} onClear={() => selection.clear()} onPickAll={(role) => { if (!canvasId || !canPick) return; for (const itemId of selected) addPick(canvasId, { itemId, role }); selection.clear(); }} />}
          {picksOn && canvasId && <PicksBar picks={picks} titleOf={(id) => known.current.get(id)?.title ?? pickTitles.get(id) ?? "Loading…"} onRole={(p) => setPickRole(canvasId, p, otherRole(p))} onRemove={(p) => removePick(canvasId, p)} onClear={() => clearPicks(canvasId)} />}
        </div>
      )}
      <div className="pointer-events-none relative z-10 -mt-16 flex h-16 shrink-0 items-center px-3" data-testid="canvas-tray-search-bar">
        <div role="search" aria-label="Assets" className={cn(FLOAT, "pointer-events-auto flex h-11 w-full items-center gap-1 rounded-control pr-1.5 pl-4 outline-white/50 has-[input:focus]:outline-1 max-sm:h-13 max-sm:pr-1 pointer-coarse:h-13 pointer-coarse:pr-1")}>
          <Search className="mr-1 size-4 shrink-0 text-muted-foreground" aria-hidden />
          <input data-testid="canvas-tray-search" aria-label="Search the library" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} className="h-11 min-w-11 flex-1 bg-transparent text-sm text-white outline-none placeholder:text-muted-foreground max-sm:text-base pointer-coarse:text-base" />
          <IconButton data-testid="canvas-tray-select-mode" label="Select several" icon={SquareMousePointer} pressed={selectMode} onClick={() => setSelectMode((v) => !v)} />
          <IconButton data-testid="canvas-tray-select-all" label={selectLabel} icon={SquareCheck} pressed={allSelected} disabled={busy || pendingSearch || !query || !total || !order.length}
            onClick={() => query && selection.selectAll(query, onSeen, () => void items.refetch())} />
        </div>
      </div>
    </Root>
  );
}
