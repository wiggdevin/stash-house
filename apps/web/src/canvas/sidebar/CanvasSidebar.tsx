"use client";
/**
 * The canvas's left sidebar (W2-4a): Layers, Chats and Assets in the tray's left slot and skin (DESIGN.md, "Canvas
 * sidebar"). Assets is the tray body itself (CanvasTray embedded). Pinned, it is a square column the canvas area
 * starts right of; unpinned it floats with the tray's right radius and closes on an outside press; under 640px it is a
 * full-width sheet. It carries data-hotkey-boundary: the host skips its keys and wheel, and a pinned dock does not
 * count a press here as outside.
 */
import type { CanvasCardNode, CanvasItemNode, ItemSummary } from "@stash/schema";
import { PanelLeft, Pin, PinOff, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type * as Y from "yjs";
import { useFocusTrap } from "@/library/focus-trap";
import { cn } from "@/lib/cn";
import type { MakerNodes } from "@/maker-canvas/useMakerNodes";
import { ResizeHandle } from "@/tray/ResizeHandle";
import { tabClass } from "@/tray/style";
import { CanvasTray } from "../CanvasTray";
import type { SidebarFit } from "../layout";
import { ChatsPanel } from "./ChatsPanel";
import { LayersPanel, type LayerEdit } from "./LayersPanel";
import { buildLayerRows, sameLayerInput, type LayerRow, type LayerTreeInput, type SectionLite } from "./layer-tree";
import { SIDEBAR_TABS, type SidebarTab } from "./state";
import type { CanvasSidebar as SidebarModel } from "./useCanvasSidebar";

const TAB_LABEL: Record<SidebarTab, string> = { layers: "Layers", chats: "Chats", assets: "Assets" };
const NO_SECTIONS: readonly SectionLite[] = [];
const NO_ROWS: readonly LayerRow[] = [];

/** Tab can land here: not inert, and no ancestor up to the sheet is display:none or visibility:hidden. */
function tabStop(el: HTMLElement, root: HTMLElement): boolean {
  if (el.closest("[inert]")) return false;
  for (let n: HTMLElement | null = el; n && n !== root.parentElement; n = n.parentElement) {
    const s = getComputedStyle(n);
    if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") return false;
  }
  return true;
}

function readSections(doc: Y.Doc): SectionLite[] {
  const out: SectionLite[] = [];
  doc.getMap("sections").forEach((v, id) => {
    const m = v as { get?: (k: string) => unknown };
    if (typeof m?.get !== "function") return;
    out.push({
      id,
      name: String(m.get("name") ?? ""),
      parentId: (m.get("parentId") as string | null | undefined) ?? null,
      orderIndex: String(m.get("orderIndex") ?? ""),
      visible: m.get("visible") !== false,
      locked: m.get("locked") === true,
    });
  });
  return out;
}

/** The doc's sections, from one deep subscription; the same array while nothing in them changed. */
export function useSections(doc: Y.Doc | null): readonly SectionLite[] {
  const cache = useRef<{ doc: Y.Doc | null; key: string; value: readonly SectionLite[] }>({ doc: null, key: "[]", value: NO_SECTIONS });
  const store = useMemo(
    () => ({
      subscribe: (on: () => void) => {
        if (!doc) return () => {};
        const map = doc.getMap("sections");
        map.observeDeep(on);
        return () => map.unobserveDeep(on);
      },
      get: () => {
        if (!doc) return NO_SECTIONS;
        const value = readSections(doc);
        const key = JSON.stringify(value);
        const c = cache.current;
        if (c.doc === doc && c.key === key) return c.value;
        cache.current = { doc, key, value: value.length ? value : NO_SECTIONS };
        return cache.current.value;
      },
    }),
    [doc],
  );
  return useSyncExternalStore(store.subscribe, store.get, () => NO_SECTIONS);
}

export interface CanvasSidebarProps {
  model: SidebarModel;
  /** It covers the screen as a sheet (a phone, or no room beside the right column). */
  narrow: boolean;
  /** How it fits beside the right column (B2): the width it shows at; `overlay` floats over the canvas even pinned. */
  fit: SidebarFit;
  canvasId: string;
  doc: Y.Doc | null;
  maker: MakerNodes;
  items: readonly CanvasItemNode[];
  /** Note and checklist cards, back to front. */
  canvasCards?: readonly CanvasCardNode[];
  selected: readonly string[];
  /** A layer row was clicked: select it and bring it into view (CanvasHost's focusNodes). */
  onPick: (id: string) => void;
  /** Layers rename and reorder through the host's step() and undo (W2-4b); null: read only. */
  edit?: LayerEdit | null;
  /** Open the chat dock on the thread the Chats tab just loaded. */
  onOpenDock: () => void;
  /** The tray's own props (Assets). */
  onAdd: (summary: ItemSummary) => void;
  onDragStart: (summaries: ItemSummary | readonly ItemSummary[], e: ReactPointerEvent) => void;
  onSeen: (items: ItemSummary[]) => void;
}

export function CanvasSidebar({ model, narrow, fit, canvasId, doc, maker, items, canvasCards, selected, onPick, edit = null, onOpenDock, onAdd, onDragStart, onSeen }: CanvasSidebarProps) {
  const onLayers = model.tab === "layers";
  // The sections observer runs only while Layers shows (review W4).
  const sections = useSections(onLayers ? doc : null);
  // Built only while Layers shows, and only when a row field changed: a geometry-only update (a drag, a resize) keeps
  // the last input, so the rows and the memoised panel stay as they are (review W4).
  const lastInput = useRef<LayerTreeInput | null>(null);
  const input = useMemo(() => {
    if (!onLayers) return (lastInput.current = null);
    const next: LayerTreeInput = { frames: maker.frames, children: maker.children, items, sections, canvasCards };
    if (lastInput.current && sameLayerInput(lastInput.current, next)) return lastInput.current;
    return (lastInput.current = next);
  }, [onLayers, maker, items, sections, canvasCards]);
  const rows = useMemo(() => (input ? buildLayerRows(input) : NO_ROWS), [input]);
  // A sheet (under 640px, or no room for a column) covers the canvas: a pick closes it so the picked node, or the opened
  // thread, shows.
  const { hide } = model;
  const pick = useCallback(
    (id: string) => {
      onPick(id);
      if (narrow) hide(false);
    },
    [onPick, narrow, hide],
  );
  const openDock = useCallback(() => {
    onOpenDock();
    if (narrow) hide(false);
  }, [onOpenDock, narrow, hide]);
  const tabs = useRef<HTMLDivElement>(null);
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = SIDEBAR_TABS.indexOf(model.tab);
    const next =
      e.key === "ArrowRight" ? SIDEBAR_TABS[(i + 1) % SIDEBAR_TABS.length] : e.key === "ArrowLeft" ? SIDEBAR_TABS[(i + SIDEBAR_TABS.length - 1) % SIDEBAR_TABS.length] : e.key === "Home" ? SIDEBAR_TABS[0] : e.key === "End" ? SIDEBAR_TABS[SIDEBAR_TABS.length - 1] : null;
    if (!next) return;
    e.preventDefault();
    model.setTab(next);
    tabs.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
  };
  const pinned = model.pinned;
  const floating = !pinned;
  // The column shows the budget's width; the handle resizes the stored (preferred) width up to what is allowed now
  // (fix 2, R1), so a narrower window does not overwrite it and a wider one gives it back.
  const width = fit.width;
  const setWidth = (w: number) => model.setWidth(Math.min(w, fit.max));
  const commitWidth = (w: number) => model.commitWidth(Math.min(w, fit.max));
  // The phone sheet holds Tab (fix 1, W2). Its own opener ref is the sheet, so the trap returns no focus on close:
  // the sidebar hook does that (to the opener after Escape or X, nowhere after a pick).
  const sheetRef = useRef<HTMLElement>(null);
  useFocusTrap(sheetRef, narrow, sheetRef);
  // Turning into a sheet while open (a resize, an Inspector that leaves no room) takes focus, so the keys go to the
  // sheet and not to the canvas it covers (fix 2, R5). The trap above focuses the root first; the selected tab
  // takes it from there.
  const wasSheet = useRef(narrow);
  useEffect(() => {
    const was = wasSheet.current;
    wasSheet.current = narrow;
    const root = sheetRef.current;
    const at = document.activeElement;
    if (!narrow || was || !root || (at !== root && root.contains(at))) return;
    (root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? root).focus();
  }, [narrow]);
  return (
    <aside
      ref={sheetRef}
      data-testid="canvas-sidebar"
      data-hotkey-boundary
      data-pinned={pinned || undefined}
      data-fit={fit.mode}
      data-tab={model.tab}
      aria-label="Canvas sidebar"
      tabIndex={-1}
      style={narrow ? undefined : { width }}
      className={cn(
        "absolute top-0 bottom-0 left-0 z-20 flex max-w-full flex-col border-r border-white/[.06] bg-[#151515]",
        narrow ? "!w-full rounded-none z-[45]" : floating ? "rounded-r-[20px] shadow-[8px_0_40px_rgba(0,0,0,.35)]" : "rounded-none",
      )}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        // The phone sheet wraps Tab at its own tabbable ends: the shared trap's last match can be a roving row with
        // tabIndex -1, so Tab from the tabbable row would leave for the toolbar hidden behind the sheet.
        if (narrow && e.key === "Tab" && !e.defaultPrevented) {
          const root = e.currentTarget;
          const list = [...root.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]")].filter(
            (el) => el.tabIndex >= 0 && tabStop(el, root),
          );
          const end = e.shiftKey ? list[0] : list[list.length - 1];
          if (end && document.activeElement === end) {
            e.preventDefault();
            (e.shiftKey ? list[list.length - 1] : list[0])!.focus();
          }
        }
        // The sidebar owns its keys (the host skips a hotkey boundary); Escape closes it unless a field is being edited.
        if (e.key === "Escape" && !e.defaultPrevented && !(e.target instanceof HTMLElement && e.target.closest("input, textarea, select"))) {
          e.preventDefault();
          model.hide();
        }
      }}
    >
      {narrow ? null : <ResizeHandle width={width} onWidth={setWidth} onCommit={commitWidth} />}
      <div className="flex items-center gap-1 px-3 pt-3 pb-2">
        <div ref={tabs} role="tablist" aria-label="Sidebar" className="flex min-w-0 flex-1 gap-1" onKeyDown={onTabKey}>
          {SIDEBAR_TABS.map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              id={`canvas-sidebar-tab-${t}`}
              data-tab={t}
              data-testid={`canvas-sidebar-tab-${t}`}
              aria-selected={model.tab === t}
              aria-controls="canvas-sidebar-panel"
              tabIndex={model.tab === t ? 0 : -1}
              className={tabClass(model.tab === t)}
              onClick={() => model.setTab(t)}
            >
              {TAB_LABEL[t]}
            </button>
          ))}
        </div>
        {narrow ? null : (
          <button
            type="button"
            data-testid="canvas-sidebar-pin"
            aria-label={pinned ? "Unpin sidebar" : "Pin sidebar"}
            aria-pressed={pinned}
            title={pinned ? "Unpin sidebar" : "Pin sidebar"}
            onClick={() => model.setPinned(!pinned)}
            className="grid size-8 shrink-0 place-items-center rounded-full text-[#a3a3a3] outline-none transition-colors duration-150 hover:bg-white/[.06] hover:text-white focus-visible:ring-2 focus-visible:ring-gray-400"
          >
            {pinned ? <PinOff className="size-4" aria-hidden /> : <Pin className="size-4" aria-hidden />}
          </button>
        )}
        <button
          type="button"
          data-testid="canvas-sidebar-close"
          aria-label="Hide sidebar"
          title="Hide sidebar"
          onClick={() => model.hide()}
          className="grid size-8 shrink-0 place-items-center rounded-full text-[#a3a3a3] outline-none transition-colors duration-150 hover:bg-white/[.06] hover:text-white focus-visible:ring-2 focus-visible:ring-gray-400"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
      <div id="canvas-sidebar-panel" role="tabpanel" aria-labelledby={`canvas-sidebar-tab-${model.tab}`} className="flex min-h-0 flex-1 flex-col">
        {model.tab === "layers" ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            <LayersPanel rows={rows} selected={selected} onPick={pick} edit={edit} sheet={narrow} />
          </div>
        ) : model.tab === "chats" ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <ChatsPanel canvasId={canvasId} onOpenDock={openDock} />
          </div>
        ) : (
          <CanvasTray embedded={{ width }} canvasId={canvasId} onAdd={onAdd} onDragStart={onDragStart} onClose={() => model.hide()} onSeen={onSeen} />
        )}
      </div>
    </aside>
  );
}

/** Shows the sidebar while it is hidden: the same round chip as the Inspect toggle, top left. */
export function SidebarToggle({ model, low }: { model: SidebarModel; low: boolean }) {
  if (model.open) return null;
  return (
    <button
      ref={model.toggleRef}
      type="button"
      data-testid="canvas-sidebar-toggle"
      aria-label="Show sidebar"
      aria-keyshortcuts="Meta+Backslash Control+Backslash"
      title="Show sidebar (⌘\\)"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => model.show()}
      className={cn(
        "absolute left-3 z-30 grid size-9 place-items-center rounded-full bg-gray-950 text-foreground shadow-xl outline-none transition-colors duration-150 hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-gray-400",
        low ? "top-[64px]" : "top-3",
      )}
    >
      <PanelLeft className="size-4" aria-hidden />
    </button>
  );
}
