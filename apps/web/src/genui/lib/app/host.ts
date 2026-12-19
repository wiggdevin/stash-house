"use client";
import type { FrameNode, NativeNode } from "@stash/schema";
import { createContext } from "react";

export interface AppFlowHost {
  screens: readonly FrameNode[];
  kids: ReadonlyMap<string, NativeNode[]>;
  links: ReadonlyMap<string, number>;
  targets?: ReadonlyMap<string, readonly string[]>;
  current: string;
  empty?: string;
  onFocus?: (frameId: string) => void;
}

export const AppFlowContext = createContext<AppFlowHost | null>(null);
