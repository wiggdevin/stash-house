"use client";

import { getFrame } from "@stash/doc";
import { lazy, Suspense, useContext, useRef, useState } from "react";
import { PinToCanvasButton } from "./canvas/PinToCanvasButton";
import { PanelAnswer, PanelCanvas, PanelControls } from "./host";
import { PanelBoundary } from "./PanelBoundary";
import { dispatchIntent, type PanelIntent } from "./intents";
import { panelProgram } from "./lib/chat/source";
import { DirectionBlock } from "./lib/direction/DirectionBlock";
import { TrayBlock } from "./lib/tray/TrayBlock";
import { trayLibraryId, trayVersion } from "./lib/tray/source";

const ChatRenderer = lazy(() => import("./lib/chat/library"));
const CampaignRenderer = lazy(() => import("./lib/campaign/library"));
const MotionRenderer = lazy(() => import("./lib/motion/library"));
const AppRenderer = lazy(() => import("./lib/app/library"));
const MotionChatPanel = lazy(() => import("./canvas/MotionAuditionPanel").then((m) => ({ default: m.MotionChatPanel })));
const AppFlowPanel = lazy(() => import("./canvas/AppFlowPanel").then((m) => ({ default: m.AppFlowPanel })));
const StoryboardPanelHost = lazy(() => import("@/maker/storyboard/PanelHost").then((m) => ({ default: m.StoryboardPanelHost })));
// The ad sheet pulls in the ad maker (plan, previews): load it only when a turn shows one.
const AdSheetPanel = lazy(() => import("@/maker/panels/ad-sheet-panel").then((m) => ({ default: m.AdSheetPanel })));
const loading = <p className="text-xs text-muted-foreground">Preparing panel…</p>;

export interface GeneratedBlockProps {
  libraryId: string;
  version: number;
  source: string;
  live?: boolean;
}

/**
 * One generated panel in a chat turn. The single gate (`panelProgram`) picks the library: chat (Palette,
 * CampaignBriefForm, ItemGrid), ad (AdContactSheet), direction, campaign (CampaignBrief), app (FlowMap), motion
 * (MotionAudition) or storyboard (StoryboardStrip, BeatSheet, CoverageFlags, ShotStillPicker); the tray has its own block and is never pinned.
 * A finished panel offers "Pin to canvas" (slice 2x).
 * 3z W9: each panel sits in Stash's own error boundary; a new source clears a failure.
 */
export function GeneratedBlock(props: GeneratedBlockProps) {
  return (
    <PanelBoundary resetKey={props.source} library={props.libraryId}>
      <GeneratedPanel {...props} />
    </PanelBoundary>
  );
}

