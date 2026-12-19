import { AgentContextSchema, type AgentContext } from "@stash/schema";
import { useSyncExternalStore } from "react";

export type SiteSelectionContext = NonNullable<AgentContext["siteSelection"]>;
export type SelectionSurface = { surface: "canvas" | "panel"; canvasId: string | null; frameId: string | null };
export type SelectionOwner = SelectionSurface & { makeId: string; page: string; rev: number };
export type SelectionWhere = { section: string | null; shared: "header" | "footer" | null };
export type SelectionEntry = { selection: SiteSelectionContext; owner: SelectionOwner; seq: number; where: SelectionWhere | null };

const Schema = AgentContextSchema.shape.siteSelection.unwrap();
let current: SelectionEntry | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export const getSiteSelection = (): SiteSelectionContext | null => current?.selection ?? null;
export const getSiteSelectionEntry = (): SelectionEntry | null => current;
export const useSiteSelectionEntry = (): SelectionEntry | null => useSyncExternalStore(subscribe, getSiteSelectionEntry, () => null);

export function setSiteSelection(next: SiteSelectionContext | null, surface?: SelectionSurface, where?: SelectionWhere): void {
  const parsed = next && surface ? Schema.safeParse({ ...next, text: next.text.slice(0, 500) }) : null;
  const prev = current;
  current = parsed?.success && surface
    ? { selection: parsed.data, owner: { ...surface, makeId: parsed.data.makeId, page: parsed.data.page, rev: parsed.data.rev }, seq: ++seq, where: where ?? null }
    : null;
  if (prev !== current) notify();
}

export function clearSiteSelection(entrySeq: number): void {
  if (!current || current.seq !== entrySeq) return;
  current = null; notify();
}
