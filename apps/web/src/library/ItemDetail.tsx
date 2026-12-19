"use client";
import { appPath, type StashItem } from "@stash/schema";
import { ChevronLeft, ChevronRight, Info, PanelRightClose } from "lucide-react";
import { useRouter } from "next/navigation";
import { ItemAgentActions } from "@/agent-ui/ItemAgentActions";
import { FavoriteButton } from "@/favorites/FavoriteButton";
import { cn } from "@/lib/cn";
import { CropActions } from "./CropActions";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { InfoPanel } from "./InfoPanel";
import { ItemView } from "./ItemView";
import { LibraryGrid } from "./LibraryGrid";
import { GRID_GUTTER } from "./masonry";
import { dragMedia, MediaActions, useMediaFile } from "./MediaActions";
import { PlaceOnCanvasButton } from "./PlaceOnCanvas";
import { useItems } from "./queries";
import { SaveButton } from "./SaveToBoard";
import { infoPanel, neighbourIds, useInfoPanel } from "./stores";
import type { BoardCard } from "./types";

export function ItemDetail({ item, boards, mode, onClose }: { item: StashItem; boards: BoardCard[]; mode: "page" | "modal"; onClose?: () => void }) {
  const router = useRouter(), showInfo = useInfoPanel();
  useHotkeyScope("detail", { blocking: mode === "modal" });
  useHotkey("i", () => infoPanel.set((v) => !v), "detail");
  useHotkey("escape", () => onClose?.(), "detail", mode === "modal");
  const go = (dir: "prev" | "next") => { const id = neighbourIds(item.id)[dir]; if (id) router.replace(appPath(`/i/${encodeURIComponent(id)}`), { scroll: false }); };
  useHotkey("arrowleft", () => go("prev"), "detail");
  useHotkey("arrowright", () => go("next"), "detail");
  const back = () => (mode === "modal" ? onClose?.() : typeof window !== "undefined" && window.history.length > 1 ? router.back() : router.push(appPath("/")));
  const btn = "inline-flex size-10 items-center justify-center rounded-full text-gray-400 transition-colors duration-over hover:bg-gray-900 hover:text-white";
  const relatedBoard = item.boards[0], file = useMediaFile(item), wrap = item.kind === "image" || !!file;

  return (
    <div data-testid={mode === "modal" ? "item-modal-body" : "item-page"} data-item-id={item.id} className="min-h-dvh">
      <div className="flex flex-col lg:flex-row">
        <div className="min-w-0 flex-1">
          <header className={cn("flex items-center justify-between px-page", wrap ? "min-h-nav flex-wrap gap-y-1 py-1" : "h-nav")}>
            <div className={cn("flex items-center gap-1", wrap && "flex-wrap max-sm:[&>button]:min-h-11 max-sm:[&>button]:min-w-11")}>
              <button type="button" data-testid="item-back" aria-label={mode === "modal" ? "Close (Esc)" : "Back"} onClick={back} className={btn}><ChevronLeft aria-hidden className="size-6" strokeWidth={1.5} /></button>
              <button type="button" data-testid="item-prev" aria-label="Previous item (←)" onClick={() => go("prev")} className={cn(btn, "hidden sm:inline-flex")}><ChevronLeft aria-hidden className="size-4" /></button>
              <button type="button" data-testid="item-next" aria-label="Next item (→)" onClick={() => go("next")} className={cn(btn, "hidden sm:inline-flex")}><ChevronRight aria-hidden className="size-4" /></button>
              {item.kind === "image" && <CropActions key={JSON.stringify([item.id, item.updatedAt, item.payload.media])} item={item} />}
              {file && <MediaActions file={file} />}
            </div>
            <div className={cn("flex items-center gap-2", wrap && "ml-auto flex-wrap justify-end max-sm:gap-0.5 max-sm:[&>button]:min-h-11 max-sm:[&>button]:min-w-11 max-sm:[&>button]:justify-center max-sm:[&>button]:px-2 max-sm:[&>div>button]:min-h-11")}>
              <ItemAgentActions item={item} /><FavoriteButton itemId={item.id} /><PlaceOnCanvasButton itemId={item.id} /><SaveButton itemIds={[item.id]} hotkey />
              <button type="button" data-testid="item-info-toggle" aria-label="Info (I)" aria-pressed={showInfo} onClick={() => infoPanel.set((v) => !v)} className={btn}>{showInfo ? <PanelRightClose aria-hidden className="size-5" strokeWidth={1.5} /> : <Info aria-hidden className="size-5" strokeWidth={1.5} />}</button>
            </div>
          </header>
          <div className="px-page pb-10"><div className="mx-auto max-w-[1400px] overflow-hidden rounded-grid" onDragStart={file ? (e) => dragMedia(e, file) : undefined}><ItemView key={item.id} item={item} /></div></div>
        </div>
        {showInfo && <InfoPanel item={item} boards={boards} />}
      </div>
      <MoreLikeThis itemId={item.id} last={!relatedBoard} />
      {relatedBoard && <div className={`${GRID_GUTTER} pb-16`}><h2 className="pt-8 text-sm text-muted-foreground">More from this board</h2><LibraryGrid query={{ board: relatedBoard, limit: 30 }} toolbar={false} secondary exclude={item.id} label="Related items" /></div>}
    </div>
  );
}

export function MoreLikeThis({ itemId, last = false }: { itemId: string; last?: boolean }) {
  const query = { similarTo: itemId, limit: 30 }, q = useItems(query);
  if (!q.data?.pages[0]?.items.length) return null;
  return <div className={`${GRID_GUTTER} ${last ? "pb-16" : "pb-4"}`} data-testid="more-like-this"><h2 className="pt-8 text-sm text-muted-foreground">More like this</h2><LibraryGrid query={query} toolbar={false} secondary exclude={itemId} label="Similar items" /></div>;
}
