/** Root layout. Owner: integrator. Item detail opens as a modal through the @modal slot (owner: A). */
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { Providers } from "./providers";
import { pageStoreScope } from "@/lib/auth/page-context";
import { readAuthConfig, runtimeCanvasSyncPolicy } from "@/lib/auth/config";
import { readTelemetryConfig } from "@/lib/telemetry/config";
import { Telemetry } from "@/lib/telemetry/Telemetry";

export const metadata: Metadata = {
  title: { default: "Stash House", template: "%s · Stash House" },
  description: "A local inspiration library for design kits, fonts, motion, recipes, prompts and more.",
  other: { "design-source": "Stash House (docs/design/DESIGN.md)" },
};

export const viewport: Viewport = { themeColor: "#0e0e0e", colorScheme: "dark" };

export default async function RootLayout({ children, modal }: { children: ReactNode; modal: ReactNode }) {
  const cfg = readAuthConfig();
  const workspaceId = cfg.mode === "google" ? (await pageStoreScope()).workspaceId : null;
  const syncPolicy = runtimeCanvasSyncPolicy(cfg);
  // Usage telemetry (N7): read per request, off unless both env values are set. In Google mode only a workspace
  // page reports, through its scoped ingest path (the proxy refuses an unscoped POST).
  const telemetry = readTelemetryConfig();
  const ingest = cfg.mode !== "google" ? "/ingest" : workspaceId ? `/w/${workspaceId}/ingest` : null;
  const privateOrigins = [syncPolicy?.remoteOrigin, syncPolicy?.remoteSyncHost && "https://" + syncPolicy.remoteSyncHost].filter((o): o is string => !!o);
  return (
    <html lang="en" className="theme-dark" data-stash-canvas-sync={syncPolicy === undefined ? undefined : JSON.stringify(syncPolicy)}>
      <body>
        <Providers key={workspaceId} workspaceId={workspaceId}>
          {children}
          {modal}
        </Providers>
        {telemetry && ingest ? <Telemetry token={telemetry.key} apiHost={ingest} privateOrigins={privateOrigins} /> : null}
      </body>
    </html>
  );
}
