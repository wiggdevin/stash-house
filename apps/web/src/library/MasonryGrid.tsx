"use client";
import Link from "@/lib/auth/scoped-link";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from "react";
import type { ItemSummary } from "@stash/schema";
import { Panel } from "./Panel";
import { Check, Ellipsis } from "lucide-react";
import { FavoriteButton } from "@/favorites/FavoriteButton";
import { KIND_RENDERERS } from "@/kinds/registry";
import { cn } from "@/lib/cn";
import { PreviewWidthContext } from "@/lib/preview-img";
import { Badge, IconButton } from "@/ui";
import { PickButtons } from "./boards/Smart";
import { BoardSelectionContext } from "./boards/board-saves";
import { DEFAULT_ASPECT, layoutMasonry, tileSize, visibleIds, type MasonryLayout } from "./masonry";
import { PlaceOnCanvasButton } from "./PlaceOnCanvas";
import { SaveButton } from "./SaveToBoard";
import { gridOrder, toggleSelected, useGridSettings, useSelection } from "./stores";

const OVERSCAN = 900;
export const HOVER_ACTION = "pointer-events-none group-hover:pointer-events-auto group-focus-within:pointer-events-auto";
export const scrollerOf = (el: Element | null): HTMLElement | null => el?.closest<HTMLElement>("[data-scroll-container]") ?? null;
const scrollYOf = (sc: HTMLElement | null) => (sc ? sc.scrollTop : window.scrollY);
const originOf = (sc: HTMLElement | null) => (sc ? sc.getBoundingClientRect().top : 0);

function useViewport(ref: RefObject<HTMLElement | null>) {
  const [vp, setVp] = useState({ width: 1440, height: 900, scrollY: 0 });
  useEffect(() => {
    const sc = scrollerOf(ref.current), target: HTMLElement | Window = sc ?? window;
    // The server's desktop layout can widen a phone's innerWidth. clientWidth keeps the real width.
    const read = () => setVp({ width: document.documentElement.clientWidth || window.innerWidth || 1440, height: (sc ? sc.clientHeight : 0) || window.innerHeight || 900, scrollY: scrollYOf(sc) });
    read();
    let raf = 0;
    const onScroll = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(read); };
    target.addEventListener("scroll", onScroll, { passive: true }); window.addEventListener("resize", read);
    return () => { cancelAnimationFrame(raf); target.removeEventListener("scroll", onScroll); window.removeEventListener("resize", read); };
  }, [ref]);
  return vp;
}

export function MasonryGrid({ items, onNearEnd, label = "Items", trackOrder = true }: { items: readonly ItemSummary[]; onNearEnd?: () => void; label?: string; trackOrder?: boolean }) {
  const ref = useRef<HTMLDivElement>(null), vp = useViewport(ref), settings = useGridSettings(), sel = useSelection();
  const [box, setBox] = useState<{ width: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect(), sc = scrollerOf(el), next = { width: r.width, top: r.top - originOf(sc) + scrollYOf(sc) };
      setBox((p) => (p && Math.abs(p.width - next.width) < 0.5 && Math.abs(p.top - next.top) < 0.5 ? p : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure), content = scrollerOf(el)?.firstElementChild ?? document.body;
    ro.observe(el); if (content !== el) ro.observe(content);
    return () => ro.disconnect();
  }, []);

  const tiles = useMemo(() => items.map((s) => ({ id: s.id, aspect: s.cover?.width && s.cover?.height ? s.cover.width / s.cover.height : DEFAULT_ASPECT })), [items]);
  const layout: MasonryLayout = useMemo(() => layoutMasonry(tiles, { width: vp.width, height: vp.height }, settings, box && box.width > 0 ? box.width : undefined), [tiles, vp.width, vp.height, settings, box]);
  const byId = useMemo(() => new Map(items.map((s) => [s.id, s])), [items]);
  useEffect(() => { if (trackOrder) gridOrder.set(items.map((s) => s.id)); }, [items, trackOrder]);

  const anchor = useRef<{ id: string; offset: number } | null>(null), lastWidth = useRef(layout.width), top = box?.top ?? 0;
  useLayoutEffect(() => {
    if (lastWidth.current !== layout.width && anchor.current) {
      const r = layout.rects.get(anchor.current.id);
      if (r) (scrollerOf(ref.current) ?? window).scrollTo({ top: top + r.y - anchor.current.offset });
    }
    lastWidth.current = layout.width;
  }, [layout, top]);
  useEffect(() => {
    const edge = vp.scrollY - top;
    if (!box || edge < 0) { anchor.current = null; return; }
    let best: { id: string; y: number } | null = null;
    for (const col of layout.slots) for (const id of col) { const y = layout.rects.get(id)!.y; if (y >= edge) { if (!best || y < best.y) best = { id, y }; break; } }
    anchor.current = best ? { id: best.id, offset: top + best.y - vp.scrollY } : null;
  }, [vp.scrollY, layout, top, box]);

  const windowTop = vp.scrollY - top, visible = visibleIds(layout, windowTop - OVERSCAN, windowTop + vp.height + OVERSCAN);
  const shortest = Math.min(...layout.slots.map((c) => (c.length ? layout.rects.get(c[c.length - 1]!)!.y : 0)));
  const nearEnd = windowTop + vp.height + OVERSCAN * 2 >= shortest;
  useEffect(() => { if (nearEnd) onNearEnd?.(); }, [nearEnd, items.length, onNearEnd]);
  const size = tileSize(layout.columnWidth);

  return (
    <div ref={ref} data-testid="masonry-grid" data-columns={layout.columns} data-gap={layout.gapPx.toFixed(1)} role="list" aria-label={label} className="relative w-full" style={{ height: layout.height }}>
      {visible.map((id) => {
        const r = layout.rects.get(id)!;
        return <Tile key={id} summary={byId.get(id)!} rect={r} size={size} inView={r.y + r.height > windowTop && r.y < windowTop + vp.height} selecting={sel.active} selected={sel.ids.includes(id)} />;
      })}
    </div>
  );
}

