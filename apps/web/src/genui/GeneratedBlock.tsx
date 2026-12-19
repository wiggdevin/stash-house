"use client";
import { getFrame } from "@stash/doc";
import { lazy, Suspense, useContext, useRef, useState, type ReactNode } from "react";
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
const AdSheetPanel = lazy(() => import("@/maker/panels/ad-sheet-panel").then((m) => ({ default: m.AdSheetPanel })));
const LOADING = <p className="text-xs text-muted-foreground">Preparing panel…</p>;
const REBUILD_MSG: Record<string, string> = {
  CampaignBrief: "Rebuild the campaign brief", CampaignBriefForm: "Rebuild the campaign brief", AdContactSheet: "Rebuild the ad contact sheet",
  FlowMap: "Show the flow map again", MotionAudition: "Audition motion presets again", StoryboardStrip: "Show the storyboard strip again",
  BeatSheet: "Propose the beat sheet again", CoverageFlags: "Check the shot coverage again", ShotStillPicker: "Pick a still for the shot again", ItemGrid: "Show those items as a grid again",
};

export interface GeneratedBlockProps { libraryId: string; version: number; source: string; live?: boolean; }
export const GeneratedBlock = (props: GeneratedBlockProps) => <PanelBoundary resetKey={props.source} library={props.libraryId}><GeneratedPanel {...props} /></PanelBoundary>;

function GeneratedPanel({ libraryId, version, source, live = false }: GeneratedBlockProps) {
  const canvas = useContext(PanelCanvas), answer = useContext(PanelAnswer), submitted = useRef(false), [status, setStatus] = useState("");
  if (libraryId === trayLibraryId && version === trayVersion) return <TrayBlock source={source} live={live} />;
  const gated = panelProgram({ libraryId, version, source }, live), program = gated?.program ?? null;
  const frame = canvas.doc && canvas.frameId ? getFrame(canvas.doc, canvas.frameId) : null;
  const meta = { "data-testid": "agent-generated-block", "data-library": libraryId, "data-version": version };
  const pin = live || !gated ? null : <PinToCanvasButton panel={{ libraryId, version, source }} />;
  const card = (body: ReactNode) => <section {...meta} className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-3 text-gray-200"><Suspense fallback={LOADING}>{body}</Suspense>{pin}</section>;

  if (gated?.library === "direction") return <DirectionBlock source={source}>{pin}</DirectionBlock>;
  if (gated?.library === "campaign") return card(<CampaignRenderer program={gated.program} />);
  if (gated?.library === "storyboard") return card(<StoryboardPanelHost doc={canvas.doc} canvasId={canvas.canvasId ?? null} source={source} program={gated.program} focusNodes={canvas.focusNodes} />);
  if (gated?.library === "motion") return card(canvas.doc ? <MotionChatPanel doc={canvas.doc} source={source} program={gated.program} /> : <MotionRenderer program={gated.program} />);
  if (gated?.library === "app") return card(canvas.doc ? <AppFlowPanel doc={canvas.doc} source={source} program={gated.program} focusNodes={canvas.focusNodes} /> : <AppRenderer program={gated.program} />);
  if (gated?.library === "ad") return card(canvas.doc ? <AdSheetPanel doc={canvas.doc} frameId={canvas.frameId} canvasId={canvas.canvasId ?? null} source={source} program={gated.program} /> : <p className="text-xs text-muted-foreground">Open a canvas to compare these ad layouts.</p>);

  if (!program) {
    const rebuild = () => {
      if (!answer || live || submitted.current) return;
      submitted.current = true;
      setStatus("Rebuild requested");
      const kind = /^\s*root\s*=\s*(\w+)/.exec(source)?.[1];
      answer((kind && REBUILD_MSG[kind]) || "Rebuild the palette panel");
    };
    return <div {...meta} className="text-xs text-muted-foreground">{live ? LOADING : <>Panel unavailable. <button type="button" className="underline max-sm:min-h-11" disabled={!answer || submitted.current} onClick={rebuild}>{status || "Rebuild"}</button></>}</div>;
  }

  const ready = !live && !submitted.current;
  const act = (intent: PanelIntent) => {
    if (live || submitted.current) return;
    submitted.current = true;
    try { setStatus(dispatchIntent(intent, { ...canvas, answer })); }
    catch (error) { submitted.current = false; setStatus(error instanceof Error ? error.message : "The action failed."); }
  };
  const target = frame?.locked ? "Selected frame is locked" : frame?.name ?? "Select a frame to apply these colours.";
  return (
    <section {...meta} aria-busy={live} className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-3 text-gray-200">
      <PanelControls.Provider value={{ canApply: ready && !!frame && !frame.locked, canAnswer: ready && !!answer, status, act }}><Suspense fallback={LOADING}><ChatRenderer program={program} live={live} /></Suspense></PanelControls.Provider>
      {program.startsWith("root = Palette(") && <p className="mt-2 text-xs text-muted-foreground" role="status">{status && status !== "Palette applied" ? status : target}</p>}
      {pin}
    </section>
  );
}
