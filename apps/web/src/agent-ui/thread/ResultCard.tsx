"use client";
import { appPath, mediaUrl, unscopedPath, type MediaRef } from "@stash/schema";
import { Check } from "lucide-react";
import { forwardRef, type KeyboardEvent, type ReactNode } from "react";
import { Button, MediaTile } from "@/ui";
import { cn } from "@/lib/cn";

export interface ResultCardItem { itemId: string; title: string; cover: MediaRef | string | null; nodeIds?: readonly string[]; }
interface ResultCardProps { item: ResultCardItem; badge?: ReactNode; onPlace?: (item: ResultCardItem) => void; onOpen?: (item: ResultCardItem) => void; onSave?: (item: ResultCardItem) => void; saved?: boolean; onHover?: (item: ResultCardItem | null) => void; tabIndex?: number; onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void; onFocus?: () => void; className?: string; }
const ACTION = "min-w-11 px-2 max-sm:px-1 pointer-coarse:flex-1 pointer-coarse:px-1";

export const ResultCard = forwardRef<HTMLElement, ResultCardProps>(function ResultCard({ item, badge, onPlace, onOpen, onSave, saved = false, onHover, tabIndex = 0, onKeyDown, onFocus, className }, ref) {
  const src = coverSrc(item.cover);
  return (
    <article ref={ref} role="gridcell" tabIndex={tabIndex} aria-label={item.title || "Untitled item"} data-testid="agent-result-card" data-item-id={item.itemId}
      onKeyDown={onKeyDown} onFocus={() => { onFocus?.(); onHover?.(item); }} onBlur={() => onHover?.(null)} onPointerEnter={() => onHover?.(item)} onPointerLeave={() => onHover?.(null)}
      className={cn("group relative w-full min-w-0 rounded-card outline-none focus-visible:ring-2 focus-visible:ring-foreground", className)}>
      <MediaTile src={src} label={item.title} thumbId="agent-result-thumb" badge={badge} actions={<>
        {onPlace && <Button size="sm" variant="secondary" tabIndex={tabIndex} data-testid="agent-result-place" aria-label={`Place ${item.title}`} onClick={() => onPlace(item)} className={ACTION}>Place</Button>}
        {onOpen && <Button size="sm" variant="secondary" tabIndex={tabIndex} data-testid="agent-result-open" aria-label={`Open ${item.title}`} onClick={() => onOpen(item)} className={ACTION}>Open</Button>}
        {onSave && <Button size="sm" variant="secondary" tabIndex={tabIndex} data-testid="agent-result-save" data-saved={saved || undefined} aria-label={saved ? `Saved ${item.title}. Save to another board` : `Save ${item.title}`} aria-haspopup="dialog" onClick={() => onSave(item)} icon={saved ? Check : undefined} className={cn(ACTION, "max-sm:[&>svg]:hidden")}>{saved ? "Saved" : "Save"}</Button>}
      </>} />
    </article>
  );
});

export const coverSrc = (cover: ResultCardItem["cover"]): string | null =>
  !cover ? null : typeof cover === "string" ? (unscopedPath(cover).startsWith("/media/") ? appPath(unscopedPath(cover)) : null) : mediaUrl(cover);
