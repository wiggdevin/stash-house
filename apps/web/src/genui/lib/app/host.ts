"use client";
import type { FrameNode, NativeNode } from "@stash/schema";
import { createContext } from "react";

/**
 * What a host (a pinned FlowMap on the canvas, or the chat block with a canvas open) gives the FlowMap component: the
 * flow's screens read from the doc. Without a host the component shows the title and screen count only.
 */
export interface AppFlowHost {
  screens: readonly FrameNode[];
  kids: ReadonlyMap<string, NativeNode[]>;
  links: ReadonlyMap<string, number>;
  /** Each screen's link destinations (screen ids, once each, in flow order): the map names them under the tile (3z WARN 5). */
  targets?: ReadonlyMap<string, readonly string[]>;
  /** The screen ringed as current (the first named one). */
  current: string;
  /** Said instead of "no longer on this canvas" when the named screen is there but has no flow (no make) yet. */
  empty?: string;
  /** Selects and fits a screen on the canvas (CanvasHost focusNodes); absent only with no canvas to focus. */
  onFocus?: (frameId: string) => void;
}

export const AppFlowContext = createContext<AppFlowHost | null>(null);
