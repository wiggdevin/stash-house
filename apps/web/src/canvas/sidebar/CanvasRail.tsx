"use client";
import { appPath, unscopedPath, type CanvasToolDef } from "@stash/schema";
import { ArrowLeft, ChevronLeft, ChevronRight, GripHorizontal, GripVertical, Images, LayoutDashboard, ListTree, MessagesSquare, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useCallback, useId, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { matchingPage } from "@/lib/auth/route-policy";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { Button, control, HintSide, IconButton, Tooltip } from "@/ui";
import type { ActionButtonProps } from "@/ui/Button";
import { FLOAT, INNER_FOCUS } from "../chrome";
import { resolveChromeIcon } from "../chrome-config";
import { BOTTOM_RAIL_HEIGHT, DOCK_GAP, railWidth } from "../layout";
import { fadeMask, fadeMaskY, useEdgeFade, useEdgeFadeY } from "../useEdgeFade";
import { SIDEBAR_TABS, type RailEdge, type RailPosition, type SidebarTab } from "./state";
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

/** Zoom percentage button: click to fit, or drag left/up to zoom out and right/down to zoom in. */
export function ZoomScrubButton({ zoom, zoomPct, horizontal, onZoom, onFit }: {
  zoom: number; zoomPct: number; horizontal: boolean; onZoom: (nextZoom: number) => void; onFit: () => void;
}) {
  const drag = useRef<{ id: number; sx: number; sy: number; startZoom: number; moved: boolean } | null>(null);
  const justScrubbed = useRef(false);
  const [scrubbing, setScrubbing] = useState(false);

  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    drag.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, startZoom: zoom, moved: false };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      d.moved = true;
      setScrubbing(true);
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
    }
    e.preventDefault();
    // Left or up shrinks; right or down magnifies.
    const delta = dx + dy;
    onZoom(d.startZoom * Math.exp(delta * 0.008));
  };
  const finish = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (d.moved) {
      setScrubbing(false);
      justScrubbed.current = true;
      window.setTimeout(() => { justScrubbed.current = false; }, 0);
      try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
    }
  };

  return (
    <RailButton
      data-testid="canvas-tool-zoom"
      data-scrubbing={scrubbing || undefined}
      label={`Zoom ${zoomPct}%, drag to zoom or click to fit`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      onClick={() => { if (!justScrubbed.current) onFit(); }}
      className={cn(
        "select-none text-xs tabular-nums",
        scrubbing ? "cursor-grabbing bg-gray-800 text-white" : horizontal ? "cursor-ew-resize" : "cursor-ns-resize",
      )}
    >
      {zoomPct}%
    </RailButton>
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
  const pos = (rail?.dataset.position as RailPosition | undefined) ?? "left";
  const horizontal = pos === "bottom" || pos === "top", bounds = rail?.getBoundingClientRect();
  const pill = document.querySelector<HTMLElement>("[data-agent-dock-root] aside:not([data-pinned]) [data-testid=agent-pill]");
  const left = horizontal
    ? Math.max(DOCK_GAP, Math.min(Math.round((tool?.left ?? 0) + (tool?.width ?? 0) / 2 - width / 2), window.innerWidth - width - DOCK_GAP))
    : pos === "right"
      ? Math.max(DOCK_GAP, Math.round((bounds?.left ?? window.innerWidth - side) - width - 8))
      : Math.round((bounds?.right && bounds.right > 0 ? bounds.right : side) + 8);
  const chat = pill && pill.closest("aside")?.style.visibility !== "hidden" ? pill.getBoundingClientRect() : null;
  const chatTop = chat && chat.left < left + width && chat.right > left ? chat.top : Infinity;
  const sheet = rail?.parentElement?.querySelector<HTMLElement>("[data-testid=maker-inspector][role=dialog]");
  if (pos === "top") {
    const start = Math.round((bounds?.bottom ?? BOTTOM_RAIL_HEIGHT) + 8);
    const floor = Math.min(window.innerHeight, chatTop, sheet?.getBoundingClientRect().top || Infinity);
    return { left, top: start, maxHeight: Math.max(44, floor - start - DOCK_GAP) };
  }
  const floor = Math.min(window.innerHeight, (pos === "bottom" ? bounds?.top : bounds?.bottom) || Infinity, chatTop, sheet?.getBoundingClientRect().top || Infinity);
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

function nearestEdge(x: number, y: number, vw: number, vh: number): RailEdge {
  const d: [RailEdge, number][] = [["left", x], ["right", vw - x], ["top", y], ["bottom", vh - y]];
  d.sort((a, b) => a[1] - b[1]);
  return d[0]![0];
}

function offsetAlongEdge(edge: RailEdge, x: number, y: number, vw: number, vh: number, capW: number, capH: number): number {
  const pad = DOCK_GAP;
  if (edge === "top" || edge === "bottom") {
    const travel = Math.max(1, vw - capW - pad * 2);
    return Math.max(0, Math.min(1, (x - capW / 2 - pad) / travel));
  }
  const travel = Math.max(1, vh - capH - pad * 2);
  return Math.max(0, Math.min(1, (y - capH / 2 - pad) / travel));
}

interface RailProps {
  position: RailPosition; offset: number | null; onMoveRail: (edge: RailEdge, offset: number | null) => void;
  rightOffset?: number;
  collapsed: boolean; columnWidth: number; navLayout: "full" | "compact" | "below"; onToggleRail: () => void;
  model: CanvasSidebar; narrow: boolean; bottom: number | string; horizontal: boolean; room: number; settings: ReactNode; children: ReactNode;
}

const goBack = (e: MouseEvent) => {
  if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !canReturnInApp()) return;
  e.preventDefault();
  window.history.back();
};

const HINT_SIDE: Record<RailEdge, "right" | "left" | "bottom" | "top"> = { left: "right", right: "left", top: "bottom", bottom: "top" };

export function CanvasRail({ position, offset, onMoveRail, rightOffset = 0, model, narrow, bottom, horizontal, collapsed, columnWidth, navLayout, onToggleRail, room, settings, children }: RailProps) {
  const toolbarId = useId();
  const [dragging, setDragging] = useState<{ x: number; y: number; dx: number; dy: number; edge: RailEdge; capW: number; capH: number } | null>(null);
  const capsuleRef = useRef<HTMLDivElement>(null);
  const edge: RailEdge = position === "collapsed" ? "left" : position;
  const effectiveEdge: RailEdge = dragging ? dragging.edge : edge;
  const effectiveHorizontal = effectiveEdge === "top" || effectiveEdge === "bottom";
  const effectiveOffset = offset ?? (horizontal ? 0.5 : 0);

  const onDragStart = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || collapsed) return;
    const cap = capsuleRef.current;
    if (!cap) return;
    e.stopPropagation();
    e.preventDefault();
    const r = cap.getBoundingClientRect();
    const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    const usableW = Math.max(1, window.innerWidth - rightOffset);
    const startEdge = nearestEdge(Math.min(e.clientX, usableW), e.clientY, usableW, window.innerHeight);
    setDragging({ x: e.clientX, y: e.clientY, dx, dy, edge: startEdge, capW: r.width, capH: r.height });
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
  }, [collapsed, rightOffset]);

  const onDragMove = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    setDragging((cur) => {
      if (!cur) return null;
      const usableW = Math.max(1, window.innerWidth - rightOffset);
      const nextEdge = nearestEdge(Math.min(e.clientX, usableW), e.clientY, usableW, window.innerHeight);
      return { ...cur, x: e.clientX, y: e.clientY, edge: nextEdge };
    });
  }, [rightOffset]);

  const onDragEnd = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    setDragging((cur) => {
      if (!cur) return null;
      if (e.type === "pointerup") {
        const usableW = Math.max(1, window.innerWidth - rightOffset);
        const nextEdge = nearestEdge(Math.min(e.clientX, usableW), e.clientY, usableW, window.innerHeight);
        const capW = nextEdge === "top" || nextEdge === "bottom" ? Math.max(cur.capW, cur.capH) : Math.min(cur.capW, cur.capH);
        const capH = nextEdge === "top" || nextEdge === "bottom" ? Math.min(cur.capW, cur.capH) : Math.max(cur.capW, cur.capH);
        const nextOffset = offsetAlongEdge(nextEdge, Math.min(e.clientX - cur.dx, usableW), e.clientY - cur.dy, usableW, window.innerHeight, capW, capH);
        onMoveRail(nextEdge, nextOffset);
      }
      return null;
    });
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
  }, [onMoveRail, rightOffset]);

  const navLeft = columnWidth + (position === "left" ? railWidth(narrow) : 0) + DOCK_GAP;
  const navTopClass = navLayout === "below" || position === "top" ? "top-16" : "top-3";

  const railStyle = collapsed
    ? { left: columnWidth, top: 0 }
    : horizontal
      ? { height: BOTTOM_RAIL_HEIGHT, left: 0, right: rightOffset }
      : position === "right"
        ? { width: railWidth(narrow), bottom: 0, right: rightOffset }
        : { width: railWidth(narrow), bottom: narrow ? bottom : 0 };

  const railPosClass = collapsed
    ? undefined
    : position === "bottom"
      ? "bottom-0 flex items-center px-3"
      : position === "top"
        ? "top-0 flex items-center px-3"
        : position === "right"
          ? cn("top-0 flex flex-col items-center", room < 438 ? "py-px" : "pt-3 pb-3")
          : cn("top-0 left-0 flex flex-col items-center", room < 438 ? "py-px" : "pt-3 pb-1");

  return (
    // The box keeps its size for layout and menus, but only the floating pieces inside it take the pointer.
    <nav data-testid="canvas-rail" data-position={position} data-expanded={model.open || undefined} aria-label="Canvas rail" onPointerDown={(e) => e.stopPropagation()}
      style={railStyle}
      className={cn("pointer-events-none absolute z-[29]", INNER_FOCUS, railPosClass)}>
      {/* Stays outside the glass capsule: glass would become the containing block of this fixed pill. */}
      <div data-testid="canvas-navigation" className={cn(FLOAT, "pointer-events-auto fixed flex items-center gap-0.5 rounded-control p-1 max-sm:p-0.5", navTopClass)} style={{ left: navLeft }}>
        <Link href="/" aria-label="Back to library" className={cn(control("quiet", "sm"), "text-sm text-white")} onClick={goBack}>
          <ArrowLeft aria-hidden className="size-4 max-[360px]:hidden" />Back
        </Link>
        {!horizontal && (
          <IconButton
            ref={collapsed ? model.toggleRef : undefined}
            data-testid="canvas-rail-toggle"
            label={collapsed ? "Expand toolbar" : "Collapse toolbar"}
            icon={collapsed ? ChevronRight : ChevronLeft}
            aria-expanded={!collapsed}
            aria-controls={collapsed ? undefined : toolbarId}
            onClick={onToggleRail}
          />
        )}
      </div>
      {!collapsed && (
        <HintSide value={HINT_SIDE[effectiveEdge]}>
          {!dragging && effectiveOffset > 0 && <div aria-hidden style={{ flexGrow: effectiveOffset }} />}
          <RailContents
            capsuleRef={capsuleRef}
            toolbarId={toolbarId}
            model={model}
            horizontal={effectiveHorizontal}
            narrow={narrow}
            room={room}
            settings={settings}
            dragging={dragging}
            onDragStart={onDragStart}
            onDragMove={onDragMove}
            onDragEnd={onDragEnd}
          >
            {children}
          </RailContents>
          {!dragging && effectiveOffset < 1 && <div aria-hidden style={{ flexGrow: 1 - effectiveOffset }} />}
        </HintSide>
      )}
    </nav>
  );
}

