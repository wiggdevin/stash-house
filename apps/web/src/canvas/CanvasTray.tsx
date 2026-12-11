"use client";
/**
 * Library tray v2 (Maker-B; v1 owner C). Docked to the canvas's left edge, resizable 280..640px (default 360, kept per
 * viewer), full width below 641px. Tabs: All (with the favourite / board / kind filters), Favourites, Boards (a board
 * list, then that board), Kinds (counts from /api/facets, then that kind) and Made (the Made board). Pages load as the
 * list nears its end. Tiles drag onto the canvas with the host's pointer drag (CanvasHost.startTrayDrag, not HTML5
 * drag and drop, so touch and headless drags work). Cmd/Ctrl-click or the check button selects; dragging a selected
 * tile drags the selection (up to 24). Picks (Background / Component) feed the canvas agent through maker/picks.ts.
 * Look: docs/design/DESIGN.md, Maker-B tray panel and pick role chips.
 */
import { MADE_BOARD_ID, TRAY_TABS, type ItemKind, type ItemSummary, type Pick as PickT, type TrayTab } from "@stash/schema";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ChevronLeft, Search, SquareMousePointer, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { LibraryFilters, NO_FILTERS, hasFilters, type LibraryFilterValue } from "@/favorites/LibraryFilters";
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
import { dragItems, rangeSelected, toggleSelected } from "@/tray/selection";
import { tabClass } from "@/tray/style";
import { PicksBar, SelectionBar } from "@/tray/TrayBars";
import { BoardList, KindList } from "@/tray/TrayLists";
import { TrayTile } from "@/tray/TrayTile";
import { readTrayWidth, trayColumns, writeTrayWidth } from "@/tray/width";
import { TRAY_WIDTH } from "@stash/schema";

/** dataTransfer type for items dragged in from outside the canvas (native drag and drop). */
export const STASH_ITEM_MIME = "application/x-stash-item";

const TAB_LABEL: Record<TrayTab, string> = { all: "All", favourites: "Favourites", boards: "Boards", kinds: "Kinds", made: "Made" };

