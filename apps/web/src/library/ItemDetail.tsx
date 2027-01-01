"use client";
import { appPath, type StashItem } from "@stash/schema";
import { ArrowLeft, ChevronLeft, ChevronRight, Ellipsis, Info, PanelRightClose, SquarePlay, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { DraftActions } from "@/agent-ui/DraftActions";
import { markDrafts, useDrafts } from "@/agent-ui/drafts";
import { useItemAgentActions } from "@/agent-ui/ItemAgentActions";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { FavoriteButton } from "@/favorites/FavoriteButton";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import Link from "@/lib/auth/scoped-link";
import { IconButton, Row, SectionHeader, Surface } from "@/ui";
import { cropOriginal } from "./crop";
import { canCrop, CropActions } from "./CropActions";
import { useFocusTrap } from "./focus-trap";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { InfoPanel } from "./InfoPanel";
import { ItemView } from "./ItemView";
import { LibraryGrid } from "./LibraryGrid";
import { MY_WORK_COOKIE, MY_WORK_SHOWN } from "./my-work";
import { GRID_GUTTER } from "./masonry";
import { dragMedia, MediaActions, useMediaFile } from "./MediaActions";
import { PlaceOnCanvasButton } from "./PlaceOnCanvas";
import { Popover } from "./Popover";
import { useItems } from "./queries";
import { SaveButton } from "./SaveToBoard";
import { infoPanel, neighbourIds, useInfoPanel } from "./stores";
import type { BoardCard } from "./types";

// CSS hides desktop buttons before hydration. Render each action only once after that.
const phoneQuery = "(width < 640px)";
function subscribePhone(change: () => void) {
  const query = window.matchMedia?.(phoneQuery);
  query?.addEventListener("change", change);
  return () => query?.removeEventListener("change", change);
}

const MENU_ROW = "button:enabled, a[href]";

export function ItemActions({ item, phone, file }: { item: StashItem; phone: boolean; file: ReturnType<typeof useMediaFile> }) {
  const { ask, remix } = useItemAgentActions(item, phone);
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null), rows = useRef<HTMLDivElement>(null), byKeyboard = useRef(false);
  const crop = item.kind === "image" && (canCrop(item) || !!cropOriginal(item));
  const moves = useAgentCapabilities().agent && (item.kind === "video" || item.kind === "motion" && !!item.payload.media);
  const hasMenu = !!(phone || remix || crop || file || moves);
  const expanded = open && hasMenu;
  useFocusTrap(rows, expanded, more);
  useEffect(() => {
    if (!hasMenu) setOpen(false);
    else if (expanded) (byKeyboard.current ? rows.current?.querySelector<HTMLElement>(MENU_ROW) : rows.current)?.focus();
  }, [expanded, hasMenu, phone]);
  const close = () => {
    setOpen(false);
    more.current?.focus({ preventScroll: true });
  };
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    // Keys from portalled dialogs bubble here too.
    if (!step || !event.currentTarget.contains(event.target as Node)) return;
    event.preventDefault();
    const list = [...event.currentTarget.querySelectorAll<HTMLElement>(MENU_ROW)], at = list.indexOf(document.activeElement as HTMLElement);
    list.at(at < 0 ? Math.min(step, 0) : (at + step) % list.length)?.focus();
  };

  return <>
    {!phone && ask}
    <FavoriteButton itemId={item.id} />
    {!phone && <PlaceOnCanvasButton itemId={item.id} className="max-sm:hidden" />}
    {hasMenu && <>
      <IconButton ref={more} data-testid="item-more" label="More" icon={Ellipsis} size="lg"
        aria-haspopup="dialog" aria-expanded={expanded} onClick={event => {
          byKeyboard.current = event.detail === 0;
          if (expanded) close();
          else setOpen(true);
        }} />
      <Popover keepMounted open={expanded} trigger={more} onClose={close} label="Item actions"
        className="right-4 mt-0 max-h-[calc(100dvh-5rem)] w-64 max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain rounded-card border-0 bg-raised p-0 sm:right-block">
        <Surface ref={rows} variant="raised" tabIndex={-1} data-hotkey-boundary="" className="p-2 outline-none" onKeyDown={moveFocus}
          onClickCapture={event => {
            // Portalled dialogs bubble through the menu too. Only close for its own rows.
            const row = (event.target as Element).closest(MENU_ROW);
            if (row && event.currentTarget.contains(row)) close();
          }}>
          {phone && ask}
          {phone && <PlaceOnCanvasButton itemId={item.id} menu />}
          {remix && <RemixPopover menuTrigger={more} sources={[{ itemId: item.id, part: null }]} placement="header" />}
          {item.kind === "image" && crop && <CropActions key={JSON.stringify([item.id, item.updatedAt, item.payload.media])} item={item} />}
          {moves && <Row asChild><Link href={`/motion?item=${encodeURIComponent(item.id)}`} data-testid="item-motion"><SquarePlay aria-hidden className="size-4" />Recreate motion</Link></Row>}
          {file && <MediaActions file={file} />}
        </Surface>
      </Popover>
    </>}
  </>;
}

