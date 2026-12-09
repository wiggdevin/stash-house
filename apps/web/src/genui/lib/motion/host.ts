"use client";
import type { FrameNode, MotionPreset, NativeNode } from "@stash/schema";
import { createContext } from "react";
import type { MotionIntentName } from "@/genui/intents";

/**
 * What the host (the motion maker panel, or a pinned MotionAudition) gives the motion parts. The parts only draw and
 * ask; every write is one intent through `act` (origin local-user).
 */
export interface MotionHost {
  frame: FrameNode;
  /** The frame's nodes, in z order. */
  kids: readonly NativeNode[];
  /** The nodes a preset goes on (the selection, else every non-background node). */
  targets: readonly NativeNode[];
  /** The preset the person last applied here (pinned panel state), if any. */
  chosen: MotionPreset | null;
  /** A chat turn (3z BLOCK 4): the previews play, nothing applies; pinning is how a preset is applied. */
  readOnly?: boolean;
  act(name: MotionIntentName, payload: Record<string, unknown>): void;
}

export const MotionContext = createContext<MotionHost | null>(null);
