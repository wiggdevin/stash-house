"use client";
import { LOCAL, updateLivePanel } from "@stash/doc";
import type { FrameNode, LivePanelNode as LivePanel, MakerNode } from "@stash/schema";
import { lazy, memo, Suspense, useCallback, useState, type PointerEvent as ReactPointerEvent } from "react";
import type * as Y from "yjs";
import { campaignLibraryId } from "@/genui/lib/campaign/source";
import { Handles } from "@/canvas/Handles";
import { cn } from "@/lib/cn";
import { fadeMaskY, useEdgeFadeY } from "@/canvas/useEdgeFade";
import type { Handle } from "@/canvas/resize";
import { PanelControls } from "../host";
import { PanelBoundary } from "../PanelBoundary";
import type { PanelIntent } from "../intents";
import { actOnLivePanel, type CanvasActResult } from "./intents";
import { ComponentWidgetFrame } from "./ComponentWidgetFrame";
import { takePendingFileIn } from "./pin";
import { livePanelGate } from "./program";

const ChatRenderer = lazy(() => import("../lib/chat/library"));
const DirectionRenderer = lazy(() => import("../lib/direction/library"));
const CampaignLivePanel = lazy(() => import("@/maker/campaign/CampaignLivePanel").then((m) => ({ default: m.CampaignLivePanel })));
const AdSheetPanel = lazy(() => import("@/maker/panels/ad-sheet-panel").then((m) => ({ default: m.AdSheetPanel })));
const AppFlowPanel = lazy(() => import("./AppFlowPanel").then((m) => ({ default: m.AppFlowPanel })));
const MotionAuditionPanel = lazy(() => import("./MotionAuditionPanel").then((m) => ({ default: m.MotionAuditionPanel })));
const StoryboardLivePanel = lazy(() => import("@/maker/storyboard/PanelHost").then((m) => ({ default: m.StoryboardLivePanel })));
const LOADING = <p className="text-xs text-muted-foreground">Preparing panel…</p>;
const WHY: Partial<Record<CanvasActResult, string>> = { "no-target": "Its frame was deleted", locked: "Locked", gone: "This panel was removed", invalid: "That action is not available here", full: "Its frame is full: no room for the swatches" };

export const targetLine = (panel: LivePanel, frame: FrameNode | null): string =>
  panel.locked ? "Panel is locked" : !panel.targetIds.length ? "No frame to apply to" : !frame ? "Its frame was deleted" : frame.locked ? "Its frame is locked" : `Applies to ${frame.name}`;

