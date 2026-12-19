"use client";
import type { AdLayout } from "@stash/maker/ad";
import type { AdTemplateId } from "@stash/schema";
import { createContext } from "react";

export type AdSheetTile = { status: "loading" } | { status: "ready"; layout: AdLayout } | { status: "error"; message: string };

export interface AdSheetHost {
  target: { name: string; width: number; height: number } | null;
  tiles: ReadonlyMap<AdTemplateId, AdSheetTile>;
  blocked: string | null;
  busy: AdTemplateId | null;
  applied: AdTemplateId | null;
  status: string;
  apply(templateId: AdTemplateId): void;
}

export const AdSheetContext = createContext<AdSheetHost>({
  target: null, tiles: new Map(), blocked: "Nothing to apply.", busy: null, applied: null, status: "", apply() {},
});
