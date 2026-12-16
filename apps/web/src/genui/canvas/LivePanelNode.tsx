"use client";
/**
 * A pinned generated panel on the canvas (slice 2A; openui.md surface 4). It draws the same checked program as the
 * chat block, in the same card, from the node alone: no request and no agent run when a canvas opens. A click acts on
 * the frame the panel was pinned to (not the current selection) and writes the outcome to the panel's shared state,
 * so every peer sees "Palette applied". A deleted or locked target turns the button off and says why.
 */
import { LOCAL } from "@stash/doc";
import type { FrameNode, LivePanelNode as LivePanel, MakerNode } from "@stash/schema";
import { lazy, memo, Suspense, useState, type PointerEvent as ReactPointerEvent } from "react";
import type * as Y from "yjs";
import { campaignLibraryId } from "@/genui/lib/campaign/source";
import { Handles } from "@/canvas/Handles";
import { fadeMaskY, useEdgeFadeY } from "@/canvas/useEdgeFade";
import type { Handle } from "@/canvas/resize";
import { PanelControls } from "../host";
import { PanelBoundary } from "../PanelBoundary";
import type { PanelIntent } from "../intents";
import { actOnLivePanel, type CanvasActResult } from "./intents";
import { takePendingFileIn } from "./pin";
import { livePanelGate } from "./program";

const ChatRenderer = lazy(() => import("../lib/chat/library"));
const DirectionRenderer = lazy(() => import("../lib/direction/library"));
const CampaignLivePanel = lazy(() => import("@/maker/campaign/CampaignLivePanel").then((m) => ({ default: m.CampaignLivePanel })));
const AdSheetPanel = lazy(() => import("@/maker/panels/ad-sheet-panel").then((m) => ({ default: m.AdSheetPanel })));
const AppFlowPanel = lazy(() => import("./AppFlowPanel").then((m) => ({ default: m.AppFlowPanel })));
const MotionAuditionPanel = lazy(() => import("./MotionAuditionPanel").then((m) => ({ default: m.MotionAuditionPanel })));
const StoryboardLivePanel = lazy(() => import("@/maker/storyboard/PanelHost").then((m) => ({ default: m.StoryboardLivePanel })));

/** Below this on-screen width the panel is a labelled chip, not a renderer. */
export const LIVE_PANEL_CHIP_PX = 140;

const WHY: Partial<Record<CanvasActResult, string>> = {
  "no-target": "Its frame was deleted",
  locked: "Locked",
  gone: "This panel was removed",
  invalid: "That action is not available here",
  full: "Its frame is full: no room for the swatches",
};

/** The first target that is still a frame, from the host's maker nodes. */
export function targetFrame(panel: LivePanel, byId: ReadonlyMap<string, MakerNode>): FrameNode | null {
  for (const id of panel.targetIds) {
    const n = byId.get(id);
    if (n?.type === "frame") return n;
  }
  return null;
}

/** One line under the panel: where a click goes, or why it cannot. Never an id. */
export function targetLine(panel: LivePanel, frame: FrameNode | null): string {
  if (panel.locked) return "Panel is locked";
  if (!panel.targetIds.length) return "No frame to apply to";
  if (!frame) return "Its frame was deleted";
  if (frame.locked) return "Its frame is locked";
  return `Applies to ${frame.name}`;
}

export interface LivePanelNodeProps {
  doc: Y.Doc;
  /** The open canvas (an ad sheet's Apply may create the frame's make on it). */
  canvasId?: string | null;
  /** Selects and fits these nodes (the campaign brief's frame chips, slice 2C). Stable across renders: the node is memoised. */
  focusNodes?: (ids: readonly string[]) => void;
  panel: LivePanel;
  frames: ReadonlyMap<string, MakerNode>;
  zoom: number;
  selected: boolean;
  handles: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string) => void;
  onResizeDown: (e: ReactPointerEvent, id: string, handle: Handle) => void;
}