function LivePanelNodeImpl({ doc, canvasId = null, focusNodes, panel, frames, zoom, selected, handles, onPointerDown, onResizeDown }: {
  doc: Y.Doc; canvasId?: string | null; focusNodes?: (ids: readonly string[]) => void; panel: LivePanel; frames: ReadonlyMap<string, MakerNode>;
  zoom: number; selected: boolean; handles: boolean; onPointerDown: (e: ReactPointerEvent, id: string) => void; onResizeDown: (e: ReactPointerEvent, id: string, handle: Handle) => void;
}) {
  const [note, setNote] = useState(""), scroll = useEdgeFadeY<HTMLDivElement>();
  const w = panel.width * (panel.scaleX || 1), h = panel.height * (panel.scaleY || 1);
  const gate = livePanelGate(panel), program = gate?.program ?? null, chip = w * zoom < 140, name = panel.title || panel.name || "Generated panel";
  const onWidgetPropsChange = useCallback((next: Record<string, unknown>) => {
    if (panel.locked) return;
    try { updateLivePanel(doc, panel.id, { props: next }, LOCAL); } catch { /* ignore if removed */ }
  }, [doc, panel.id, panel.locked]);
  const frame = (panel.targetIds.map((id) => frames.get(id)).find((n) => n?.type === "frame") as FrameNode | undefined) ?? null;
  const applied = !!frame && panel.state.appliedTo === frame.id;
  const isPalette = !!program?.startsWith("root = Palette(") || gate?.library === "direction";
  const act = (intent: PanelIntent) => { const r = actOnLivePanel(doc, panel.id, intent, LOCAL); setNote(r === "applied" || r === "already" ? "" : (WHY[r] ?? "")); };
  const controls = {
    canApply: !panel.locked && !!frame && !frame.locked && !applied, canAnswer: !panel.locked, status: applied ? "Palette applied" : "",
    applyLabel: frame ? `Apply to ${frame.name}` : "Apply to frame", act,
    brief: typeof panel.state.objective === "string" && typeof panel.state.audience === "string" ? { objective: panel.state.objective, audience: panel.state.audience } : undefined,
  };
  const line = isPalette ? note || (controls.canApply ? "" : targetLine(panel, frame)) : typeof panel.state.objective === "string" ? "Brief kept on this panel" : "";
  const content = gate?.library === campaignLibraryId ? <CampaignLivePanel doc={doc} canvasId={canvasId ?? ""} panel={panel} focusNodes={focusNodes} />
    : !program ? null
    : gate?.library === "app" ? <AppFlowPanel doc={doc} source={panel.source} program={program} focusNodes={focusNodes} />
    : gate?.library === "storyboard" ? <StoryboardLivePanel doc={doc} canvasId={canvasId ?? null} panel={panel} focusNodes={focusNodes} />
    : gate?.library === "motion" ? <MotionAuditionPanel doc={doc} panelId={panel.id} program={program} locked={panel.locked} />
    : gate?.library === "ad" ? <AdSheetPanel doc={doc} frameId={frame?.id ?? panel.targetIds[0] ?? null} canvasId={canvasId} source={panel.source} program={program} pinned panelId={panel.id} />
    : gate?.library === "direction" ? <DirectionRenderer program={program} />
    : <ChatRenderer program={program} live={false} />;

  return (
    <div data-testid={`canvas-live-panel-${panel.id}`} data-live-panel-id={panel.id} ref={(el) => { if (el && takePendingFileIn(panel.id)) el.style.opacity = "0"; }} data-selected={selected || undefined} data-applied={applied || undefined} data-lod={chip ? "chip" : "panel"} role="group" aria-label={`Generated panel: ${name}`} aria-roledescription="pinned panel" tabIndex={0} onPointerDown={(e) => onPointerDown(e, panel.id)} className="absolute select-none focus-visible:outline-none" style={{ left: panel.left - w / 2, top: panel.top - h / 2, width: w, height: h, transform: panel.angle ? `rotate(${panel.angle}deg)` : undefined, cursor: panel.locked ? "default" : "grab" }}>
      <section data-testid="canvas-live-panel-body" className={cn("flex size-full flex-col overflow-hidden rounded-card border border-white/10 bg-raised text-foreground", selected && "outline-brand outline-solid")} style={{ outlineWidth: selected ? 2 / zoom : undefined }}>
        {chip ? <p className="grid size-full place-items-center p-2 text-center text-xs text-muted-foreground">{name}</p> : panel.artifactId ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <PanelBoundary library="component" resetKey={panel.artifactId}>
              <ComponentWidgetFrame
                artifactId={panel.artifactId}
                title={panel.title || panel.name}
                initialProps={panel.props}
                readOnly={panel.locked}
                onPropsChange={onWidgetPropsChange}
                className="size-full"
              />
            </PanelBoundary>
          </div>
        ) : content ? (
          <div ref={scroll.ref} data-panel-scroll style={fadeMaskY(scroll.fade)} className="min-h-0 flex-1 touch-pan-y overflow-auto overscroll-contain p-stack">
            <PanelControls.Provider value={controls}><PanelBoundary library={gate?.library ?? "unknown"} resetKey={panel.source}><Suspense fallback={LOADING}>{content}</Suspense></PanelBoundary></PanelControls.Provider>
            {gate?.library !== campaignLibraryId && line && <p data-testid="canvas-live-panel-target" className="mt-stack text-xs text-muted-foreground" role="status">{line}</p>}
          </div>
        ) : <p className="grid size-full place-items-center p-3 text-center text-xs text-muted-foreground">This panel needs a newer version of the app.</p>}
      </section>
      {selected && handles && !panel.locked && <Handles zoom={zoom} label={`Resize ${name}`} testId={(hd) => (hd === "se" ? `canvas-live-panel-resize-${panel.id}` : `canvas-live-panel-resize-${panel.id}-${hd}`)} onDown={(e, hd) => onResizeDown(e, panel.id, hd)} />}
    </div>
  );
}

export const LivePanelNode = memo(LivePanelNodeImpl);
