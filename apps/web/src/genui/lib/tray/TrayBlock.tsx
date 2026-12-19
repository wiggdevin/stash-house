"use client";
import { lazy, Suspense } from "react";
import { PanelBoundary } from "@/genui/PanelBoundary";
import { trayLibraryId, trayProgram, trayVersion } from "./source";

const TrayRenderer = lazy(() => import("./library"));
export function TrayBlock({ source, live = false }: { source: string; live?: boolean }) {
  const program = trayProgram(source, live), meta = { "data-testid": "agent-generated-block", "data-library": trayLibraryId, "data-version": trayVersion };
  if (!program) return <p {...meta} className="text-xs text-muted-foreground">{live ? "Preparing recent saves…" : "Recent saves unavailable."}</p>;
  return <div {...meta}><PanelBoundary library={trayLibraryId} resetKey={source}><Suspense fallback={<p className="text-xs text-muted-foreground">Preparing recent saves…</p>}><TrayRenderer program={program} /></Suspense></PanelBoundary></div>;
}
