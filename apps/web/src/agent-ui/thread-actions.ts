"use client";
import { scopeKey, type AgentScope, type Conversation } from "@stash/schema";

/** `newChat` is the user's: it opens the dock and focuses the box. `startFresh` is the agent's: neither. */
export interface DockThreadActions { open: (c: Conversation) => Promise<"opened" | "failed" | "stale">; newChat: () => void; startFresh: () => void; remove: (id: string) => Promise<boolean>; }
const docks = new Map<string, DockThreadActions>();
export const registerDockThreadActions = (scope: AgentScope, actions: DockThreadActions) => { const key = scopeKey(scope); docks.set(key, actions); return () => { if (docks.get(key) === actions) docks.delete(key); }; };
export const dockThreadActions = (scope: AgentScope) => docks.get(scopeKey(scope)) ?? null;
