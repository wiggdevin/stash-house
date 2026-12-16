"use client";

import { createContext } from "react";
import type { PanelHost, PanelIntent } from "./intents";

/**
 * The open canvas a chat panel acts on: its doc, the selected frame, (for an ad sheet's make) the canvas id, and
 * focusNodes (select and reveal canvas nodes; a storyboard coverage flag's "Shot n" in chat).
 */
export const PanelCanvas = createContext<Pick<PanelHost, "doc" | "frameId"> & { canvasId?: string | null; focusNodes?: (ids: readonly string[]) => void }>({ doc: null, frameId: null, canvasId: null });
export const PanelAnswer = createContext<PanelHost["answer"]>(null);

export const PanelControls = createContext<{
  canApply: boolean;
  canAnswer: boolean;
  status: string;
  /** The Apply button's words. A pinned panel names its bound frame ("Apply to Spring ad"); unset = the library's own. */
  applyLabel?: string;
  /** The brief a pinned CampaignBriefForm kept in its panel state: its inputs start from it (audit 2026-12-15). */
  brief?: { objective: string; audience: string };
  act(intent: PanelIntent): void;
}>({ canApply: false, canAnswer: false, status: "", act() {} });
