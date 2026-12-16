"use client";
import { appPath } from "@stash/schema";
/**
 * Item detail layout (owner: A), shared by the full page and the modal (item-1440.png, item-info-1440.png):
 * top bar (back, prev/next, place on canvas, save, info), the kind's Detail, the ~340px info panel, then "More like this"
 * (GET /api/items?similarTo=) and "More from this board" below.
 * Hotkeys (scope "detail"): I info, S save, ← → prev/next (from the grid order), Esc close (modal only).
 */
import { ChevronLeft, ChevronRight, Info, PanelRightClose } from "lucide-react";
import { useRouter } from "next/navigation";
import type { StashItem } from "@stash/schema";
import { ItemAgentActions } from "@/agent-ui/ItemAgentActions";
import { FavoriteButton } from "@/favorites/FavoriteButton";
import { cn } from "@/lib/cn";
import { CropActions } from "./CropActions";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { InfoPanel } from "./InfoPanel";
import { ItemView } from "./ItemView";
import { LibraryGrid } from "./LibraryGrid";
import { MediaActions, dragMedia, useMediaFile } from "./MediaActions";
import { useItems } from "./queries";
import { GRID_GUTTER } from "./masonry";
import { PlaceOnCanvasButton } from "./PlaceOnCanvas";
import { SaveButton } from "./SaveToBoard";
import { infoPanel, neighbourIds, useInfoPanel } from "./stores";
import type { BoardCard } from "./types";

export interface ItemDetailProps {
  item: StashItem;
  boards: BoardCard[];
  mode: "page" | "modal";
  onClose?: () => void;
}

export function ItemDetail({ item, boards, mode, onClose }: ItemDetailProps) {
  const router = useRouter();
  const showInfo = useInfoPanel();
  useHotkeyScope("detail", { blocking: mode === "modal" });
  useHotkey("i", () => infoPanel.set((v) => !v), "detail");
  useHotkey("escape", () => onClose?.(), "detail", mode === "modal");
  const go = (dir: "prev" | "next") => {
    const id = neighbourIds(item.id)[dir];
    if (id) router.replace(appPath(`/i/${encodeURIComponent(id)}`), { scroll: false });
  };
  useHotkey("arrowleft", () => go("prev"), "detail");
  useHotkey("arrowright", () => go("next"), "detail");

  const back = () => {
    if (mode === "modal") return onClose?.();
    if (typeof window !== "undefined" && window.history.length > 1) router.back();
    else router.push(appPath("/"));
  };
  const btn = "inline-flex size-10 items-center justify-center rounded-full text-gray-400 transition-colors duration-over hover:bg-gray-900 hover:text-white";
  const relatedBoard = item.boards[0];
  const file = useMediaFile(item);
  const wrap = item.kind === "image" || !!file;

  return (
    <div data-testid={mode === "modal" ? "item-modal-body" : "item-page"} data-item-id={item.id} className="min-h-dvh">
      <div className="flex flex-col lg:flex-row">
        <div className="min-w-0 flex-1">
          <header className={cn("flex items-center justify-between px-page", wrap ? "min-h-nav flex-wrap gap-y-1 py-1" : "h-nav")}>
            <div className={cn("flex items-center gap-1", wrap && "flex-wrap max-sm:[&>button]:min-h-11 max-sm:[&>button]:min-w-11")}>
              <button type="button" data-testid="item-back" aria-label={mode === "modal" ? "Close (Esc)" : "Back"} onClick={back} className={btn}>
                <ChevronLeft aria-hidden className="size-6" strokeWidth={1.5} />
              </button>
              <button type="button" data-testid="item-prev" aria-label="Previous item (←)" onClick={() => go("prev")} className={cn(btn, "hidden sm:inline-flex")}>
                <ChevronLeft aria-hidden className="size-4" />
              </button>
              <button type="button" data-testid="item-next" aria-label="Next item (→)" onClick={() => go("next")} className={cn(btn, "hidden sm:inline-flex")}>
                <ChevronRight aria-hidden className="size-4" />
              </button>
              {item.kind === "image" && <CropActions key={JSON.stringify([item.id, item.updatedAt, item.payload.media])} item={item} />}
              {file && <MediaActions file={file} />}
            </div>
            <div className={cn("flex items-center gap-2", wrap && "ml-auto flex-wrap justify-end max-sm:gap-0.5 max-sm:[&>button]:min-h-11 max-sm:[&>button]:min-w-11 max-sm:[&>button]:justify-center max-sm:[&>button]:px-2 max-sm:[&>div>button]:min-h-11")}>
              <ItemAgentActions item={item} />
              <FavoriteButton itemId={item.id} />
              <PlaceOnCanvasButton itemId={item.id} />
              <SaveButton itemIds={[item.id]} hotkey />
              <button
                type="button"
                data-testid="item-info-toggle"
                aria-label="Info (I)"
                aria-pressed={showInfo}
                onClick={() => infoPanel.set((v) => !v)}
                className={btn}
              >
                {showInfo ? <PanelRightClose aria-hidden className="size-5" strokeWidth={1.5} /> : <Info aria-hidden className="size-5" strokeWidth={1.5} />}
              </button>
            </div>
          </header>
          <div className="px-page pb-10">
            <div className="mx-auto max-w-[1400px] overflow-hidden rounded-grid" onDragStart={file ? (event) => dragMedia(event, file) : undefined}>
              <ItemView key={item.id} item={item} />
            </div>
          </div>
        </div>
        {showInfo ? <InfoPanel item={item} boards={boards} /> : null}
      </div>
      <MoreLikeThis itemId={item.id} last={!relatedBoard} />
      {relatedBoard ? (
        <div className={`${GRID_GUTTER} pb-16`}>
          <h2 className="pt-8 text-sm text-muted-foreground">More from this board</h2>
          <LibraryGrid query={{ board: relatedBoard, limit: 30 }} toolbar={false} secondary exclude={item.id} label="Related items" />
        </div>
      ) : null}
    </div>
  );
}

/**
 * "More like this": the server's related items for this one, in the board grid's style. The section and its heading
 * appear only once the answer has items; while it loads, when it fails or when it is empty, nothing is shown.
 * The grid below reads the same React Query entry (same query object), so there is one request.
 */
export function MoreLikeThis({ itemId, last = false }: { itemId: string; last?: boolean }) {
  const query = { similarTo: itemId, limit: 30 };
  const q = useItems(query);
  if (!q.data?.pages[0]?.items.length) return null;
  return (
    <div className={`${GRID_GUTTER} ${last ? "pb-16" : "pb-4"}`} data-testid="more-like-this">
      <h2 className="pt-8 text-sm text-muted-foreground">More like this</h2>
      <LibraryGrid query={query} toolbar={false} secondary exclude={itemId} label="Similar items" />
    </div>
  );
}
