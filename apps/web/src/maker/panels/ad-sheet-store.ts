/**
 * The ad contact sheet made on each canvas (slice 2B), newest wins. It lives outside the ad panel, which is keyed by
 * frame, so a sheet made for frame A is still there (and shows as not applicable) after the selection moves to frame
 * B. In memory only: a sheet is a proposal, not canvas content.
 */
import type { AdTemplateId } from "@stash/schema";
import { useSyncExternalStore } from "react";
import type { AdInputs } from "../brand/use-ad";

export type SheetProposal = {
  /** Increases with every sheet, so a late preview or apply for an older sheet is dropped. */
  seq: number;
  libraryId: string;
  version: number;
  source: string;
  /** Bound by the host when the sheet is made; never read from the source. */
  frameId: string;
  frameName: string;
  /** The panel's picks, colours and font when the sheet was made; previews and apply both use them. */
  inputs: AdInputs;
  applied: AdTemplateId | null;
};

const sheets = new Map<string, SheetProposal>();
const listeners = new Map<string, Set<() => void>>();
let seq = 0;

const emit = (canvasId: string) => listeners.get(canvasId)?.forEach((fn) => fn());

export function getSheet(canvasId: string): SheetProposal | null {
  return sheets.get(canvasId) ?? null;
}

export function proposeSheet(canvasId: string, sheet: Omit<SheetProposal, "seq" | "applied">): SheetProposal {
  const next = { ...sheet, inputs: { ...sheet.inputs, componentItemIds: [...sheet.inputs.componentItemIds] }, seq: ++seq, applied: null };
  sheets.set(canvasId, next);
  emit(canvasId);
  return next;
}

/** Records the applied layout on the sheet it was applied from (ignored when a newer sheet replaced it). */
export function markApplied(canvasId: string, sheetSeq: number, templateId: AdTemplateId): void {
  const cur = sheets.get(canvasId);
  if (!cur || cur.seq !== sheetSeq) return;
  sheets.set(canvasId, { ...cur, applied: templateId });
  emit(canvasId);
}

export function clearSheet(canvasId: string): void {
  if (sheets.delete(canvasId)) emit(canvasId);
}

export function useSheet(canvasId: string): SheetProposal | null {
  return useSyncExternalStore(
    (fn) => {
      const set = listeners.get(canvasId) ?? new Set();
      set.add(fn);
      listeners.set(canvasId, set);
      return () => set.delete(fn);
    },
    () => getSheet(canvasId),
    () => null,
  );
}
