"use client";
/** The viewer's rail. Only the tool strip scrolls. */
import { appPath, unscopedPath } from "@stash/schema";
import Link from "@/lib/auth/scoped-link";
import { matchingPage } from "@/lib/auth/route-policy";
import { ArrowLeft, ChevronLeft, ChevronRight, Images, LayoutGrid, ListTree, MessagesSquare, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useCallback, useId, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { BOTTOM_RAIL_HEIGHT, DOCK_GAP, railWidth } from "../layout";
import { fadeMask, fadeMaskY, useEdgeFade, useEdgeFadeY } from "../useEdgeFade";
import { SIDEBAR_TABS, type SidebarTab } from "./state";
import type { CanvasSidebar } from "./useCanvasSidebar";

const TAB: Record<SidebarTab, { label: string; Icon: typeof ListTree }> = {
  layers: { label: "layers", Icon: ListTree },
  chats: { label: "chats", Icon: MessagesSquare },
  assets: { label: "assets", Icon: Images },
};

export const RAIL_BUTTON =
  "grid size-11 shrink-0 place-items-center rounded-full text-[#d4d4d4] outline-none transition-colors duration-150 hover:bg-[#2f2f2f] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#ccc] aria-pressed:bg-[#303030] aria-pressed:text-[#fdfdfd] aria-expanded:bg-[#303030] disabled:opacity-35 disabled:hover:bg-transparent sm:size-9 pointer-coarse:min-h-11 pointer-coarse:min-w-11 [&_svg]:size-[18px] [&_svg]:stroke-[2.15]";

/** Actual button anchor and available space above the dock. A bottom tool opens upwards, a left tool to its right. */
export function railMenuPlace(button: HTMLElement | null, side: number, height: number, width = 300) {
  const tool = button?.getBoundingClientRect();
  const rail = button?.closest<HTMLElement>("[data-testid=canvas-rail]");
  const horizontal = rail?.dataset.position === "bottom";
  const bounds = rail?.getBoundingClientRect();
  const pill = document.querySelector<HTMLElement>("[data-agent-dock-root] aside:not([data-pinned]) [data-testid=agent-pill]");
  const left = horizontal
    ? Math.max(DOCK_GAP, Math.min(Math.round((tool?.left ?? 0) + (tool?.width ?? 0) / 2 - width / 2), window.innerWidth - width - DOCK_GAP))
    : side + 8;
  const chat = pill && pill.closest("aside")?.style.visibility !== "hidden" ? pill.getBoundingClientRect() : null;
  const chatTop = chat && chat.left < left + width && chat.right > left ? chat.top : Infinity;
  const sheet = rail?.parentElement?.querySelector<HTMLElement>('[data-testid=maker-inspector][role=dialog]');
  const floor = Math.min(window.innerHeight, (horizontal ? bounds?.top : bounds?.bottom) || Infinity,
    chatTop, sheet?.getBoundingClientRect().top || Infinity);
  const top = Math.round(Math.max(DOCK_GAP, Math.min(tool?.top ?? DOCK_GAP, floor - DOCK_GAP - height)));
  return { left, top, maxHeight: Math.max(44, floor - top - 8) };
}

// Next client transitions do not update document.referrer. The Navigation API exposes the
// actual adjacent entry, including after Forward. Never send Back out of this workspace.
function canReturnInApp() {
  const { navigation } = window as Window & {
    navigation?: { currentEntry: { index: number } | null; entries(): { url: string | null }[] };
  };
  const previous = navigation
    ? navigation.entries()[(navigation.currentEntry?.index ?? 0) - 1]?.url
    : window.history.length > 1 && document.referrer;
  if (!previous) return false;
  const url = new URL(previous);
  const path = unscopedPath(url.pathname);
  return url.origin === window.location.origin && url.pathname !== window.location.pathname
    && !!matchingPage(path) && appPath(path) === url.pathname;
}

const navControl =
  "inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-full text-xs font-medium text-gray-300 transition-colors hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-gray-300 max-sm:min-h-11 max-sm:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11";

interface RailProps {
  collapsed: boolean;
  columnWidth: number;
  navLayout: "full" | "compact" | "below";
  onToggleRail: () => void;
  model: CanvasSidebar;
  narrow: boolean;
  /** On phones the left rail stops above the growing chat box or open Inspector. */
  bottom: number | string;
  horizontal: boolean;
  /** Space above chat or the Inspector on the phone's left edge. */
  room: number;
  settings: ReactNode;
  children: ReactNode;
}

export function CanvasRail({ model, narrow, bottom, horizontal, collapsed, columnWidth, navLayout, onToggleRail, room, settings, children }: RailProps) {
  const compactNav = navLayout !== "full";
  const label = collapsed ? "Expand toolbar" : "Collapse toolbar";
  const toolbarId = useId();
  const expandedStyle = horizontal ? { height: BOTTOM_RAIL_HEIGHT } : { width: railWidth(narrow), bottom: narrow ? bottom : 0 };
  return (
    <nav
      data-testid="canvas-rail"
      data-position={collapsed ? "collapsed" : horizontal ? "bottom" : "left"}
      data-expanded={model.open || undefined}
      aria-label="Canvas rail"
      onPointerDown={(e) => e.stopPropagation()}
      style={collapsed ? { left: columnWidth, top: 0 } : expandedStyle}
      className={collapsed ? "absolute z-[29]" : cn(
        "absolute left-0 z-[29] flex items-center border-white/[.06] bg-[#151515]",
        horizontal ? "inset-x-0 bottom-0 justify-center border-t px-2 max-[388px]:px-1" : "top-0 flex-col border-r py-2",
        room < 438 && "py-px",
        !horizontal && narrow && "rounded-br-[20px] border-b",
      )}
    >
      <div
        data-testid="canvas-navigation"
        className={cn("fixed flex items-center rounded-full bg-gray-900 shadow-lg ring-1 ring-gray-800", navLayout === "below" ? "top-16" : "top-3")}
        style={{ left: columnWidth + (horizontal || collapsed ? 0 : railWidth(narrow)) + DOCK_GAP }}
      >
        <Link
          href="/"
          aria-label="Back to library"
          className={cn(navControl, "px-2 text-white")}
          onClick={(e) => {
            if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !canReturnInApp()) return;
            e.preventDefault();
            window.history.back();
          }}
        >
          <ArrowLeft aria-hidden className="size-4 max-[360px]:hidden" />
          Back
        </Link>
        <Link href="/canvas" aria-label="Canvases" title="Canvases" className={cn(navControl, !compactNav && "px-2.5")}>
          {compactNav ? <LayoutGrid aria-hidden className="size-4" /> : "Canvases"}
        </Link>
        {!horizontal && (
          <button
            ref={collapsed ? model.toggleRef : undefined}
            type="button"
            data-testid="canvas-rail-toggle"
            aria-label={label}
            title={label}
            aria-expanded={!collapsed}
            aria-controls={collapsed ? undefined : toolbarId}
            onClick={onToggleRail}
            className={navControl}
          >
            {collapsed ? <ChevronRight className="size-4" aria-hidden /> : <ChevronLeft className="size-4" aria-hidden />}
          </button>
        )}
      </div>
      {!collapsed && (
        <RailContents toolbarId={toolbarId} model={model} horizontal={horizontal} narrow={narrow} room={room} settings={settings}>
          {children}
        </RailContents>
      )}
    </nav>
  );
}