export interface CanvasTrayProps {
  onAdd: (summary: ItemSummary) => void;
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

export function CanvasTray({ onAdd, onDragStart, onClose, onSeen, canvasId: givenCanvasId, onWidthChange, embedded }: CanvasTrayProps) {
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  const [filters, setFilters] = useState<LibraryFilterValue>(NO_FILTERS);
  const [place, setPlace] = useState<TrayPlace>(TRAY_START);
  const query = trayQuery(debounced, place, filters);

  const [ownWidth, setWidth] = useState<number>(TRAY_WIDTH.default);
  useEffect(() => setWidth(readTrayWidth()), []);
  const width = embedded?.width ?? ownWidth;
  useEffect(() => onWidthChange?.(width), [width, onWidthChange]);
  const cols = trayColumns(width);

  const items = useInfiniteQuery({
    queryKey: ["canvas-tray", query ?? { q: debounced, list: place.tab }],
    queryFn: ({ pageParam, signal }) => fetchTrayPage(query!, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.pageInfo.nextCursor,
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
  const [selected, setSelected] = useState<string[]>([]);
  const order = useMemo(() => list.map((s) => s.id), [list]);
  const select = useCallback((s: ItemSummary, e: MouseEvent) => setSelected((sel) => (e.shiftKey ? rangeSelected(sel, s.id, order) : toggleSelected(sel, s.id))), [order]);
  const press = useCallback((s: ItemSummary, e: ReactPointerEvent) => onDragStart(selected.includes(s.id) ? dragItems(selected, s, known.current) : s, e), [onDragStart, selected]);
  const selectedItems = () => selected.map((id) => known.current.get(id)).filter((s): s is ItemSummary => !!s);

  const scroller = useRef<HTMLDivElement>(null);
  const more = useCallback(() => {
    const el = scroller.current;
    if (el && nearEnd(el) && hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  // A short first page that does not fill the panel: keep loading until it scrolls (or the list ends).
  useEffect(more, [more, list.length]);

  const go = (next: TrayPlace) => {
    setPlace(next);
    scroller.current?.scrollTo?.({ top: 0 });
  };
  const sub = place.tab === "boards" && place.board ? (boards.data?.find((b) => b.id === place.board)?.title ?? "Board") : place.tab === "kinds" && place.kind ? KIND_RENDERERS[place.kind].label : null;

  const emptyText = () => {
    if (place.tab === "favourites" || (place.tab === "all" && filters.favorite && !debounced && !filters.board && !filters.kind)) return "No favourites yet";
    if (place.tab === "made") return debounced ? "Nothing made matches" : "Nothing made yet. Save a make from the canvas and it lands here.";
    if (place.tab === "all" && hasFilters(filters)) return "No items match these filters";
    return debounced ? "No items match" : "No items";
  };

  const Root = embedded ? "div" : "aside";
  return (
    <Root
      data-testid="canvas-tray"
      data-hotkey-boundary
      aria-label="Library"
      style={embedded ? undefined : { width }}
      className={
        embedded
          ? "flex min-h-0 flex-1 flex-col"
          : "absolute top-0 bottom-0 left-0 z-20 flex max-w-full flex-col rounded-r-[20px] border-r border-white/[.06] bg-[#151515] shadow-[8px_0_40px_rgba(0,0,0,.35)] max-[640px]:!w-full max-[640px]:rounded-none max-[640px]:z-[45]"
      }
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        // The tray owns its keys (the host skips a hotkey boundary); Escape closes it unless a field is being edited.
        if (e.key === "Escape" && !(e.target instanceof HTMLElement && e.target.closest("input, textarea, select"))) onClose();
      }}
    >
      {embedded ? null : <ResizeHandle width={width} onWidth={setWidth} onCommit={writeTrayWidth} />}
      <div className="flex items-center gap-2 px-3 pt-3 pb-2">
        <label className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-full bg-white/[.06] px-3.5 text-sm focus-within:ring-1 focus-within:ring-white/20">
          <Search className="size-4 shrink-0 text-[#737373]" aria-hidden />
          <input
            data-testid="canvas-tray-search"
            aria-label="Search the library"
            placeholder="Search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="w-full min-w-0 bg-transparent text-white outline-none placeholder:text-[#737373]"
          />
        </label>
        <button
          type="button"
          data-testid="canvas-tray-select-mode"
          aria-label="Select several"
          aria-pressed={selectMode}
          onClick={() => setSelectMode((v) => !v)}
          className={cn("grid size-10 shrink-0 place-items-center rounded-full transition-colors duration-150", selectMode ? "bg-[#fdfdfd] text-[#0e0e0e]" : "text-[#a3a3a3] hover:bg-white/[.06] hover:text-white")}
        >
          <SquareMousePointer className="size-4" aria-hidden />
        </button>
        <button
          type="button"
          data-testid="canvas-tray-close"
          aria-label="Close library"
          onClick={onClose}
          className="grid size-10 shrink-0 place-items-center rounded-full text-[#a3a3a3] transition-colors duration-150 hover:bg-white/[.06] hover:text-white"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
      <div
        role="tablist"
        aria-label="Library views"
        onKeyDown={(e) => {
          const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
          if (!step && e.key !== "Home" && e.key !== "End") return;
          e.preventDefault();
          const at = TRAY_TABS.indexOf(place.tab);
          const next = e.key === "Home" ? 0 : e.key === "End" ? TRAY_TABS.length - 1 : (at + step + TRAY_TABS.length) % TRAY_TABS.length;
          go({ tab: TRAY_TABS[next]!, board: null, kind: null });
          requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-testid="canvas-tray-tab-${TRAY_TABS[next]}"]`)?.focus());
        }}
        className="flex gap-1 overflow-x-auto px-3 pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {TRAY_TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={place.tab === t}
            tabIndex={place.tab === t ? 0 : -1}
            data-testid={`canvas-tray-tab-${t}`}
            onClick={() => go({ tab: t, board: null, kind: null })}
            className={tabClass(place.tab === t)}
          >
            {TAB_LABEL[t]}
          </button>
        ))}
      </div>
      {place.tab === "all" && <LibraryFilters value={filters} onChange={setFilters} boards={boards.data ?? []} testIdPrefix="canvas-tray-filter" className="px-3 pb-2" />}
      {sub !== null && (
        <div className="flex items-center gap-1 px-2 pb-1">
          <button
            type="button"
            data-testid="canvas-tray-back"
            aria-label={place.tab === "boards" ? "Back to boards" : "Back to kinds"}
            onClick={() => go({ ...place, board: null, kind: null })}
            className="grid size-8 place-items-center rounded-full text-[#a3a3a3] hover:bg-white/[.06] hover:text-white"
          >
            <ChevronLeft className="size-4" aria-hidden />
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
        className="min-h-0 flex-1 overflow-y-auto px-3 pb-3"
      >
        {place.tab === "boards" && !place.board ? (
          <BoardList boards={boards.data ?? []} loading={boards.isLoading} onOpen={(b) => go({ tab: "boards", board: b.id, kind: null })} />
        ) : place.tab === "kinds" && !place.kind ? (
          <KindList facets={facets.data} loading={facets.isLoading} onOpen={(k: ItemKind) => go({ tab: "kinds", board: null, kind: k })} />
        ) : (
          <>
            {items.isLoading ? <p className="py-6 text-center text-sm text-[#737373]">Loading</p> : null}
            {items.isError ? <p className="py-6 text-center text-sm text-[#737373]">The library did not load.</p> : null}
            {items.data && !list.length ? (
              <p data-testid="canvas-tray-empty" className="px-4 py-6 text-center text-sm text-[#737373]">
                {emptyText()}
              </p>
            ) : null}
            {list.length > 0 && (
              <p className="pb-2 text-[12px] text-[#737373] tabular-nums" data-testid="canvas-tray-count">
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
                      selected={selected.includes(s.id)}
                      selectMode={selectMode}
                      favorite={favorites.isFavorite(s.id)}
                      pick={picksOn ? pickOf(s.id) : null}
                      picksOn={picksOn}
                      onPress={press}
                      onSelect={select}
                      onAdd={onAdd}
                      onPick={(x) => canvasId && addPick(canvasId, { itemId: x.id, role: "component" })}
                      onRole={(p) => canvasId && setPickRole(canvasId, p, otherRole(p))}
                    />
                  ))}
                </ul>
              ))}
            </div>
            {isFetchingNextPage ? <p className="py-3 text-center text-[12px] text-[#737373]">Loading more</p> : null}
          </>
        )}
      </div>
      {selected.length > 0 && (
        <SelectionBar
          count={selected.length}
          picksOn={picksOn}
          onAddAll={() => {
            for (const s of selectedItems()) onAdd(s);
            setSelected([]);
          }}
          onPickAll={(role) => {
            if (canvasId) for (const s of selectedItems()) addPick(canvasId, { itemId: s.id, role });
            setSelected([]);
          }}
          onClear={() => setSelected([])}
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
    </Root>
  );
}
