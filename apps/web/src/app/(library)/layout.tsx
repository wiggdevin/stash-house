/** Library segment (owner: A): installs window.stash.library for every library route. Mounts the agent dock (Agent-B). */
import type { ReactNode } from "react";
import { LibraryAgentDock } from "@/agent-ui/LibraryAgentDock";
import { StashAgent } from "@/library/StashAgent";

export default function LibraryLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <StashAgent />
      {children}
      <LibraryAgentDock />
    </>
  );
}