const Tile = memo(function Tile({ summary, rect, size, inView, selecting, selected }: { summary: ItemSummary; rect: { x: number; y: number; width: number; height: number }; size: "small" | "medium" | "large"; inView: boolean; selecting: boolean; selected: boolean }) {
  const [actions, setActions] = useState(false);
  const compact = rect.width < 152 || rect.height < 96;
  const { Card } = KIND_RENDERERS[summary.kind], board = useContext(BoardSelectionContext);
  const entries = board?.byItem.get(summary.id), shared = entries && entries.length > 1;
  const picked = shared ? entries.filter((e) => board?.selectedIds.has(e.id)).length : 0, mixed = shared && picked > 0 && picked < entries.length;
  const name = summary.title || summary.id;
  const choose = useCallback(() => { if (board) board.choose(summary); else toggleSelected(summary.id); }, [summary, board]);
  const onClick = useCallback((e: MouseEvent) => { if (!selecting) return; e.preventDefault(); choose(); }, [selecting, choose]);
  return (
    <div role="listitem" data-testid="grid-tile" data-item-id={summary.id} data-size={size} className="group absolute" style={{ transform: `translate(${rect.x}px, ${rect.y}px)`, width: rect.width, height: rect.height }}>
      <Link href={`/i/${encodeURIComponent(summary.id)}`} scroll={false} onClick={onClick} role={selecting ? "button" : undefined} onKeyDown={selecting ? (e) => { if (e.key === " ") { e.preventDefault(); if (!e.repeat) choose(); } } : undefined} aria-label={board && selecting && entries?.length ? `${name}, ${shared ? `${picked} of ${entries.length} saves selected` : entries[0]?.part || "whole item"}` : name} aria-pressed={selecting ? (mixed ? "mixed" : selected) : undefined} data-testid="grid-tile-link" className={cn("block h-full w-full overflow-hidden rounded-grid bg-placeholder outline-none focus-visible:ring-2 focus-visible:ring-ring", selected && "ring-2 ring-brand")}>
        <div className="@container/tile h-full w-full [&>*]:h-full [&>*]:w-full"><PreviewWidthContext.Provider value={rect.width}><Card summary={summary} size={size} inView={inView} /></PreviewWidthContext.Provider></div>
      </Link>
      {selecting && (selected || shared) && (
        <Badge aria-hidden className={cn("pointer-events-none absolute top-1 left-1 flex h-5 min-w-5 items-center justify-center gap-0.5 px-1 py-0 font-medium tabular-nums", selected && "bg-brand text-paper")}>
          {selected && <Check className="size-3.5" strokeWidth={2.25} />}{shared ? `${picked}/${entries.length}` : null}
        </Badge>
      )}
      {!selecting && summary.insight?.status === "pending" && <span className="pointer-events-none absolute bottom-1 left-1 max-w-[calc(100%-0.5rem)] rounded-row bg-gray-950/90 px-2 py-1 text-xs text-white group-focus-within:opacity-0 group-hover:opacity-0">Still looking at this picture</span>}
      {!selecting && !compact && <div className="contents pointer-coarse:hidden"><PickButtons id={summary.id} /></div>}
      {!selecting && <>
        <IconButton icon={Ellipsis} label={`Actions for ${name}`} aria-haspopup="dialog" aria-expanded={actions} onClick={() => setActions(true)}
          className={cn(!compact && "hidden pointer-coarse:inline-flex", "absolute top-0 right-0 bg-transparent text-white opacity-0 actionable:hover:bg-transparent group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100 [&>svg]:size-6 [&>svg]:rounded-control [&>svg]:bg-gray-950 [&>svg]:p-1")} />
        {actions && <Panel title={summary.title || "Item actions"} close={() => setActions(false)}>
          <div className="flex flex-wrap gap-2 [&_button]:min-h-11 [&_button]:min-w-11">
            <SaveButton removeFrom={board?.source} itemIds={[summary.id]} itemTitle={summary.title} />
            <PlaceOnCanvasButton itemId={summary.id} itemTitle={summary.title} compact />
            <FavoriteButton itemId={summary.id} itemTitle={summary.title} compact />
            <PickButtons id={summary.id} inline />
          </div>
        </Panel>}
      </>}
      {!selecting && !compact && (
        <div className={cn("pointer-events-none absolute inset-x-0 top-0 flex items-start justify-end flex-wrap gap-1 p-1 opacity-0 max-sm:gap-0 max-sm:p-0 [&>button]:shrink-0 max-sm:[&>button]:size-11 pointer-coarse:[&>button]:size-11 transition-opacity duration-over group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:hidden", size === "large" && "p-3")}>
          <PlaceOnCanvasButton itemId={summary.id} itemTitle={summary.title} compact className={cn(HOVER_ACTION, size === "small" && "size-8")} />
          <SaveButton removeFrom={board?.source} itemIds={[summary.id]} itemTitle={summary.title} compact={size === "small"} className={HOVER_ACTION} />
          <FavoriteButton itemId={summary.id} itemTitle={summary.title} compact className={HOVER_ACTION} />
        </div>
      )}
    </div>
  );
});
