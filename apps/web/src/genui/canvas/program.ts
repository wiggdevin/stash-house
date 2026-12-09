/**
 * The checked program a pinned panel renders, read from the node alone (no request, no agent run: rehydrating a panel
 * makes zero tool calls). Only libraries this client knows render; anything else gets the one-line fallback.
 */
import type { LivePanelNode } from "@stash/schema";
import { panelProgram, type PanelLibrary } from "../lib/chat/source";

/** The checked library and program (chat, ad sheet, direction or campaign; slice 2x), or null for a source this client cannot draw. */
export function livePanelGate(p: Pick<LivePanelNode, "libraryId" | "version" | "source">): { library: PanelLibrary; program: string } | null {
  return panelProgram(p, false);
}

export function livePanelProgram(p: Pick<LivePanelNode, "libraryId" | "version" | "source">): string | null {
  return livePanelGate(p)?.program ?? null;
}

/** The panel's title as its component wrote it ("Made by the agent · {title}"), for the ghost and the node name. */
export function livePanelTitle(p: Pick<LivePanelNode, "libraryId" | "version" | "source">): string | null {
  const program = livePanelProgram(p);
  const m = program ? /^root = \w+\(("(?:[^"\\]|\\.)*")/.exec(program) : null;
  if (!m) return null;
  try {
    return JSON.parse(m[1]!) as string;
  } catch {
    return null;
  }
}
