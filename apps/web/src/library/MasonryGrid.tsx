"use client";
/**
 * Savee masonry grid (owner: A). Exact slots from layoutMasonry(); only tiles near the viewport mount
 * (virtualised columns). Tiles render through KIND_RENDERERS[kind].Card inside a box sized from the slot,
 * so a card's own height never drives layout. Keeps the first visible tile's offset across resizes.
 */
import Link from "@/lib/auth/scoped-link";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from "react";
import type { ItemSummary } from "@stash/schema";
import { Check } from "lucide-react";
import { BoardSelectionContext } from "./boards/board-saves";
import { FavoriteButton } from "@/favorites/FavoriteButton";
import { KIND_RENDERERS } from "@/kinds/registry";
import { cn } from "@/lib/cn";
import { DEFAULT_ASPECT, layoutMasonry, tileSize, visibleIds, type MasonryLayout } from "./masonry";
import { gridOrder, toggleSelected, useGridSettings, useSelection } from "./stores";
import { PlaceOnCanvasButton } from "./PlaceOnCanvas";
import { SaveButton } from "./SaveToBoard";

const OVERSCAN = 900;
/** Tailwind v4 applies group-hover only under (hover: hover), so a touch tap never lands on an invisible action. */
export const HOVER_ACTION = "pointer-events-none group-hover:pointer-events-auto group-focus-within:pointer-events-auto";

function aspectOf(s: ItemSummary): number {
  const w = s.cover?.width;
  const h = s.cover?.height;
  return w && h ? w / h : DEFAULT_ASPECT;
}

/**
 * The element that scrolls this grid: the nearest `[data-scroll-container]` ancestor (the item modal), else the
 * window (null). A grid inside the modal must read and set that box's scroll, not the window's, which does not move.
 */
export function scrollerOf(el: Element | null): HTMLElement | null {
  return el?.closest<HTMLElement>("[data-scroll-container]") ?? null;
}
const scrollYOf = (sc: HTMLElement | null) => (sc ? sc.scrollTop : window.scrollY);
/** Document-space y of the scroller's top edge (0 for the window). */
const originOf = (sc: HTMLElement | null) => (sc ? sc.getBoundingClientRect().top : 0);

function useViewport(ref: RefObject<HTMLElement | null>) {
  const [vp, setVp] = useState({ width: 1440, height: 900, scrollY: 0 });
  useEffect(() => {
    const sc = scrollerOf(ref.current);
    const read = () =>
      setVp({
        width: window.innerWidth || 1440,
        height: (sc ? sc.clientHeight : 0) || window.innerHeight || 900,
        scrollY: scrollYOf(sc),
      });
    read();
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(read);
    };
    const target: HTMLElement | Window = sc ?? window;
    target.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", read);
    return () => {
      cancelAnimationFrame(raf);
      target.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", read);
    };
  }, [ref]);
  return vp;
}

export interface MasonryGridProps {
  items: readonly ItemSummary[];
  /** Called when the window nears the end of the placed tiles (load more). */
  onNearEnd?: () => void;
  label?: string;
  /** Publish the order for prev/next in the item modal (false for secondary grids such as "related"). */
  trackOrder?: boolean;
}

export function MasonryGrid({ items, onNearEnd, label = "Items", trackOrder = true }: MasonryGridProps) {
  const ref = useRef<HTMLDivElement>(null);
  const vp = useViewport(ref);
  const settings = useGridSettings();
  const sel = useSelection();
  const [box, setBox] = useState<{ width: number; top: number } | null>(null);

  // Measure the content box. jsdom/SSR have no layout: fall back to the viewport math.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const sc = scrollerOf(el);
      setBox((prev) => {
        const next = { width: r.width, top: r.top - originOf(sc) + scrollYOf(sc) };
        // ignore sub-pixel jitter (PRIOR-SAVEE rule 14)
        return prev && Math.abs(prev.width - next.width) < 0.5 && Math.abs(prev.top - next.top) < 0.5 ? prev : next;
      });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // Content above can grow (a "More like this" grid answering after this one) and move the grid without
    // resizing it: watch the page content too, so `top` follows (Spec 3B1 review).
    const content = scrollerOf(el)?.firstElementChild ?? document.body;
    if (content !== el) ro.observe(content);
    return () => ro.disconnect();
  }, []);

  const tiles = useMemo(() => items.map((s) => ({ id: s.id, aspect: aspectOf(s) })), [items]);
  const width = box && box.width > 0 ? box.width : undefined;
  const layout: MasonryLayout = useMemo(
    () => layoutMasonry(tiles, { width: vp.width, height: vp.height }, settings, width),
    [tiles, vp.width, vp.height, settings, width],
  );
  const byId = useMemo(() => new Map(items.map((s) => [s.id, s])), [items]);

  useEffect(() => {
    if (trackOrder) gridOrder.set(items.map((s) => s.id));
  }, [items, trackOrder]);

  // Scroll anchor: remember the first tile at or below the top edge and keep its offset across resizes.
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  const lastWidth = useRef(layout.width);
  const top = box?.top ?? 0;
  useLayoutEffect(() => {
    if (lastWidth.current !== layout.width && anchor.current) {
      const r = layout.rects.get(anchor.current.id);
      if (r) (scrollerOf(ref.current) ?? window).scrollTo({ top: top + r.y - anchor.current.offset });
    }
    lastWidth.current = layout.width;
  }, [layout, top]);
  useEffect(() => {
    // An anchor taken before the box is measured has top=0 and scrolls a fresh page down by the header height.
    if (!box) {
      anchor.current = null;
      return;
    }
    const edge = vp.scrollY - top;
    // The grid starts below the top edge: the reader is above it, so a resize has no place in it to keep. Restoring
    // one would scroll them down to the grid when content above it grows (the modal's first width is scaled).
    if (edge < 0) {
      anchor.current = null;
      return;
    }
    let best: { id: string; y: number } | null = null;
    for (const col of layout.slots) {
      for (const id of col) {
        const y = layout.rects.get(id)!.y;
        if (y >= edge) {
          if (!best || y < best.y) best = { id, y };
          break;
        }
      }
    }
    anchor.current = best ? { id: best.id, offset: top + best.y - vp.scrollY } : null;
  }, [vp.scrollY, layout, top, box]);

  const windowTop = vp.scrollY - top;
  const visible = visibleIds(layout, windowTop - OVERSCAN, windowTop + vp.height + OVERSCAN);

  // Load more when the window nears the shortest column's end (keyed on item count by the caller).
  const shortest = Math.min(...layout.slots.map((c) => (c.length ? layout.rects.get(c[c.length - 1]!)!.y : 0)));
  const nearEnd = windowTop + vp.height + OVERSCAN * 2 >= shortest;
  useEffect(() => {
    if (nearEnd) onNearEnd?.();
  }, [nearEnd, items.length, onNearEnd]);

  const size = tileSize(layout.columnWidth);

  return (
    <div
      ref={ref}
      data-testid="masonry-grid"
      data-columns={layout.columns}
      data-gap={layout.gapPx.toFixed(1)}
      role="list"
      aria-label={label}
      className="relative w-full"
      style={{ height: layout.height }}
    >
      {visible.map((id) => {
        const s = byId.get(id)!;
        const r = layout.rects.get(id)!;
        const inView = r.y + r.height > windowTop && r.y < windowTop + vp.height;
        return (
          <Tile key={id} summary={s} rect={r} size={size} inView={inView} selecting={sel.active} selected={sel.ids.includes(id)} />
        );
      })}
    </div>
  );
}

