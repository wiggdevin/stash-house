"use client";
import { listLivePanels } from "@stash/doc";
import type { LivePanelNode } from "@stash/schema";
import type * as Y from "yjs";
import { pinGeneratedPanel, type PinPanelInput } from "./pin";

interface LivePanelQa {
  pin(panel: PinPanelInput, fromSelector?: string): Promise<{ ok: boolean; id?: string; motion?: string; message?: string }>;
  list(): LivePanelNode[];
}
declare global { interface Window { __stashLivePanels?: LivePanelQa; } }

export function installLivePanelQa(doc: Y.Doc): () => void {
  let on = false;
  try { on = typeof window !== "undefined" && (new URL(window.location.href).searchParams.get("qa") === "2a" || window.localStorage.getItem("stash.qa") === "2a"); } catch {}
  if (!on) return () => {};
  const api: LivePanelQa = {
    async pin(panel, fromSelector) {
      const r = pinGeneratedPanel(panel, fromSelector ? document.querySelector(fromSelector) : null);
      return r.ok ? { ok: true, id: r.id, motion: await r.motion } : { ok: false, message: r.message };
    },
    list: () => listLivePanels(doc),
  };
  window.__stashLivePanels = api;
  return () => { if (window.__stashLivePanels === api) delete window.__stashLivePanels; };
}
