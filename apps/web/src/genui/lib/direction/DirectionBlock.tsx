"use client";
/**
 * The host of a `direction` v1 panel: the direction library's counterpart of GeneratedBlock (same PanelControls,
 * PanelCanvas and intent table), so a direction behaves like every generated panel. Apply needs a selected, unlocked
 * frame on the canvas (PanelCanvas); a click is one `local-user` doc op, and a second click does nothing.
 * An unreadable source shows one muted line.
 */
import { getFrame } from "@stash/doc";
import { PanelBoundary } from "@/genui/PanelBoundary";
import { lazy, Suspense, useContext, useRef, useState, type ReactNode } from "react";
import { PanelCanvas, PanelControls } from "../../host";
import { dispatchIntent, type PanelIntent } from "../../intents";
import { directionLibraryId, directionProgram, directionVersion } from "./source";

type Library = typeof import("./library");
let rendererLoad: Promise<Library> | null = null;
/** The renderer once its chunk is in: rendered directly, because lazy() still suspends (~300ms fallback) on a loaded chunk. */
let loadedRenderer: Library["default"] | null = null;
/**
 * Start loading the Direction renderer (once). GetDirection waits for it with its request, so the card opens at its
 * full height instead of growing from "Preparing direction…" mid-entrance (review design/2y WARN 9).
 */
export function preloadDirectionRenderer(): Promise<Library> {
  rendererLoad ??= import("./library").then(
    (m) => {
      loadedRenderer = m.default;
      return m;
    },
    (e: unknown) => {
      rendererLoad = null;
      throw e;
    },
  );
  return rendererLoad;
}
const LazyDirectionRenderer = lazy(preloadDirectionRenderer);
const loading = <p className="text-xs text-muted-foreground">Preparing direction…</p>;

/** `children` sit at the end of the block (the chat puts "Pin to canvas" there; slice 2x). */
export function DirectionBlock({ source, children }: { source: string; children?: ReactNode }) {
  const Renderer = loadedRenderer ?? LazyDirectionRenderer;
  const canvas = useContext(PanelCanvas);
  const applied = useRef(false);
  const [status, setStatus] = useState("");
  const program = directionProgram(source, false);
  const frame = canvas.doc && canvas.frameId ? getFrame(canvas.doc, canvas.frameId) : null;
  const metadata = { "data-testid": "agent-generated-block", "data-library": directionLibraryId, "data-version": directionVersion };

  if (!program) return <p {...metadata} className="text-xs text-muted-foreground">Direction unavailable.</p>;

  const act = (intent: PanelIntent) => {
    if (applied.current) return;
    applied.current = true;
    try {
      setStatus(dispatchIntent(intent, { ...canvas, answer: null }));
    } catch (error) {
      applied.current = false;
      setStatus(error instanceof Error ? error.message : "The action failed.");
    }
  };
  const controls = { canApply: !applied.current && !!frame && !frame.locked, canAnswer: false, status, act };
  const target = frame?.locked ? "Selected frame is locked" : frame ? `Applies to ${frame.name}` : "Select a frame to apply these colours.";
  return (
    <section {...metadata} className="text-gray-200">
      <PanelControls.Provider value={controls}>
        <PanelBoundary library={directionLibraryId} resetKey={source}>
          <Suspense fallback={loading}>
            <Renderer program={program} />
          </Suspense>
        </PanelBoundary>
      </PanelControls.Provider>
      <p data-testid="direction-target" className="mt-2 text-xs text-muted-foreground" role="status">
        {status && status !== "Palette applied" ? status : target}
      </p>
      {children}
    </section>
  );
}
