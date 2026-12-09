"use client";

import type { AdLayout } from "@stash/maker/ad";
import type { AdTemplateId } from "@stash/schema";
import { createContext } from "react";

export type AdSheetTile =
  | { status: "loading" }
  | { status: "ready"; layout: AdLayout }
  | { status: "error"; message: string };

/**
 * What the host (the ad maker panel) gives the contact sheet. The sheet only draws and asks; the host owns the target
 * frame, the previews and the one apply path (`useAd().compose`, origin local-user).
 */
export interface AdSheetHost {
  /** The frame the sheet was made for (its name is shown as the target chip). Null when that frame is gone. */
  target: { name: string; width: number; height: number } | null;
  tiles: ReadonlyMap<AdTemplateId, AdSheetTile>;
  /** Why Apply is off (another frame selected, target gone or locked); null when it can apply. */
  blocked: string | null;
  busy: AdTemplateId | null;
  applied: AdTemplateId | null;
  status: string;
  apply(templateId: AdTemplateId): void;
}

export const AdSheetContext = createContext<AdSheetHost>({
  target: null,
  tiles: new Map(),
  blocked: "Nothing to apply.",
  busy: null,
  applied: null,
  status: "",
  apply() {},
});
