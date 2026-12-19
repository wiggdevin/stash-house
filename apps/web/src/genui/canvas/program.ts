import type { LivePanelNode } from "@stash/schema";
import { panelProgram, type PanelLibrary } from "../lib/chat/source";

type PanelRef = Pick<LivePanelNode, "libraryId" | "version" | "source">;
export const livePanelGate = (p: PanelRef): { library: PanelLibrary; program: string } | null => panelProgram(p, false);
export const livePanelProgram = (p: PanelRef): string | null => livePanelGate(p)?.program ?? null;

export function livePanelTitle(p: PanelRef): string | null {
  const m = livePanelProgram(p)?.match(/^root = \w+\(("(?:[^"\\]|\\.)*")/);
  if (!m) return null;
  try { return JSON.parse(m[1]!) as string; } catch { return null; }
}
