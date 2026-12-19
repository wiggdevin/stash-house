"use client";
import type { FrameNode, MotionPreset, NativeNode } from "@stash/schema";
import { createContext } from "react";
import type { MotionIntentName } from "@/genui/intents";

export interface MotionHost {
  frame: FrameNode;
  kids: readonly NativeNode[];
  targets: readonly NativeNode[];
  chosen: MotionPreset | null;
  readOnly?: boolean;
  act(name: MotionIntentName, payload: Record<string, unknown>): void;
}

export const MotionContext = createContext<MotionHost | null>(null);