function RailContents({ toolbarId, model, horizontal, narrow, room, settings, children }: Pick<RailProps, "model" | "horizontal" | "narrow" | "room" | "settings" | "children"> & { toolbarId: string }) {
  // As space shrinks, use the three direct switches, then one sidebar button.
  // Below four 44px targets plus spacing, let Settings scroll with the tools.
  const singleToggle = room < 416;
  const compact = narrow && (horizontal || (!singleToggle && room < 484));
  const scrollSettings = room < 184;
  const vertical = useEdgeFadeY<HTMLDivElement>();
  const sideways = useEdgeFade<HTMLDivElement>();
  // The same strip changes axis without remounting (preserve keyboard focus and menu state).
  const attach = useCallback((el: HTMLDivElement | null) => {
    sideways.ref.current = el;
    if (!scrollSettings) vertical.ref(el);
  }, [sideways.ref, vertical.ref, scrollSettings]);
  const expanded = model.open;
  const scroll = horizontal ? sideways : vertical;
  return (
    <>
      {!compact && (
        <button
          ref={model.toggleRef}
          type="button"
          data-testid="canvas-sidebar-toggle"
          aria-label={expanded ? "Hide sidebar" : "Show sidebar"}
          aria-expanded={expanded}
          aria-keyshortcuts="Meta+Backslash Control+Backslash"
          title={expanded ? "Hide sidebar (⌘\\)" : "Show sidebar (⌘\\)"}
          onClick={() => (expanded ? model.hide(false) : model.show())}
          className={RAIL_BUTTON}
        >
          {expanded ? <PanelLeftClose aria-hidden /> : <PanelLeftOpen aria-hidden />}
        </button>
      )}
      {!singleToggle && <div role="group" aria-label="Sidebar panels" className={cn("flex shrink-0 items-center gap-0.5 sm:gap-1", !horizontal ? "flex-col" : "max-[388px]:gap-0", !compact && (horizontal ? "ml-1" : "mt-1"))}>
        {SIDEBAR_TABS.map((t) => {
          const on = expanded && model.tab === t;
          const { label, Icon } = TAB[t];
          return (
            <button
              key={t}
              ref={compact && t === model.tab ? model.toggleRef : undefined}
              type="button"
              data-testid={`canvas-rail-${t}`}
              aria-label={on ? `Hide ${label}` : `Show ${label}`}
              title={on ? `Hide ${label}` : `Show ${label}`}
              aria-pressed={on}
              onClick={() => (on ? model.hide(false) : model.show(t))}
              className={RAIL_BUTTON}
            >
              <Icon aria-hidden />
            </button>
          );
        })}
      </div>}
      {room >= 438 && <span aria-hidden className={cn("shrink-0 bg-[#2f2f2f]", horizontal ? "mx-1 h-6 w-px max-[388px]:hidden sm:mx-2" : "my-1 h-px w-6 sm:my-2")} />}
      <div
        data-testid="canvas-toolbar"
        id={toolbarId}
        ref={scrollSettings ? vertical.ref : undefined}
        role="toolbar"
        aria-label="Canvas tools"
        aria-orientation={horizontal ? "horizontal" : "vertical"}
        style={scrollSettings ? fadeMaskY(vertical.fade) : undefined}
        className={cn(
          horizontal ? "flex min-w-0 items-center gap-0.5 max-[388px]:gap-0 max-sm:flex-1 max-sm:justify-between sm:gap-1" : "flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 sm:gap-1",
          scrollSettings && "overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        )}
      >
        <div
          ref={attach}
          data-testid="canvas-toolbar-scroll"
          data-fade-start={scroll.fade.start || undefined}
          data-fade-end={scroll.fade.end || undefined}
          style={scrollSettings ? undefined : horizontal ? fadeMask(scroll.fade) : fadeMaskY(scroll.fade)}
          className={scrollSettings ? "contents" : cn(
            "flex items-center gap-0.5 [scrollbar-width:none] sm:gap-1 [&::-webkit-scrollbar]:hidden",
            horizontal ? "min-w-0 overflow-x-auto max-[388px]:gap-0" : "min-h-0 w-full flex-1 flex-col overflow-x-hidden overflow-y-auto",
          )}
        >
          {children}
        </div>
        {settings}
      </div>
    </>
  );
}