function LivePanelNodeImpl({ doc, canvasId = null, focusNodes, panel, frames, zoom, selected, handles, onPointerDown, onResizeDown }: LivePanelNodeProps) {
  const [note, setNote] = useState("");
  // A panel taller than its node scrolls inside; the edge fade says there is more (review design/2y WARN 8).
  const scroll = useEdgeFadeY<HTMLDivElement>();
  const w = panel.width * (panel.scaleX || 1);
  const h = panel.height * (panel.scaleY || 1);
  const gate = livePanelGate(panel);
  const program = gate?.program ?? null;
  const frame = targetFrame(panel, frames);
  const applied = !!frame && panel.state.appliedTo === frame.id;
  const chip = w * zoom < LIVE_PANEL_CHIP_PX;
  // Palette and Direction apply colours to the bound frame; their button names it (slice 2x request 2).
  const isPalette = !!program?.startsWith("root = Palette(") || gate?.library === "direction";
  const name = panel.name || "Generated panel";

  const act = (intent: PanelIntent) => {
    const r = actOnLivePanel(doc, panel.id, intent, LOCAL);
    setNote(r === "applied" || r === "already" ? "" : (WHY[r] ?? ""));
  };
  const controls = {
    canApply: !panel.locked && !!frame && !frame.locked && !applied,
    canAnswer: !panel.locked,
    status: applied ? "Palette applied" : "",
    applyLabel: frame ? `Apply to ${frame.name}` : "Apply to frame",
    brief: typeof panel.state.objective === "string" && typeof panel.state.audience === "string" ? { objective: panel.state.objective, audience: panel.state.audience } : undefined,
    act,
  };
  // While Apply is live its button already names the frame, so the line under it stays empty (review NIT 16).
  const line = isPalette ? note || (controls.canApply ? "" : targetLine(panel, frame)) : typeof panel.state.objective === "string" ? "Brief kept on this panel" : "";

  return (
    <div
      data-testid={`canvas-live-panel-${panel.id}`}
      data-live-panel-id={panel.id}
      ref={(el) => {
        // Pinned a moment ago: stay hidden until the file-in fades it in (fileIn clears the inline opacity).
        if (el && takePendingFileIn(panel.id)) el.style.opacity = "0";
      }}
      data-selected={selected || undefined}
      data-applied={applied || undefined}
      data-lod={chip ? "chip" : "panel"}
      role="group"
      aria-label={`Generated panel: ${name}`}
      aria-roledescription="pinned panel"
      tabIndex={0}
      onPointerDown={(e) => onPointerDown(e, panel.id)}
      className="absolute select-none focus-visible:outline-none"
      style={{
        left: panel.left - w / 2,
        top: panel.top - h / 2,
        width: w,
        height: h,
        transform: panel.angle ? `rotate(${panel.angle}deg)` : undefined,
        cursor: panel.locked ? "default" : "grab",
      }}
    >
      <section
        data-testid="canvas-live-panel-body"
        className="flex size-full flex-col overflow-hidden rounded-xl border border-gray-800 bg-gray-900 text-gray-200"
        style={{ boxShadow: selected ? `0 0 0 ${2 / zoom}px rgb(var(--brand))` : undefined }}
      >
        {chip ? (
          <p className="grid size-full place-items-center p-2 text-center text-xs text-muted-foreground">{name}</p>
        ) : gate?.library === campaignLibraryId ? (
          <div ref={scroll.ref} data-panel-scroll style={fadeMaskY(scroll.fade)} className="min-h-0 flex-1 touch-pan-y overflow-auto overscroll-contain px-3 py-3">
            <PanelBoundary library={campaignLibraryId} resetKey={panel.source}>
              <Suspense fallback={<p className="text-xs text-muted-foreground">Preparing panel…</p>}>
                <CampaignLivePanel doc={doc} canvasId={canvasId ?? ""} panel={panel} focusNodes={focusNodes} />
              </Suspense>
            </PanelBoundary>
          </div>
        ) : program ? (
          <div ref={scroll.ref} data-panel-scroll style={fadeMaskY(scroll.fade)} className="min-h-0 flex-1 touch-pan-y overflow-auto overscroll-contain px-3 py-3">
            <PanelControls.Provider value={controls}>
              <PanelBoundary library={gate?.library ?? "unknown"} resetKey={panel.source}>
                <Suspense fallback={<p className="text-xs text-muted-foreground">Preparing panel…</p>}>
                  {gate?.library === "app" ? (
                    <AppFlowPanel doc={doc} source={panel.source} program={program} focusNodes={focusNodes} />
                  ) : gate?.library === "storyboard" ? (
                    <StoryboardLivePanel doc={doc} canvasId={canvasId ?? null} panel={panel} focusNodes={focusNodes} />
                  ) : gate?.library === "motion" ? (
                    <MotionAuditionPanel doc={doc} panelId={panel.id} program={program} locked={panel.locked} />
                  ) : gate?.library === "ad" ? (
                    <AdSheetPanel doc={doc} frameId={frame?.id ?? panel.targetIds[0] ?? null} canvasId={canvasId} source={panel.source} program={program} pinned panelId={panel.id} />
                  ) : gate?.library === "direction" ? (
                    <DirectionRenderer program={program} />
                  ) : (
                    <ChatRenderer program={program} live={false} />
                  )}
                </Suspense>
              </PanelBoundary>
            </PanelControls.Provider>
            {line ? (
              <p data-testid="canvas-live-panel-target" className="mt-2 text-xs text-muted-foreground" role="status">
                {line}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="grid size-full place-items-center p-3 text-center text-xs text-muted-foreground">This panel needs a newer version of the app.</p>
        )}
      </section>
      {selected && handles && !panel.locked ? (
        <Handles
          zoom={zoom}
          label={`Resize ${name}`}
          testId={(hd) => (hd === "se" ? `canvas-live-panel-resize-${panel.id}` : `canvas-live-panel-resize-${panel.id}-${hd}`)}
          onDown={(e, hd) => onResizeDown(e, panel.id, hd)}
        />
      ) : null}
    </div>
  );
}

export const LivePanelNode = memo(LivePanelNodeImpl);
