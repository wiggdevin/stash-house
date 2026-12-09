"use client";
/** App-wide client providers. Owner: integrator. Builders add nothing here; ask the integrator. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import { useState, type ReactNode } from "react";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";
import { Toaster } from "@/library/Toast";

export function Providers({ children, workspaceId = null }: { children: ReactNode; workspaceId?: string | null }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, refetchOnWindowFocus: false } } }),
  );
  return (
    // Reduced motion follows the OS setting for every Motion animation (roadmap 2026-12-08 wave 0; DESIGN.md "Motion").
    <MotionConfig reducedMotion="user">
      <QueryClientProvider client={client}>
        <WorkspacePathContext.Provider value={workspaceId}>
          {children}
          <Toaster />
        </WorkspacePathContext.Provider>
      </QueryClientProvider>
    </MotionConfig>
  );
}