function GeneratedPanel({ libraryId, version, source, live = false }: GeneratedBlockProps) {
  const canvas = useContext(PanelCanvas);
  const answer = useContext(PanelAnswer);
  const submitted = useRef(false);
  const [status, setStatus] = useState("");
  if (libraryId === trayLibraryId && version === trayVersion) return <TrayBlock source={source} live={live} />;
  const gated = panelProgram({ libraryId, version, source }, live);
  const program = gated?.program ?? null;
  const frame = canvas.doc && canvas.frameId ? getFrame(canvas.doc, canvas.frameId) : null;
  const ready = !live && !submitted.current;
  const metadata = { "data-testid": "agent-generated-block", "data-library": libraryId, "data-version": version };
  const pin = live || !gated ? null : <PinToCanvasButton panel={{ libraryId, version, source }} />;

  if (gated?.library === "direction") return <DirectionBlock source={source}>{pin}</DirectionBlock>;
  if (gated?.library === "campaign") {
    // Read only in chat; Pin binds the ad frames the brief names (pinGeneratedPanel's campaign branch).
    return (
      <section {...metadata} className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-3 text-gray-200">
        <Suspense fallback={loading}><CampaignRenderer program={gated.program} /></Suspense>
        {pin}
      </section>
    );
  }
  if (gated?.library === "storyboard") {
    // Live in chat on the open canvas (its host owns every write, one intent each); Pin binds the shots it names.
    return (
      <section {...metadata} className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-3 text-gray-200">
        <Suspense fallback={loading}>
          <StoryboardPanelHost doc={canvas.doc} canvasId={canvas.canvasId ?? null} source={source} program={gated.program} focusNodes={canvas.focusNodes} />
        </Suspense>
        {pin}
      </section>
    );
  }
  if (gated?.library === "motion" || gated?.library === "app") {
    // In chat a motion audition plays its previews read only, and a flow map draws its screens and a tile frames its
    // screen on the open canvas (3z WARN 5). Pin binds the frames the source names (pinGeneratedPanel's namedFramePin).
    return (
      <section {...metadata} className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-3 text-gray-200">
        <Suspense fallback={loading}>
          {gated.library === "motion" ? (
            canvas.doc ? (
              <MotionChatPanel doc={canvas.doc} source={source} program={gated.program} />
            ) : (
              <MotionRenderer program={gated.program} />
            )
          ) : canvas.doc ? (
            <AppFlowPanel doc={canvas.doc} source={source} program={gated.program} focusNodes={canvas.focusNodes} />
          ) : (
            <AppRenderer program={gated.program} />
          )}
        </Suspense>
        {pin}
      </section>
    );
  }
  if (gated?.library === "ad") {
    return (
      <section {...metadata} className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-3 text-gray-200">
        {canvas.doc ? (
          <Suspense fallback={loading}>
            <AdSheetPanel doc={canvas.doc} frameId={canvas.frameId} canvasId={canvas.canvasId ?? null} source={source} program={gated.program} />
          </Suspense>
        ) : (
          <p className="text-xs text-muted-foreground">Open a canvas to compare these ad layouts.</p>
        )}
        {pin}
      </section>
    );
  }

  const act = (intent: PanelIntent) => {
    if (!program || live || submitted.current) return;
    submitted.current = true;
    try {
      setStatus(dispatchIntent(intent, { ...canvas, answer }));
    } catch (error) {
      submitted.current = false;
      setStatus(error instanceof Error ? error.message : "The action failed.");
    }
  };

  if (!program) {
    const rebuild = () => {
      if (!answer || live || submitted.current) return;
      submitted.current = true;
      setStatus("Rebuild requested");
      const kind = /^\s*root\s*=\s*(\w+)/.exec(source)?.[1];
      const again: Record<string, string> = {
        CampaignBrief: "Rebuild the campaign brief",
        CampaignBriefForm: "Rebuild the campaign brief",
        AdContactSheet: "Rebuild the ad contact sheet",
        FlowMap: "Show the flow map again",
        MotionAudition: "Audition motion presets again",
        StoryboardStrip: "Show the storyboard strip again",
        BeatSheet: "Propose the beat sheet again",
        CoverageFlags: "Check the shot coverage again",
        ShotStillPicker: "Pick a still for the shot again",
        // panelKind's ItemGrid rule needs "show … as a grid"; without this the fallback asked for a palette.
        ItemGrid: "Show those items as a grid again",
      };
      answer((kind && again[kind]) || "Rebuild the palette panel");
    };
    return (
      <div {...metadata} className="text-xs text-muted-foreground">
        {live ? loading : <>
          Panel unavailable.{" "}
          <button type="button" className="underline max-sm:min-h-11" disabled={!answer || submitted.current} onClick={rebuild}>
            {status || "Rebuild"}
          </button>
        </>}
      </div>
    );
  }

  const controls = { canApply: ready && !!frame && !frame.locked, canAnswer: ready && !!answer, status, act };
  const target = frame?.locked ? "Selected frame is locked" : frame?.name ?? "Select a frame to apply these colours.";
  return (
    <section {...metadata} aria-busy={live} className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-3 text-gray-200">
      <PanelControls.Provider value={controls}>
        <Suspense fallback={loading}><ChatRenderer program={program} live={live} /></Suspense>
      </PanelControls.Provider>
      {program.startsWith("root = Palette(") && (
        <p className="mt-2 text-xs text-muted-foreground" role="status">{status && status !== "Palette applied" ? status : target}</p>
      )}
      {pin}
    </section>
  );
}
