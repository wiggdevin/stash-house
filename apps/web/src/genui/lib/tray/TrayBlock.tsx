"use client";
/**
 * The host of a `tray` v1 panel: the tray library's counterpart of GeneratedBlock (as DirectionBlock is for
 * `direction`). Only the checked program `root = ArrivalTray()` renders; anything else shows one muted line.
 */
import { lazy, Suspense } from "react";
import { PanelBoundary } from "@/genui/PanelBoundary";
import { trayLibraryId, trayProgram, trayVersion } from "./source";

const TrayRenderer = lazy(() => import("./library"));
const loading = <p className="text-xs text-muted-foreground">Preparing recent saves…</p>;

export function TrayBlock({ source, live = false }: { source: string; live?: boolean }) {
  const program = trayProgram(source, live);
  const metadata = { "data-testid": "agent-generated-block", "data-library": trayLibraryId, "data-version": trayVersion };
  if (!program) return <p {...metadata} className="text-xs text-muted-foreground">{live ? "Preparing recent saves…" : "Recent saves unavailable."}</p>;
  return (
    <div {...metadata}>
      <PanelBoundary library={trayLibraryId} resetKey={source}>
        <Suspense fallback={loading}>
          <TrayRenderer program={program} />
        </Suspense>
      </PanelBoundary>
    </div>
  );
}
