"use client";

import { createContext } from "react";
import type { CampaignIntentName } from "@/genui/intents";
import type { CampaignState, CampaignTemplate } from "./source";

export type CampaignChoice = { value: string; label: string };
export type CampaignFrameRow = { index: number; label: string; gone: boolean; locked: boolean; template: CampaignTemplate };
export type CampaignStatus = { tone: "ok" | "error"; text: string; seq: number };

/**
 * What the host (the pinned live panel, maker/campaign) gives the CampaignBrief panel. The panel only draws and asks;
 * the host owns the doc, the targets fixed at pin time, and every write (one intent each, origin local-user).
 */
export interface CampaignHost {
  state: CampaignState;
  rows: CampaignFrameRow[];
  /** "2 ads", "1 ad · 1 ad is gone". */
  chip: string;
  /** "Update 2 ads". */
  updateLabel: string;
  /** Why nothing can be changed (panel locked, every ad gone); null when it can. */
  blocked: string | null;
  canUpdate: boolean;
  warnings: string[];
  backgrounds: CampaignChoice[];
  components: CampaignChoice[];
  colours: CampaignChoice[];
  fonts: CampaignChoice[];
  busy: boolean;
  status: CampaignStatus | null;
  act(name: CampaignIntentName, payload: Record<string, unknown>): void;
}

export const CampaignContext = createContext<CampaignHost | null>(null);