function RailContents({ capsuleRef, toolbarId, model, horizontal, narrow, room, settings, dragging, onDragStart, onDragMove, onDragEnd, children }:
  Pick<RailProps, "model" | "horizontal" | "narrow" | "room" | "settings" | "children"> & {
    capsuleRef: React.RefObject<HTMLDivElement | null>;
    toolbarId: string;
    dragging: { x: number; y: number; dx: number; dy: number; edge: RailEdge } | null;
    onDragStart: (e: ReactPointerEvent<HTMLElement>) => void;
    onDragMove: (e: ReactPointerEvent<HTMLElement>) => void;
    onDragEnd: (e: ReactPointerEvent<HTMLElement>) => void;
  }) {
  const singleToggle = room < 416, compact = narrow && (horizontal || (!singleToggle && room < 484)), scrollSettings = room < 184;
  const vertical = useEdgeFadeY<HTMLDivElement>(), sideways = useEdgeFade<HTMLDivElement>(), expanded = model.open, scroll = horizontal ? sideways : vertical;
  const attach = useCallback((el: HTMLDivElement | null) => { sideways.ref.current = el; if (!scrollSettings) vertical.ref(el); }, [sideways.ref, vertical.ref, scrollSettings]);
  const line = horizontal ? "flex items-center" : "flex flex-col items-center", noBar = "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

  return (
    <div
      ref={capsuleRef}
      data-dragging={dragging ? "true" : undefined}
      style={dragging ? { position: "fixed", left: dragging.x - dragging.dx, top: dragging.y - dragging.dy, transform: "translate(-50%, -50%) scale(1.02)", zIndex: 60 } : undefined}
      className={cn(
        FLOAT, line, "pointer-events-auto shrink-0 rounded-panel p-1 transition-shadow duration-over max-sm:p-0.5",
        horizontal ? "max-w-full min-w-0" : "min-h-0",
        dragging && "shadow-2xl ring-1 ring-white/25",
      )}
    >
      <div
        role="presentation"
        data-testid="canvas-rail-drag"
        onPointerDown={onDragStart}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
        onPointerCancel={onDragEnd}
        onLostPointerCapture={onDragEnd}
        className={cn(
          "flex shrink-0 touch-none items-center justify-center rounded-control text-gray-500 transition-colors duration-over hover:text-gray-200",
          dragging ? "cursor-grabbing text-white" : "cursor-grab",
          horizontal ? "h-8 w-5 max-sm:hidden" : "h-5 w-8 max-sm:hidden",
        )}
      >
        {horizontal ? <GripVertical className="size-3.5" aria-hidden /> : <GripHorizontal className="size-3.5" aria-hidden />}
      </div>
      <Tooltip label="Canvases">
        <Link href="/canvas" aria-label="Canvases" data-testid="canvas-rail-canvases" className={control("quiet", "md", true)}>
          <LayoutDashboard aria-hidden className="size-4" />
        </Link>
      </Tooltip>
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
