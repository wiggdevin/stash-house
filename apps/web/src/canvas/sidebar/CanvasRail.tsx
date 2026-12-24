"use client";
import { appPath, unscopedPath, type CanvasToolDef } from "@stash/schema";
import { ArrowLeft, ChevronLeft, ChevronRight, Images, LayoutDashboard, ListTree, MessagesSquare, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useCallback, useId, type MouseEvent, type ReactNode } from "react";
import { matchingPage } from "@/lib/auth/route-policy";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { Button, control, HintSide, IconButton, Tooltip } from "@/ui";
import type { ActionButtonProps } from "@/ui/Button";
import { FLOAT, INNER_FOCUS } from "../chrome";
import { resolveChromeIcon } from "../chrome-config";
import { BOTTOM_RAIL_HEIGHT, DOCK_GAP, railWidth } from "../layout";
import { fadeMask, fadeMaskY, useEdgeFade, useEdgeFadeY } from "../useEdgeFade";
import { SIDEBAR_TABS, type SidebarTab } from "./state";
import type { CanvasSidebar } from "./useCanvasSidebar";

const TAB: Record<SidebarTab, { label: string; Icon: typeof ListTree }> = { layers: { label: "layers", Icon: ListTree }, chats: { label: "chats", Icon: MessagesSquare }, assets: { label: "assets", Icon: Images } };
export const RAIL_BUTTON = cn(control("quiet", "md", true), "aria-expanded:bg-gray-800 aria-expanded:text-white aria-pressed:bg-gray-800 aria-pressed:text-white");

export function ChromeToolIcon({ icon }: { icon: string }) {
  if (icon && !/^[A-Za-z0-9_-]+$/.test(icon) && [...icon].length <= 2) {
    return <span className="text-sm leading-none" aria-hidden>{icon}</span>;
  }
  const Icon = resolveChromeIcon(icon);
  return <Icon className="size-4" aria-hidden />;
}

/** A rail tool whose picture is not a plain Lucide icon: the zoom percentage, the snap mark, a custom tool's glyph. */
export function RailButton({ label, shortcut, children, className, ...props }: ActionButtonProps & { label: string; shortcut?: string }) {
  return (
    <Tooltip label={label} shortcut={shortcut}>
      <Button variant="quiet" {...props} aria-label={label} className={cn("ui-icon p-0", className)}>{children}</Button>
    </Tooltip>
  );
}

export function CustomRailTool({ tool, onActivate }: { tool: CanvasToolDef; onActivate: () => void }) {
  return (
    <RailButton data-testid={`custom-tool-${tool.id}`} label={tool.name} shortcut={tool.shortcut} onClick={onActivate}>
      <ChromeToolIcon icon={tool.icon} />
    </RailButton>
  );
}

export function railMenuPlace(button: HTMLElement | null, side: number, height: number, width = 300) {
  const tool = button?.getBoundingClientRect(), rail = button?.closest<HTMLElement>("[data-testid=canvas-rail]");
  const horizontal = rail?.dataset.position === "bottom", bounds = rail?.getBoundingClientRect();
  const pill = document.querySelector<HTMLElement>("[data-agent-dock-root] aside:not([data-pinned]) [data-testid=agent-pill]");
  const left = horizontal ? Math.max(DOCK_GAP, Math.min(Math.round((tool?.left ?? 0) + (tool?.width ?? 0) / 2 - width / 2), window.innerWidth - width - DOCK_GAP)) : side + 8;
  const chat = pill && pill.closest("aside")?.style.visibility !== "hidden" ? pill.getBoundingClientRect() : null;
  const chatTop = chat && chat.left < left + width && chat.right > left ? chat.top : Infinity;
  const sheet = rail?.parentElement?.querySelector<HTMLElement>("[data-testid=maker-inspector][role=dialog]");
  const floor = Math.min(window.innerHeight, (horizontal ? bounds?.top : bounds?.bottom) || Infinity, chatTop, sheet?.getBoundingClientRect().top || Infinity);
  const top = Math.round(Math.max(DOCK_GAP, Math.min(tool?.top ?? DOCK_GAP, floor - DOCK_GAP - height)));
  return { left, top, maxHeight: Math.max(44, floor - top - 8) };
}

function canReturnInApp() {
  const nav = (window as Window & { navigation?: { currentEntry: { index: number } | null; entries(): { url: string | null }[] } }).navigation;
  const previous = nav ? nav.entries()[(nav.currentEntry?.index ?? 0) - 1]?.url : window.history.length > 1 && document.referrer;
  if (!previous) return false;
  const url = new URL(previous), path = unscopedPath(url.pathname);
  return url.origin === window.location.origin && url.pathname !== window.location.pathname && !!matchingPage(path) && appPath(path) === url.pathname;
}

interface RailProps {
  collapsed: boolean; columnWidth: number; navLayout: "full" | "compact" | "below"; onToggleRail: () => void;
  model: CanvasSidebar; narrow: boolean; bottom: number | string; horizontal: boolean; room: number; settings: ReactNode; children: ReactNode;
}

const goBack = (e: MouseEvent) => {
  if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !canReturnInApp()) return;
  e.preventDefault();
  window.history.back();
};

