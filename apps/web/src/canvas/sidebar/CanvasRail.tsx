"use client";
/**
 * The canvas's left rail (2026-12-11): always shown, it holds the expand control, the sidebar switches (Layers, Chats,
 * Assets) and the canvas tools that sat in the bottom toolbar. Round 2: the less-used and arrange tools sit in one
 * More menu at its end (`RailMoreMenu`), so the rail fits a 900px window and 390x844 unscrolled. Expanded, the panel
 * opens right of it. Skin: the sidebar's own (`#151515`, 1px `white/.06` rule), so rail and panel read as one surface.
 * Under 640px it is 52px wide (44px targets) and stops 8px above the chat box as it grows, or above the open Inspector
 * sheet; the expanded panel is the full-width sheet.
 */
import { Images, ListTree, MessagesSquare, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { railWidth } from "../layout";
import { fadeMaskY, useEdgeFadeY } from "../useEdgeFade";
import { SIDEBAR_TABS, type SidebarTab } from "./state";
import type { CanvasSidebar } from "./useCanvasSidebar";

const TAB: Record<SidebarTab, { label: string; Icon: typeof ListTree }> = {
  layers: { label: "layers", Icon: ListTree },
  chats: { label: "chats", Icon: MessagesSquare },
  assets: { label: "assets", Icon: Images },
};

/** A rail button: the toolbar's tool look, 44px on phones, 36px from `sm`. */
export const RAIL_BUTTON =
  "grid size-11 shrink-0 place-items-center rounded-full text-foreground outline-none transition-colors duration-150 hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-gray-400 aria-pressed:bg-gray-800 aria-pressed:text-white sm:size-9";

export function CanvasRail({ model, narrow, bottom, children }: {
  model: CanvasSidebar;
  narrow: boolean;
  /** Phones: where the rail ends, 8px above the chat box or the Inspector sheet, whichever shows (review rail WARN 3, 4). */
  bottom: number | string;
  children: ReactNode;
}) {
  const scroll = useEdgeFadeY<HTMLDivElement>();
  const expanded = model.open;
  return (
    <nav
      data-testid="canvas-rail"
      data-expanded={expanded || undefined}
      aria-label="Canvas rail"
      onPointerDown={(e) => e.stopPropagation()}
      style={{ width: railWidth(narrow), bottom: narrow ? bottom : 0 }}
      className={cn(
        "absolute top-0 left-0 z-[29] flex flex-col items-center border-r border-white/[.06] bg-[#151515] pt-2",
        // Phones: the rail ends above the chat box with the panel's right radius.
        narrow && "rounded-br-[20px] border-b",
      )}
    >
      <button
        ref={model.toggleRef}
        type="button"
        data-testid="canvas-sidebar-toggle"
        aria-label={expanded ? "Hide sidebar" : "Show sidebar"}
        aria-expanded={expanded}
        aria-keyshortcuts="Meta+Backslash Control+Backslash"
        title={expanded ? "Hide sidebar (⌘\\)" : "Show sidebar (⌘\\)"}
        // A pressed rail button keeps focus: it stays on screen (review rail WARN 8). Cmd+\ still returns focus.
        onClick={() => (expanded ? model.hide(false) : model.show())}
        className={RAIL_BUTTON}
      >
        {expanded ? <PanelLeftClose className="size-4" aria-hidden /> : <PanelLeftOpen className="size-4" aria-hidden />}
      </button>
      <div role="group" aria-label="Sidebar panels" className="mt-1 flex flex-col items-center gap-0.5 sm:gap-1">
        {SIDEBAR_TABS.map((t) => {
          const on = expanded && model.tab === t;
          const { label, Icon } = TAB[t];
          return (
            <button
              key={t}
              type="button"
              data-testid={`canvas-rail-${t}`}
              aria-label={on ? `Hide ${label}` : `Show ${label}`}
              title={on ? `Hide ${label}` : `Show ${label}`}
              aria-pressed={on}
              // The same switch as the panel's tab: open on it, or collapse when it already shows.
              onClick={() => (on ? model.hide(false) : model.show(t))}
              className={RAIL_BUTTON}
            >
              <Icon className="size-4" aria-hidden />
            </button>
          );
        })}
      </div>
      <span aria-hidden className="my-2 h-px w-6 shrink-0 bg-gray-800" />
      {/* The tools scroll inside the rail; a fade marks the end with more (review design/1d WARN 13, now vertical). */}
      <div
        data-testid="canvas-toolbar"
        role="toolbar"
        aria-label="Canvas tools"
        aria-orientation="vertical"
        className="flex min-h-0 w-full flex-1 flex-col"
      >
        <div
          ref={scroll.ref}
          data-testid="canvas-toolbar-scroll"
          data-fade-start={scroll.fade.start || undefined}
          data-fade-end={scroll.fade.end || undefined}
          style={fadeMaskY(scroll.fade)}
          className="flex min-h-0 flex-1 flex-col items-center gap-0.5 overflow-y-auto pb-2 [scrollbar-width:none] sm:gap-1 [&::-webkit-scrollbar]:hidden"
        >
          {children}
        </div>
      </div>
    </nav>
  );
}
