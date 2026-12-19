"use client";
import { appPath, mediaUrl, unscopedPath, type MediaRef } from "@stash/schema";
import { forwardRef, type KeyboardEvent, type ReactNode } from "react";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";

export interface ResultCardItem { itemId: string; title: string; cover: MediaRef | string | null; nodeIds?: readonly string[]; }
export interface ResultCardProps {
  item: ResultCardItem; badge?: ReactNode; onPlace?: (item: ResultCardItem) => void; onOpen?: (item: ResultCardItem) => void;
  onSave?: (item: ResultCardItem) => void; saved?: boolean; onHover?: (item: ResultCardItem | null) => void;
  tabIndex?: number; onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void; onFocus?: () => void; className?: string;
}

const ACTION = "pointer-events-auto h-7 rounded-md bg-black/70 px-2 text-[11px] font-medium text-white hover:bg-black focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:h-11 max-sm:min-w-11 max-sm:flex-1 pointer-coarse:h-11 pointer-coarse:min-w-11 pointer-coarse:flex-1 pointer-coarse:px-1";

export const ResultCard = forwardRef<HTMLElement, ResultCardProps>(function ResultCard(
  { item, badge, onPlace, onOpen, onSave, saved = false, onHover, tabIndex = 0, onKeyDown, onFocus, className },
  ref,
) {
  const src = coverSrc(item.cover);
  return (
    <article ref={ref} role="gridcell" tabIndex={tabIndex} aria-label={item.title || "Untitled item"} data-testid="agent-result-card" data-item-id={item.itemId}
      onKeyDown={onKeyDown} onFocus={() => { onFocus?.(); onHover?.(item); }} onBlur={() => onHover?.(null)} onPointerEnter={() => onHover?.(item)} onPointerLeave={() => onHover?.(null)}
      className={cn("group relative aspect-square w-full min-w-0 overflow-hidden rounded-md bg-gray-900 outline-none focus-visible:ring-2 focus-visible:ring-[rgb(255_255_255/.32)] pointer-coarse:aspect-auto pointer-coarse:overflow-visible pointer-coarse:bg-transparent", className)}>
      {badge}
      <div data-testid="agent-result-thumb" className="size-full overflow-hidden rounded-md bg-gray-900 pointer-coarse:aspect-square pointer-coarse:h-auto">
        {src ? <ScopedImg src={src} alt="" draggable={false} className="size-full object-cover" /> : <span className="grid size-full place-items-center p-2 text-center text-[11px] text-gray-400">{item.title}</span>}
      </div>
      <span className="pointer-events-none absolute inset-x-1 bottom-1 flex flex-wrap gap-1 opacity-0 transition-opacity duration-over group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:static pointer-coarse:mt-1 pointer-coarse:flex-nowrap pointer-coarse:opacity-100">
        {onPlace && <button type="button" tabIndex={-1} data-testid="agent-result-place" aria-label={`Place ${item.title}`} onClick={() => onPlace(item)} className={ACTION}>Place</button>}
        {onOpen && <button type="button" tabIndex={-1} data-testid="agent-result-open" aria-label={`Open ${item.title}`} onClick={() => onOpen(item)} className={ACTION}>Open</button>}
        {onSave && (
          <button type="button" tabIndex={-1} data-testid="agent-result-save" data-saved={saved || undefined} aria-label={saved ? `Saved ${item.title}. Save to another board` : `Save ${item.title}`}
            aria-haspopup="dialog" onClick={() => onSave(item)} className={cn(ACTION, saved && "bg-white text-black hover:bg-gray-200")}>
            {saved ? "Saved" : "Save"}
          </button>
        )}
      </span>
    </article>
  );
});

export function coverSrc(cover: ResultCardItem["cover"]): string | null {
  if (!cover) return null;
  if (typeof cover === "string") return unscopedPath(cover).startsWith("/media/") ? appPath(unscopedPath(cover)) : null;
  return mediaUrl(cover);
}
