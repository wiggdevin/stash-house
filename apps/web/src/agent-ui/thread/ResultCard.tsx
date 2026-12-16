"use client";
import { appPath, unscopedPath } from "@stash/schema";
import { ScopedImg } from "@/lib/auth/scoped-tags";
/**
 * The one shared result card (owner: Agent-B; dock.md §4): a square thumb (r6) that fills its grid cell, with its title;
 * on hover or focus the actions Place / Open / Save show over the thumb. On a touch screen they always show, in one row
 * under the thumb so they never cover it (review design/1d WARN 15, wave 2 BLOCK 2). Presentational only (props in, callbacks out: no store, no genui import), so genui's
 * ItemGrid can import it. Inside ResultCards it is one cell of a roving-tabindex grid.
 */
import { forwardRef, type KeyboardEvent, type ReactNode } from "react";
import { mediaUrl, type MediaRef } from "@stash/schema";
import { cn } from "@/lib/cn";

export interface ResultCardItem {
  itemId: string;
  title: string;
  /** A media ref, a same-origin `/media/...` path (canvas node cache), or null. Nothing else becomes a URL. */
  cover: MediaRef | string | null;
  /** Canvas nodes that show this item (for hover outline and click focus). */
  nodeIds?: readonly string[];
}

export interface ResultCardProps {
  item: ResultCardItem;
  badge?: ReactNode;
  onPlace?: (item: ResultCardItem) => void;
  onOpen?: (item: ResultCardItem) => void;
  onSave?: (item: ResultCardItem) => void;
  /** Saved to a board in this tab (slice 2G): Save reads Saved, and still opens the picker for another board. */
  saved?: boolean;
  /** Hover or focus enters/leaves (outline the canvas nodes). */
  onHover?: (item: ResultCardItem | null) => void;
  /** Roving tabindex: 0 for the active cell, -1 for the others. */
  tabIndex?: number;
  onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
  onFocus?: () => void;
  className?: string;
}

export const ResultCard = forwardRef<HTMLElement, ResultCardProps>(function ResultCard(
  { item, badge, onPlace, onOpen, onSave, saved = false, onHover, tabIndex = 0, onKeyDown, onFocus, className },
  ref,
) {
  const src = coverSrc(item.cover);
  // h-7 at desktop; a 44px hit area at ≤640px (dock.md §12 item 4). Place, Open and Save are wider than a narrow card
  // (a 3-column grid in a 360px pinned panel, or any card on a phone), so the row wraps inside the card, never past it.
  const action = "pointer-events-auto h-7 rounded-md bg-black/70 px-2 text-[11px] font-medium text-white hover:bg-black focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:h-11 max-sm:min-w-11 max-sm:flex-1 pointer-coarse:h-11 pointer-coarse:min-w-11 pointer-coarse:flex-1 pointer-coarse:px-1";
  return (
    <article
      ref={ref}
      role="gridcell"
      tabIndex={tabIndex}
      aria-label={item.title || "Untitled item"}
      data-testid="agent-result-card"
      data-item-id={item.itemId}
      onKeyDown={onKeyDown}
      onFocus={() => {
        onFocus?.();
        onHover?.(item);
      }}
      onBlur={() => onHover?.(null)}
      onPointerEnter={() => onHover?.(item)}
      onPointerLeave={() => onHover?.(null)}
      className={cn(
        // Coarse pointer: the card grows to the thumb plus the action row (the thumb keeps its square below).
        "group relative aspect-square w-full min-w-0 overflow-hidden rounded-md bg-gray-900 outline-none focus-visible:ring-2 focus-visible:ring-[rgb(255_255_255/.32)] pointer-coarse:aspect-auto pointer-coarse:overflow-visible pointer-coarse:bg-transparent",
        className,
      )}
    >
      {badge}
      <div data-testid="agent-result-thumb" className="size-full overflow-hidden rounded-md bg-gray-900 pointer-coarse:aspect-square pointer-coarse:h-auto">
        {src ? <ScopedImg src={src} alt="" draggable={false} className="size-full object-cover" /> : <span className="grid size-full place-items-center p-2 text-center text-[11px] text-gray-400">{item.title}</span>}
      </div>
      <span className="pointer-events-none absolute inset-x-1 bottom-1 flex flex-wrap gap-1 opacity-0 transition-opacity duration-over group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:static pointer-coarse:mt-1 pointer-coarse:flex-nowrap pointer-coarse:opacity-100">
        {onPlace ? (
          <button type="button" tabIndex={-1} data-testid="agent-result-place" aria-label={`Place ${item.title}`} onClick={() => onPlace(item)} className={action}>
            Place
          </button>
        ) : null}
        {onOpen ? (
          <button type="button" tabIndex={-1} data-testid="agent-result-open" aria-label={`Open ${item.title}`} onClick={() => onOpen(item)} className={action}>
            Open
          </button>
        ) : null}
        {onSave ? (
          <button
            type="button"
            tabIndex={-1}
            data-testid="agent-result-save"
            data-saved={saved || undefined}
            aria-label={saved ? `Saved ${item.title}. Save to another board` : `Save ${item.title}`}
            aria-haspopup="dialog"
            onClick={() => onSave(item)}
            className={cn(action, saved && "bg-white text-black hover:bg-gray-200")}
          >
            {saved ? "Saved" : "Save"}
          </button>
        ) : null}
      </span>
    </article>
  );
});

/** Only served media: a MediaRef through mediaUrl(), or a path the app serves under /media/. */
export function coverSrc(cover: ResultCardItem["cover"]): string | null {
  if (!cover) return null;
  if (typeof cover === "string") return unscopedPath(cover).startsWith("/media/") ? appPath(unscopedPath(cover)) : null;
  return mediaUrl(cover);
}
