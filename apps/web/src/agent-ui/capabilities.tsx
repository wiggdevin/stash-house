"use client";
import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";
import { resetAgentAuthority } from "./store";

export type AgentCapabilities = { agent: boolean; generation: boolean; authorityKey: string | null; openActorKey?: string };
const DEFAULT_CAPABILITIES: AgentCapabilities = { agent: true, generation: true, authorityKey: null };
const Capabilities = createContext<AgentCapabilities>(DEFAULT_CAPABILITIES);
export const useAgentCapabilities = () => useContext(Capabilities);
let currentAuthority: string | null = null;
export function AgentCapabilityProvider({ capabilities, initial, children }: { capabilities?: AgentCapabilities; initial?: AgentCapabilities; children: ReactNode }) {
  const value = capabilities ?? initial ?? DEFAULT_CAPABILITIES;
  useLayoutEffect(() => { if (currentAuthority !== value.authorityKey) { resetAgentAuthority(); currentAuthority = value.authorityKey; } }, [value.authorityKey]);
  return <Capabilities.Provider value={value}>{children}</Capabilities.Provider>;
}
