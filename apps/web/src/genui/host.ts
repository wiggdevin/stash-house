"use client";
import { createContext } from "react";
import type { PanelHost, PanelIntent } from "./intents";

export const PanelCanvas = createContext<Pick<PanelHost, "doc" | "frameId"> & { canvasId?: string | null; focusNodes?: (ids: readonly string[]) => void }>({ doc: null, frameId: null, canvasId: null });
export const PanelAnswer = createContext<PanelHost["answer"]>(null);

export const PanelControls = createContext<{
  canApply: boolean;
  canAnswer: boolean;
  status: string;
  applyLabel?: string;
  brief?: { objective: string; audience: string };
  act(intent: PanelIntent): void;
}>({ canApply: false, canAnswer: false, status: "", act() {} });
