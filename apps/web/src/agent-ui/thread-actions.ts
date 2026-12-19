"use client";
import { scopeKey, type AgentScope, type Conversation } from "@stash/schema";

export interface DockThreadActions {
  open: (c: Conversation) => Promise<"opened" | "failed" | "stale">;
  newChat: () => void;
  remove: (id: string) => Promise<boolean>;
}

const docks = new Map<string, DockThreadActions>();
export function registerDockThreadActions(scope: AgentScope, actions: DockThreadActions): () => void {
  const key = scopeKey(scope);
  docks.set(key, actions);
  return () => { if (docks.get(key) === actions) docks.delete(key); };
}
export const dockThreadActions = (scope: AgentScope): DockThreadActions | null => docks.get(scopeKey(scope)) ?? null;
