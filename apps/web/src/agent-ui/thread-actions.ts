/**
 * The dock's own thread actions, for a surface outside the dock (the canvas sidebar's Chats tab, W2-4a fix 1, B1).
 * The mounted dock of a scope registers them; a caller gets the same path as the dock's History list: thread view,
 * notice, a waiting send cancelled, composer focus. With no dock mounted, a caller falls back to the store.
 */
import { scopeKey, type AgentScope, type Conversation } from "@stash/schema";

export interface DockThreadActions {
  /** Open a thread and show it in the dock. */
  open: (c: Conversation) => Promise<"opened" | "failed" | "stale">;
  /** The dock's New chat, and the dock opens on it. */
  newChat: () => void;
  /** Delete a thread as the dock's History does. True when the server removed it. */
  remove: (id: string) => Promise<boolean>;
}

const docks = new Map<string, DockThreadActions>();

/** Register the dock's actions for a scope; the returned function removes them (only if still the same). */
export function registerDockThreadActions(scope: AgentScope, actions: DockThreadActions): () => void {
  const key = scopeKey(scope);
  docks.set(key, actions);
  return () => {
    if (docks.get(key) === actions) docks.delete(key);
  };
}

export function dockThreadActions(scope: AgentScope): DockThreadActions | null {
  return docks.get(scopeKey(scope)) ?? null;
}
