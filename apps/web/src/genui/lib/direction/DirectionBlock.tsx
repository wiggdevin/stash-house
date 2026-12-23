"use client";
import { Surface } from "@/ui";
import { getFrame } from "@stash/doc";
import { PanelBoundary } from "@/genui/PanelBoundary";
import { lazy, Suspense, useContext, useRef, useState, type ReactNode } from "react";
import { PanelCanvas, PanelControls } from "../../host";
import { dispatchIntent, type PanelIntent } from "../../intents";
import { directionLibraryId, directionProgram, directionVersion } from "./source";

type Library = typeof import("./library");
let rendererLoad: Promise<Library> | null = null, loadedRenderer: Library["default"] | null = null;
export function preloadDirectionRenderer(): Promise<Library> {
  return (rendererLoad ??= import("./library").then((m) => ((loadedRenderer = m.default), m), (e: unknown) => { rendererLoad = null; throw e; }));
}
const LazyDirectionRenderer = lazy(preloadDirectionRenderer);

export function DirectionBlock({ source, children }: { source: string; children?: ReactNode }) {
  const Renderer = loadedRenderer ?? LazyDirectionRenderer, canvas = useContext(PanelCanvas), applied = useRef(false), [status, setStatus] = useState("");
  const program = directionProgram(source, false), frame = canvas.doc && canvas.frameId ? getFrame(canvas.doc, canvas.frameId) : null;
  const meta = { "data-testid": "agent-generated-block", "data-library": directionLibraryId, "data-version": directionVersion };
  if (!program) return <p {...meta} className="text-xs text-muted-foreground">Direction unavailable.</p>;
  const act = (intent: PanelIntent) => {
    if (applied.current) return;
    applied.current = true;
    try { setStatus(dispatchIntent(intent, { ...canvas, answer: null })); }
    catch (error) { applied.current = false; setStatus(error instanceof Error ? error.message : "The action failed."); }
  };
  const target = frame?.locked ? "Selected frame is locked" : frame ? `Applies to ${frame.name}` : "Select a frame to apply these colours.";
  return (
    <Surface {...meta} variant="raised" className="grid gap-stack p-stack">
      <PanelControls.Provider value={{ canApply: !applied.current && !!frame && !frame.locked, canAnswer: false, status, act }}>
        <PanelBoundary library={directionLibraryId} resetKey={source}>
          <Suspense fallback={<p className="text-xs text-muted-foreground">Preparing direction…</p>}><Renderer program={program} /></Suspense>
        </PanelBoundary>
      </PanelControls.Provider>
      <p data-testid="direction-target" className="mt-2 text-xs text-muted-foreground" role="status">{status && status !== "Palette applied" ? status : target}</p>
      {children}
    </Surface>
  );
}
