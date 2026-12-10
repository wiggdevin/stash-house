/** Root layout. Owner: integrator. Item detail opens as a modal through the @modal slot (owner: A). */
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { Providers } from "./providers";
import { pageStoreScope } from "@/lib/auth/page-context";
import { readAuthConfig, runtimeCanvasSyncPolicy } from "@/lib/auth/config";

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
  return (
    <html lang="en" className="theme-dark" data-stash-canvas-sync={syncPolicy === undefined ? undefined : JSON.stringify(syncPolicy)}>
      <body>
        <Providers key={workspaceId} workspaceId={workspaceId}>
          {children}
          {modal}
        </Providers>
      </body>
    </html>
  );
}
