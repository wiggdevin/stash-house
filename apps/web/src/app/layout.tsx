/** Root layout. Owner: integrator. Item detail opens as a modal through the @modal slot (owner: A). */
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { Providers } from "./providers";
import { AgentCapabilityProvider, type AgentCapabilities } from "@/agent-ui/capabilities";
import { GlobalAgentDock, WorkspaceAgentProvider } from "@/agent-ui/GlobalAgentDock";
import { pageAgentCapabilities, pageStoreScope } from "@/lib/auth/page-context";
import { readAuthConfig, runtimeCanvasSyncPolicy } from "@/lib/auth/config";
import { readTelemetryConfig } from "@/lib/telemetry/config";
import { Telemetry } from "@/lib/telemetry/Telemetry";
import { StashAgent } from "@/library/StashAgent";
import { MediaVersionProvider } from "@/lib/preview-img";
import { libraryMediaVersion } from "@/library/server/media-version";

export const metadata: Metadata = {
  title: { default: "Stash House", template: "%s · Stash House" },
  description: "A local inspiration library for design kits, fonts, motion, recipes, prompts and more.",
  other: { "design-source": "Stash House (architecture/design-tokens.md)" },
};

export const viewport: Viewport = { themeColor: "#0e0e0e", colorScheme: "dark" };

export default async function RootLayout({ children, modal }: { children: ReactNode; modal: ReactNode }) {
  const cfg = readAuthConfig();
  const scope = cfg.mode === "google" ? await pageStoreScope() : undefined;
  const workspaceId = scope ? scope.workspaceId : null;
  let capabilities: AgentCapabilities;
  try {
    capabilities = await pageAgentCapabilities(scope);
  } catch {
    capabilities = cfg.mode === "open"
      ? { agent: true, generation: true, authorityKey: null }
      : { agent: false, generation: false, authorityKey: null };
  }
  const syncPolicy = runtimeCanvasSyncPolicy(cfg);
  // Usage telemetry (N7): read per request, off unless both env values are set. In Google mode only a workspace
  // page reports, through its scoped ingest path (the proxy refuses an unscoped POST).
  const telemetry = readTelemetryConfig();
  const ingest = cfg.mode !== "google" ? "/ingest" : workspaceId ? `/w/${workspaceId}/ingest` : null;
  const privateOrigins = [syncPolicy?.remoteOrigin, syncPolicy?.remoteSyncHost && "https://" + syncPolicy.remoteSyncHost].filter((o): o is string => !!o);
  return (
    <html lang="en" className="theme-dark" data-stash-canvas-sync={syncPolicy === undefined ? undefined : JSON.stringify(syncPolicy)}>
      <body>
        <MediaVersionProvider value={libraryMediaVersion()?.token ?? null}>
        <Providers key={workspaceId} workspaceId={workspaceId}>
          <AgentCapabilityProvider initial={capabilities} key={capabilities.authorityKey ?? "open"}>
            <WorkspaceAgentProvider>
              <StashAgent />
              {children}
              {modal}
              {capabilities.agent && <GlobalAgentDock />}
            </WorkspaceAgentProvider>
          </AgentCapabilityProvider>
        </Providers>
        </MediaVersionProvider>
        {telemetry && ingest ? <Telemetry token={telemetry.key} apiHost={ingest} privateOrigins={privateOrigins} /> : null}
      </body>
    </html>
  );
}