export function CanvasRail({ model, narrow, bottom, horizontal, collapsed, columnWidth, navLayout, onToggleRail, room, settings, children }: RailProps) {
  const full = navLayout === "full", toolbarId = useId();
  const canvases = <Link href="/canvas" aria-label="Canvases" className={control("quiet", "sm", !full)}>{full ? "Canvases" : <LayoutDashboard aria-hidden className="size-4" />}</Link>;
  return (
    // The box keeps its size for layout and menus, but only the floating pieces inside it take the pointer.
    <nav data-testid="canvas-rail" data-position={collapsed ? "collapsed" : horizontal ? "bottom" : "left"} data-expanded={model.open || undefined} aria-label="Canvas rail" onPointerDown={(e) => e.stopPropagation()}
      style={collapsed ? { left: columnWidth, top: 0 } : horizontal ? { height: BOTTOM_RAIL_HEIGHT } : { width: railWidth(narrow), bottom: narrow ? bottom : 0 }}
      className={cn("pointer-events-none absolute z-[29]", INNER_FOCUS, !collapsed && "left-0 flex items-center",
        !collapsed && (horizontal ? "inset-x-0 bottom-0 justify-center px-1" : cn("top-0 flex-col", room < 438 ? "py-px" : "pt-3 pb-1")))}>
      {/* Stays outside the glass capsule: glass would become the containing block of this fixed pill. */}
      <div data-testid="canvas-navigation" className={cn(FLOAT, "pointer-events-auto fixed flex items-center rounded-control p-1 max-sm:p-0.5", navLayout === "below" ? "top-16" : "top-3")} style={{ left: columnWidth + (horizontal || collapsed ? 0 : railWidth(narrow)) + DOCK_GAP }}>
        <Link href="/" aria-label="Back to library" className={cn(control("quiet", "sm"), "text-white")} onClick={goBack}><ArrowLeft aria-hidden className="size-4 max-[360px]:hidden" />Back</Link>
        {full ? canvases : <Tooltip label="Canvases">{canvases}</Tooltip>}
        {!horizontal && <IconButton ref={collapsed ? model.toggleRef : undefined} data-testid="canvas-rail-toggle" label={collapsed ? "Expand toolbar" : "Collapse toolbar"} icon={collapsed ? ChevronRight : ChevronLeft} aria-expanded={!collapsed} aria-controls={collapsed ? undefined : toolbarId} onClick={onToggleRail} />}
      </div>
      {!collapsed && (
        <HintSide value={horizontal ? "top" : "right"}>
          <RailContents toolbarId={toolbarId} model={model} horizontal={horizontal} narrow={narrow} room={room} settings={settings}>{children}</RailContents>
        </HintSide>
      )}
    </nav>
  );
}

function RailContents({ toolbarId, model, horizontal, narrow, room, settings, children }: Pick<RailProps, "model" | "horizontal" | "narrow" | "room" | "settings" | "children"> & { toolbarId: string }) {
  const singleToggle = room < 416, compact = narrow && (horizontal || (!singleToggle && room < 484)), scrollSettings = room < 184;
  const vertical = useEdgeFadeY<HTMLDivElement>(), sideways = useEdgeFade<HTMLDivElement>(), expanded = model.open, scroll = horizontal ? sideways : vertical;
  const attach = useCallback((el: HTMLDivElement | null) => { sideways.ref.current = el; if (!scrollSettings) vertical.ref(el); }, [sideways.ref, vertical.ref, scrollSettings]);
  const line = horizontal ? "flex items-center" : "flex flex-col items-center", noBar = "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden";
  return (
    <div className={cn(FLOAT, line, "pointer-events-auto rounded-panel p-1 max-sm:p-0.5", horizontal ? "max-w-full min-w-0" : "min-h-0")}>
      {!compact && <IconButton ref={model.toggleRef} size="md" data-testid="canvas-sidebar-toggle" label={expanded ? "Hide sidebar" : "Show sidebar"} icon={expanded ? PanelLeftClose : PanelLeftOpen} shortcut={"Meta+\\"} aria-keyshortcuts="Meta+Backslash Control+Backslash"
        aria-expanded={expanded} onClick={() => (expanded ? model.hide(false) : model.show())} />}
      {!singleToggle && (
        <div role="group" aria-label="Sidebar panels" className={cn(line, "shrink-0")}>
          {SIDEBAR_TABS.map((t) => {
            const active = expanded && model.tab === t, { label, Icon } = TAB[t];
            return <IconButton key={t} ref={compact && t === model.tab ? model.toggleRef : undefined} size="md" data-testid={`canvas-rail-${t}`} label={`${active ? "Hide" : "Show"} ${label}`} icon={Icon} pressed={active} onClick={() => (active ? model.hide(false) : model.show(t))} />;
          })}
        </div>
      )}
      {room >= 438 && <span aria-hidden className={cn("shrink-0 bg-gray-700", horizontal ? "mx-1 h-5 w-px max-[388px]:hidden" : "my-1 h-px w-5")} />}
      <div data-testid="canvas-toolbar" id={toolbarId} ref={scrollSettings ? vertical.ref : undefined} role="toolbar" aria-label="Canvas tools" aria-orientation={horizontal ? "horizontal" : "vertical"} style={scrollSettings ? fadeMaskY(vertical.fade) : undefined}
        className={cn(line, horizontal ? "min-w-0" : "min-h-0", scrollSettings && cn("overflow-y-auto", noBar))}>
        <div ref={attach} data-testid="canvas-toolbar-scroll" data-fade-start={scroll.fade.start || undefined} data-fade-end={scroll.fade.end || undefined} style={scrollSettings ? undefined : horizontal ? fadeMask(scroll.fade) : fadeMaskY(scroll.fade)}
          className={scrollSettings ? "contents" : cn(line, noBar, horizontal ? "min-w-0 overflow-x-auto" : "min-h-0 overflow-x-hidden overflow-y-auto")}>
          {children}
        </div>
        {settings}
      </div>
    </div>
  );
}
