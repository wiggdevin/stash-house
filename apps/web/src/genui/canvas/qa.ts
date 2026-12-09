"use client";
/**
 * Temporary local call path for the 2A browser check, until the integrator wires PinToCanvasButton into the chat
 * block (2G owns that file). Off unless the page URL has `?qa=2a` or localStorage `stash.qa` is "2a", so the
 * production build is the build under test. `window.__stashLivePanels.pin(panel, fromSelector?)` does exactly what
 * the button does.
 */
import { listLivePanels } from "@stash/doc";
import type { LivePanelNode } from "@stash/schema";
import type * as Y from "yjs";
import { pinGeneratedPanel, type PinPanelInput } from "./pin";

export interface LivePanelQa {
  pin(panel: PinPanelInput, fromSelector?: string): Promise<{ ok: boolean; id?: string; motion?: string; message?: string }>;
  list(): LivePanelNode[];
}

declare global {
  interface Window {
    __stashLivePanels?: LivePanelQa;
  }
}

export function livePanelQaOn(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return new URL(window.location.href).searchParams.get("qa") === "2a" || window.localStorage.getItem("stash.qa") === "2a";
  } catch {
    return false;
  }
}

export function installLivePanelQa(doc: Y.Doc): () => void {
  if (!livePanelQaOn()) return () => {};
  const api: LivePanelQa = {
    async pin(panel, fromSelector) {
      const from = fromSelector ? document.querySelector(fromSelector) : null;
      const r = pinGeneratedPanel(panel, from);
      if (!r.ok) return { ok: false, message: r.message };
      return { ok: true, id: r.id, motion: await r.motion };
    },
    list: () => listLivePanels(doc),
  };
  window.__stashLivePanels = api;
  return () => {
    if (window.__stashLivePanels === api) delete window.__stashLivePanels;
  };
}