export function ItemDetail({ item, boards, mode, onClose }: { item: StashItem; boards: BoardCard[]; mode: "page" | "modal"; onClose?: () => void }) {
  const router = useRouter(), showInfo = useInfoPanel();
  const phone = useSyncExternalStore(subscribePhone, () => window.matchMedia?.(phoneQuery).matches ?? false, () => false);
  const toggleInfo = () => infoPanel.set(v => !v);
  useHotkeyScope("detail", { blocking: mode === "modal" });
  useHotkey("i", toggleInfo, "detail", !phone);
  useHotkey("escape", () => onClose?.(), "detail", mode === "modal");
  const go = (dir: "prev" | "next") => { const id = neighbourIds(item.id)[dir]; if (id) router.replace(appPath(`/i/${encodeURIComponent(id)}`), { scroll: false }); };
  useHotkey("arrowleft", () => go("prev"), "detail");
  useHotkey("arrowright", () => go("next"), "detail");
  const back = () => (mode === "modal" ? onClose?.() : typeof window !== "undefined" && window.history.length > 1 ? router.back() : router.push(appPath("/")));
  const marked = useDrafts().get(item.id), unsaved = item.provenance.generation?.draft === true;
  useEffect(() => { if (unsaved && !marked) markDrafts([item.id], "draft"); }, [item.id, unsaved, marked]);
  const relatedBoard = item.boards[0], file = useMediaFile(item);

  return (
    <div data-testid={mode === "modal" ? "item-modal-body" : "item-page"} data-item-id={item.id} className="min-h-dvh">
      <header className="relative flex h-16 items-center justify-between px-4 sm:px-block">
        <div className="flex items-center">
          <IconButton size="lg" data-testid="item-back" label={mode === "modal" ? "Close" : "Back"}
            icon={mode === "modal" ? X : ArrowLeft} shortcut={mode === "modal" ? "Escape" : undefined} onClick={back} />
          {!phone && <>
            <IconButton size="lg" data-testid="item-prev" label="Previous item" shortcut="ArrowLeft" icon={ChevronLeft} className="ml-2 text-muted-foreground max-sm:hidden" onClick={() => go("prev")} />
            <IconButton size="lg" data-testid="item-next" label="Next item" shortcut="ArrowRight" icon={ChevronRight} className="text-muted-foreground max-sm:hidden" onClick={() => go("next")} />
          </>}
        </div>
        <div className="flex items-center gap-2">
          <ItemActions item={item} phone={phone} file={file} />
          {unsaved && marked !== "kept" ? <DraftActions itemIds={[item.id]} size="lg" /> : <SaveButton itemIds={[item.id]} hotkey />}
          {!phone && <IconButton size="lg" data-testid="item-info-toggle" label="Info" shortcut="I"
            pressed={showInfo} className="bg-transparent text-gray-300 ring-0 actionable:hover:bg-gray-800 max-sm:hidden"
            icon={showInfo ? PanelRightClose : Info} onClick={toggleInfo} />}
        </div>
      </header>
      <div className="flex flex-col lg:flex-row">
        <div className="min-w-0 flex-1 px-4 sm:px-block lg:pb-block">
          <div className="mx-auto max-w-[1400px] overflow-hidden rounded-media" onDragStart={file ? e => dragMedia(e, file) : undefined}>
            <ItemView key={item.id} item={item} />
          </div>
        </div>
        {(phone || showInfo) && <InfoPanel key={item.id} item={item} boards={boards} />}
      </div>
      <MoreLikeThis itemId={item.id} last={!relatedBoard} />
      {relatedBoard && <div className={`${GRID_GUTTER} pb-16`}>
        <RelatedHeading>More from this board</RelatedHeading>
        <LibraryGrid query={{ board: relatedBoard, limit: 30 }} toolbar={false} secondary exclude={item.id} label="Related items" />
      </div>}
    </div>
  );
}

function RelatedHeading({ children }: { children: string }) {
  return <div className="pt-block pb-stack"><SectionHeader>{children}</SectionHeader></div>;
}

export function MoreLikeThis({ itemId, last = false }: { itemId: string; last?: boolean }) {
  const shown = useSyncExternalStore(() => () => {}, () => document.cookie.split("; ").includes(`${MY_WORK_COOKIE}=${MY_WORK_SHOWN}`), () => false);
  const query = { similarTo: itemId, limit: 30, work: shown ? undefined : "hide" as const }, q = useItems(query);
  if (!q.data?.pages[0]?.items.length) return null;
  return <div className={`${GRID_GUTTER} ${last ? "pb-16" : "pb-4"}`} data-testid="more-like-this">
    <RelatedHeading>More like this</RelatedHeading>
    <LibraryGrid query={query} toolbar={false} secondary exclude={itemId} label="Similar items" />
  </div>;
}
