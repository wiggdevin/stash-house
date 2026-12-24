"use client";
import type { CanvasCardNode, CanvasItemNode, CanvasToolDef, ItemSummary } from "@stash/schema";
import { MessageSquarePlus, Pin, PinOff, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type * as Y from "yjs";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { ConversationList } from "@/agent-ui/ConversationList";
import { deleteThread, ensureThreads, openThread, pendingOp, renameThread, resetSession, useChatSession } from "@/agent-ui/store";
import { dockThreadActions } from "@/agent-ui/thread-actions";
import { useFocusTrap } from "@/library/focus-trap";
import { cn } from "@/lib/cn";
import type { MakerNodes } from "@/maker-canvas/useMakerNodes";
import { ResizeHandle } from "@/tray/ResizeHandle";
import { Button, IconButton, Row, Tooltip } from "@/ui";
import { PANEL, SELECTED } from "../chrome";
import { CanvasTray, type CanvasTrayProps } from "../CanvasTray";
import type { SidebarFit } from "../layout";
import { navIndex, useDocStore } from "../utils";
import { ChromeToolIcon } from "./CanvasRail";
import { LayersPanel, type LayerEdit } from "./LayersPanel";
import { buildLayerRows, sameLayerInput, type LayerRow, type LayerTreeInput, type SectionLite } from "./layer-tree";
import { SIDEBAR_TABS, type SidebarTab } from "./state";
import type { CanvasSidebar as SidebarModel } from "./useCanvasSidebar";

const TAB_LABEL: Record<SidebarTab, string> = { layers: "Layers", chats: "Chats", assets: "Assets" };
const NO_SECTIONS: readonly SectionLite[] = [], NO_ROWS: readonly LayerRow[] = [];

function tabStop(el: HTMLElement, root: HTMLElement): boolean {
  if (el.closest("[inert]")) return false;
  for (let n: HTMLElement | null = el; n && n !== root.parentElement; n = n.parentElement) {
    const s = getComputedStyle(n);
    if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") return false;
  }
  return true;
}

const readSections = (doc: Y.Doc): readonly SectionLite[] => {
  const out: SectionLite[] = [];
  doc.getMap("sections").forEach((v, id) => {
    const m = v as { get?: (k: string) => unknown };
    if (typeof m?.get === "function")
      out.push({ id, name: String(m.get("name") ?? ""), parentId: (m.get("parentId") as string | null | undefined) ?? null, orderIndex: String(m.get("orderIndex") ?? ""), visible: m.get("visible") !== false, locked: m.get("locked") === true });
  });
  return out.length ? out : NO_SECTIONS;
};
const watchSections = (doc: Y.Doc, cb: () => void) => { const m = doc.getMap("sections"); m.observeDeep(cb); return () => m.unobserveDeep(cb); };

function ChatsPanel({ canvasId, onOpenDock }: { canvasId: string; onOpenDock: () => void }) {
  const chatOn = useAgentCapabilities().agent, scope = useMemo(() => ({ type: "canvas" as const, canvasId }), [canvasId]), session = useChatSession(scope);
  useEffect(() => { if (chatOn) void ensureThreads(scope); }, [chatOn, scope]);
  if (!chatOn) return <p data-testid="canvas-chats-off" className="px-4 py-6 text-center text-sm text-muted-foreground">Chat is off.</p>;
  const op = pendingOp(session);
  return (
    <div data-testid="canvas-chats" className="flex flex-col px-3 pb-2">
      <Row data-testid="canvas-sidebar-new-chat" disabled={!!op} className="min-h-control shrink-0 px-2 text-sm max-sm:min-h-11 pointer-coarse:min-h-11 focus-visible:-outline-offset-2"
        onClick={() => { const d = dockThreadActions(scope); if (d) d.newChat(); else resetSession(scope); onOpenDock(); }}>
        <MessageSquarePlus className="size-4 shrink-0 text-muted-foreground" aria-hidden />New chat
      </Row>
      <ConversationList convs={session.threads} note={session.threadsNote} activeId={session.conversationId} busy={session.busy || !!op}
        onOpen={(c) => void (dockThreadActions(scope)?.open(c) ?? openThread(scope, c.id)).then((r) => { if (r !== "stale") onOpenDock(); })}
        onRename={(id, t) => void renameThread(scope, id, t)} onDelete={(id) => dockThreadActions(scope)?.remove(id) ?? deleteThread(scope, id)} />
    </div>
  );
}

interface CanvasSidebarProps {
  model: SidebarModel; narrow: boolean; fit: SidebarFit; left?: number;
  canvasId: string; doc: Y.Doc | null; maker: MakerNodes;
  items: readonly CanvasItemNode[]; canvasCards?: readonly CanvasCardNode[]; selected: readonly string[];
  onPick: (id: string) => void; onHover?: (ids: string[]) => void; edit?: LayerEdit | null;
  onOpenDock: () => void; onAdd: (summary: ItemSummary) => void; onAddSelection?: CanvasTrayProps["onAddSelection"];
  onDragStart: (summaries: ItemSummary | readonly ItemSummary[], e: ReactPointerEvent) => void;
  onSeen: (items: ItemSummary[]) => void;
  extraTools?: readonly CanvasToolDef[];
  onActivateTool?: (tool: CanvasToolDef) => void;
}

export function CanvasSidebar({ model, narrow, fit, left = 0, canvasId, doc, maker, items, canvasCards, selected, onPick, onHover, edit = null, onOpenDock, onAdd, onAddSelection, onDragStart, onSeen, extraTools, onActivateTool }: CanvasSidebarProps) {
  const onLayers = model.tab === "layers", sections = useDocStore(onLayers ? doc : null, readSections, NO_SECTIONS, watchSections);
  const lastInput = useRef<LayerTreeInput | null>(null);
  const input = useMemo(() => {
    if (!onLayers) return (lastInput.current = null);
    const next: LayerTreeInput = { frames: maker.frames, children: maker.children, items, sections, canvasCards };
    return lastInput.current && sameLayerInput(lastInput.current, next) ? lastInput.current : (lastInput.current = next);
  }, [onLayers, maker, items, sections, canvasCards]);
  const rows = useMemo(() => (input ? buildLayerRows(input) : NO_ROWS), [input]);

  const { hide, pinned } = model, width = fit.width;
  const pick = useCallback((id: string) => { onPick(id); if (narrow) hide(false); }, [onPick, narrow, hide]);
  const openDock = useCallback(() => { onOpenDock(); if (narrow) hide(false); }, [onOpenDock, narrow, hide]);
  const tabs = useRef<HTMLDivElement>(null), sheetRef = useRef<HTMLElement>(null), wasSheet = useRef(narrow);
  useFocusTrap(sheetRef, narrow, sheetRef);
  useEffect(() => {
    const was = wasSheet.current; wasSheet.current = narrow;
    const root = sheetRef.current, at = document.activeElement;
    if (narrow && !was && root && (at === root || !root.contains(at))) (root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? root).focus();
  }, [narrow]);

  return (
    <aside
      ref={sheetRef} data-testid="canvas-sidebar" data-hotkey-boundary data-pinned={pinned || undefined} data-fit={fit.mode} data-tab={model.tab}
      aria-label="Canvas sidebar" tabIndex={-1} style={narrow ? undefined : { width, left, bottom: "var(--canvas-rail-height, 0px)" }}
      className={cn("absolute top-0 bottom-0 left-0 flex max-w-full flex-col outline-none", narrow ? "!w-full z-[45] bg-surface text-foreground" : ["z-20 my-3 rounded-panel", PANEL, pinned && "shadow-none"])}
      onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (narrow && e.key === "Tab" && !e.defaultPrevented) {
          const root = e.currentTarget;
          const list = [...root.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]")].filter((el) => el.tabIndex >= 0 && tabStop(el, root));
          const end = e.shiftKey ? list[0] : list.at(-1);
          if (end && document.activeElement === end) { e.preventDefault(); (e.shiftKey ? list.at(-1) : list[0])!.focus(); }
        }
        if (e.key === "Escape" && !e.defaultPrevented && !(e.target instanceof HTMLElement && e.target.closest("input, textarea, select"))) { e.preventDefault(); model.hide(); }
      }}
    >
      {!narrow && <ResizeHandle width={width} max={fit.max} onWidth={(w) => model.setWidth(Math.min(w, fit.max))} onCommit={(w) => model.commitWidth(Math.min(w, fit.max))} />}
      <div className="flex shrink-0 items-center gap-1 p-3">
        <div ref={tabs} role="tablist" aria-label="Sidebar" className="flex min-w-0 flex-1 gap-1" onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
          const idx = navIndex(e.key, SIDEBAR_TABS.indexOf(model.tab), SIDEBAR_TABS.length);
          if (idx === null) return;
          e.preventDefault();
          const next = SIDEBAR_TABS[idx]!;
          model.setTab(next);
          tabs.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
        }}>
          {SIDEBAR_TABS.map((t) => (
            <Button key={t} role="tab" id={`canvas-sidebar-tab-${t}`} data-tab={t} data-testid={`canvas-sidebar-tab-${t}`}
              aria-selected={model.tab === t} aria-controls="canvas-sidebar-panel" tabIndex={model.tab === t ? 0 : -1}
              size="sm" variant="quiet" className={cn(model.tab === t && SELECTED, !narrow && width < 334 && "px-2 pointer-coarse:px-1")} onClick={() => model.setTab(t)}>
              {TAB_LABEL[t]}
            </Button>
          ))}
        </div>
        {!narrow && (
          <IconButton data-testid="canvas-sidebar-pin" label={pinned ? "Unpin sidebar" : "Pin sidebar"} icon={pinned ? PinOff : Pin} pressed={pinned} onClick={() => model.setPinned(!pinned)} />
        )}
        <IconButton data-testid="canvas-sidebar-close" label="Hide sidebar" icon={X} onClick={() => model.hide()} />
      </div>
      <div id="canvas-sidebar-panel" role="tabpanel" aria-labelledby={`canvas-sidebar-tab-${model.tab}`} className={cn("flex min-h-0 flex-1 flex-col", !narrow && "overflow-hidden rounded-b-panel")}>
        {onLayers ? <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"><LayersPanel rows={rows} selected={selected} onPick={pick} onHover={onHover} edit={edit} sheet={narrow} /></div>
          : model.tab === "chats" ? <div className="min-h-0 flex-1 overflow-y-auto"><ChatsPanel canvasId={canvasId} onOpenDock={openDock} /></div>
          : <CanvasTray key={doc?.guid} embedded={{ width }} canvasId={canvasId} onAdd={onAdd} onAddSelection={onAddSelection} onDragStart={onDragStart} onClose={() => model.hide()} onSeen={onSeen} />}
      </div>
      {extraTools && extraTools.length > 0 && (
        <div
          data-testid="canvas-sidebar-tools"
          role="toolbar"
          aria-label="Sidebar tools"
          className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-white/10 px-3 py-2"
        >
          {extraTools.map((tool) => (
            <Tooltip key={tool.id} label={tool.name} shortcut={tool.shortcut}>
              <Button size="sm" variant="secondary" className="max-w-full" data-testid={`custom-tool-${tool.id}`} aria-label={tool.name} onClick={() => onActivateTool?.(tool)}>
                <ChromeToolIcon icon={tool.icon} />
                <span className="truncate">{tool.name}</span>
              </Button>
            </Tooltip>
          ))}
        </div>
      )}
    </aside>
  );
}
