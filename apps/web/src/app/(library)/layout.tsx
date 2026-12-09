/** Library segment (owner: A): installs window.stash.library for every library route. Mounts the agent dock (Agent-B). */
import type { ReactNode } from "react";
import {pageAgentCapabilities} from "@/lib/auth/page-context";
import {AgentCapabilityProvider} from "@/agent-ui/capabilities";
import { LibraryAgentDock } from "@/agent-ui/LibraryAgentDock";
import { StashAgent } from "@/library/StashAgent";

export default async function LibraryLayout({ children }: { children: ReactNode }) {
  const capabilities=await pageAgentCapabilities();
  return (
    <AgentCapabilityProvider capabilities={capabilities} key={capabilities.authorityKey??"open"}>
      <StashAgent />
      {children}
      {capabilities.agent?<LibraryAgentDock />:null}
    </AgentCapabilityProvider>
  );
}
