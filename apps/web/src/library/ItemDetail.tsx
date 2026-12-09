"use client";
import { appPath } from "@stash/schema";
/**
 * Item detail layout (owner: A), shared by the full page and the modal (item-1440.png, item-info-1440.png):
 * top bar (back, prev/next, place on canvas, save, info), the kind's Detail, the ~340px info panel, related items below.
 * Hotkeys (scope "detail"): I info, S save, ← → prev/next (from the grid order), Esc close (modal only).
 */
import { ChevronLeft, ChevronRight, Info, PanelRightClose } from "lucide-react";
import { useRouter } from "next/navigation";
import type { StashItem } from "@stash/schema";
import { ItemAgentActions } from "@/agent-ui/ItemAgentActions";
import { FavoriteButton } from "@/favorites/FavoriteButton";
import { cn } from "@/lib/cn";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { InfoPanel } from "./InfoPanel";
import { ItemView } from "./ItemView";
import { LibraryGrid } from "./LibraryGrid";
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

  return (
    <div data-testid={mode === "modal" ? "item-modal-body" : "item-page"} data-item-id={item.id} className="min-h-dvh">
      <div className="flex flex-col lg:flex-row">
        <div className="min-w-0 flex-1">
          <header className="flex h-nav items-center justify-between px-page">
            <div className="flex items-center gap-1">
              <button type="button" data-testid="item-back" aria-label={mode === "modal" ? "Close (Esc)" : "Back"} onClick={back} className={btn}>
                <ChevronLeft aria-hidden className="size-6" strokeWidth={1.5} />
              </button>
              <button type="button" data-testid="item-prev" aria-label="Previous item (←)" onClick={() => go("prev")} className={cn(btn, "hidden sm:inline-flex")}>
                <ChevronLeft aria-hidden className="size-4" />
              </button>
              <button type="button" data-testid="item-next" aria-label="Next item (→)" onClick={() => go("next")} className={cn(btn, "hidden sm:inline-flex")}>
                <ChevronRight aria-hidden className="size-4" />
              </button>
            </div>
            <div className="flex items-center gap-2">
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
            <div className="mx-auto max-w-[1400px] overflow-hidden rounded-grid">
              <ItemView key={item.id} item={item} />
            </div>
          </div>
        </div>
        {showInfo ? <InfoPanel item={item} boards={boards} /> : null}
      </div>
      {relatedBoard ? (
        <div className={`${GRID_GUTTER} pb-16`}>
          <h2 className="pt-8 text-sm text-muted-foreground">More from this board</h2>
          <LibraryGrid query={{ board: relatedBoard, limit: 30 }} toolbar={false} secondary exclude={item.id} label="Related items" />
        </div>
      ) : null}
    </div>
  );
}