function Tile({
  summary,
  rect,
  size,
  inView,
  selecting,
  selected,
}: {
  summary: ItemSummary;
  rect: { x: number; y: number; width: number; height: number };
  size: "small" | "medium" | "large";
  inView: boolean;
  selecting: boolean;
  selected: boolean;
}) {
  const { Card } = KIND_RENDERERS[summary.kind];
  const board = useContext(BoardSelectionContext);
  const entries = board?.byItem.get(summary.id);
  const shared = entries && entries.length > 1;
  const picked = shared ? entries.filter((entry) => board?.selectedIds.has(entry.id)).length : 0;
  const mixed = shared && picked > 0 && picked < entries.length;
  const onClick = useCallback(
    (e: MouseEvent) => {
      if (!selecting) return;
      e.preventDefault();
      if (board) board.choose(summary);
      else toggleSelected(summary.id);
    },
    [selecting, summary, board],
  );
  return (
    <div
      role="listitem"
      data-testid="grid-tile"
      data-item-id={summary.id}
      data-size={size}
      className="group absolute"
      style={{ transform: `translate(${rect.x}px, ${rect.y}px)`, width: rect.width, height: rect.height }}
    >
      <Link
        href={`/i/${encodeURIComponent(summary.id)}`}
        scroll={false}
        onClick={onClick}
        role={board && selecting ? "button" : undefined}
        onKeyDown={board && selecting ? (e) => {
          if (e.key === " ") {
            e.preventDefault();
            if (!e.repeat) board.choose(summary);
          }
        } : undefined}
        aria-label={board && selecting && entries?.length
          ? `${summary.title || summary.id}, ${shared ? `${picked} of ${entries.length} saves selected` : entries[0]?.part || "whole item"}`
          : summary.title || summary.id}
        aria-pressed={selecting ? mixed ? "mixed" : selected : undefined}
        data-testid="grid-tile-link"
        className={cn(
          "block h-full w-full overflow-hidden rounded-grid bg-placeholder outline-none focus-visible:ring-2 focus-visible:ring-ring",
          selected && "ring-2 ring-brand",
        )}
      >
        <div className="h-full w-full [&>*]:h-full [&>*]:w-full">
          <Card summary={summary} size={size} inView={inView} />
        </div>
      </Link>
      {board && selecting && (selected || shared) ? (
        <span aria-hidden className={cn("pointer-events-none absolute top-1 left-1 flex h-5 min-w-5 items-center justify-center gap-0.5 rounded-full px-1 text-xs font-medium text-white", selected ? "bg-brand" : "bg-gray-950")}>
          {selected ? <Check className="size-3.5" strokeWidth={2.25} /> : null}
          {shared ? `${picked}/${entries.length}` : null}
        </span>
      ) : null}
      {!selecting ? (
        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 top-0 flex items-start justify-end gap-1.5 p-2 opacity-0 transition-opacity duration-over group-focus-within:opacity-100 group-hover:opacity-100",
            size === "large" && "p-3",
          )}
        >
          {/* Hidden actions take no taps: they accept the pointer only while shown (hover on a hover device, or focus). */}
          <FavoriteButton itemId={summary.id} itemTitle={summary.title} compact className={HOVER_ACTION} />
          <PlaceOnCanvasButton itemId={summary.id} itemTitle={summary.title} compact className={cn(HOVER_ACTION, size === "small" && "size-8")} />
          <SaveButton removeFrom={board?.source} itemIds={[summary.id]} itemTitle={summary.title} compact={size === "small"} className={HOVER_ACTION} />
        </div>
      ) : null}
    </div>
  );
}
