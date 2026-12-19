"use client";
import type { NativeNode } from "@stash/schema";
import { createContext } from "react";
import type { StoryboardIntentName } from "@/genui/intents";
import type { CoverageFlag } from "@/maker/storyboard/coverage";
import type { Shot } from "@/maker/storyboard/model";

export type StillChoice = { itemId: string; part: string | null; title: string; thumb: string | null; why: string | null };
export type StoryboardStatus = { tone: "ok" | "error"; text: string; seq: number };

export interface StoryboardHost {
  board: { makeId: string; shots: Shot[]; kids: ReadonlyMap<string, NativeNode[]> } | null;
  missing: string | null;
  named: string[];
  flags: CoverageFlag[];
  picks: StillChoice[];
  picksLoading?: boolean;
  answerWhy?: string | null;
  canAnswer: boolean;
  busy: boolean;
  status: StoryboardStatus | null;
  act(name: StoryboardIntentName, payload: Record<string, unknown>): void;
}

export const StoryboardContext = createContext<StoryboardHost | null>(null);
