"use client";

import type { NativeNode } from "@stash/schema";
import { createContext } from "react";
import type { StoryboardIntentName } from "@/genui/intents";
import type { CoverageFlag } from "@/maker/storyboard/coverage";
import type { Shot } from "@/maker/storyboard/model";

/** One canvas pick as the still picker shows it. `why` says why it cannot be a still (no image, remote media). */
export type StillChoice = { itemId: string; part: string | null; title: string; thumb: string | null; why: string | null };
export type StoryboardStatus = { tone: "ok" | "error"; text: string; seq: number };

/**
 * What the host (maker/storyboard/PanelHost: the chat block or the pinned live panel) gives a storyboard panel. The
 * panel only draws and asks; the host owns the doc, the board the source names and every write (one intent each,
 * origin local-user, so one Cmd+Z).
 */
export interface StoryboardHost {
  /** The board the panel's frames belong to, live. Null when there is no canvas or its frames are gone (`missing` says which). */
  board: { makeId: string; shots: Shot[]; kids: ReadonlyMap<string, NativeNode[]> } | null;
  missing: string | null;
  /** Shot ids of `board` the panel's source names (a strip or coverage panel shows the whole board). */
  named: string[];
  flags: CoverageFlag[];
  picks: StillChoice[];
  /** Picks whose library items are still loading: the picker says "Loading your picks…", not "No images selected". */
  picksLoading?: boolean;
  /** Why `canAnswer` is false, in words the panel shows beside its disabled send button (3z WARN 10). */
  answerWhy?: string | null;
  /** False while a reply runs (BeatSheet cannot send) or with no chat to send to. */
  canAnswer: boolean;
  busy: boolean;
  status: StoryboardStatus | null;
  act(name: StoryboardIntentName, payload: Record<string, unknown>): void;
}

export const StoryboardContext = createContext<StoryboardHost | null>(null);
