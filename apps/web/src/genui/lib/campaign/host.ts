"use client";
import { createContext } from "react";
import type { CampaignIntentName } from "@/genui/intents";
import type { CampaignState, CampaignTemplate } from "./source";

export type CampaignChoice = { value: string; label: string };
export type CampaignStatus = { tone: "ok" | "error"; text: string; seq: number };
export type CampaignFrameRow = { index: number; label: string; gone: boolean; locked: boolean; template: CampaignTemplate };

export interface CampaignHost {
  state: CampaignState;
  rows: CampaignFrameRow[];
  chip: string;
  updateLabel: string;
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
