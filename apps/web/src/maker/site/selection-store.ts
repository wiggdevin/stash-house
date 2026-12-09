/**
 * The site element picked in a site preview, shared with the canvas agent layer, which sends it as
 * `context.siteSelection` so a chat message can edit that element (edit_site). One value per tab: a newer pick from
 * the panel (SiteEditor) or the canvas (Interact, S2b) replaces the older one.
 * The store keeps the owner with the selection (S2b, brief decision 11): the surface, canvas and frame it was picked
 * on, and its make, page and rev. Each stored selection gets a new sequence number, and `clearSiteSelection` takes the
 * number of the entry it means: it clears only that entry, so an unmount of the panel never clears a canvas pick, the
 * reverse, or a newer pick of the same surface. The owner stays local: only the schema's
 * `siteSelection` fields go to the chat.
 * S3b-2b decision 10: a canvas pick also keeps where it is (`where`): the key of the builder-marked section around it
 * and whether it is in the shared header or footer. Like the owner, it stays local (the frame bar's structural
 * actions read it); it never goes to the chat or the canvas document.
 */
import { AgentContextSchema, type AgentContext } from "@stash/schema";
import { useSyncExternalStore } from "react";

export type SiteSelectionContext = NonNullable<AgentContext["siteSelection"]>;
/** Where a selection was picked. canvasId and frameId are null for the workspace page's editor. */
export type SelectionSurface = { surface: "canvas" | "panel"; canvasId: string | null; frameId: string | null };
export type SelectionOwner = SelectionSurface & { makeId: string; page: string; rev: number };
/** Where a pick is on its page: the containing section's key (null: shared or unkeyed) and the shared part, if any. */
export type SelectionWhere = { section: string | null; shared: "header" | "footer" | null };
export type SelectionEntry = { selection: SiteSelectionContext; owner: SelectionOwner; seq: number; where: SelectionWhere | null };

const Schema = AgentContextSchema.shape.siteSelection.unwrap();
let current: SelectionEntry | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export function getSiteSelection(): SiteSelectionContext | null {
  return current?.selection ?? null;
}

export function getSiteSelectionEntry(): SelectionEntry | null {
  return current;
}

/** The current entry, for components that follow it (the panel drops its pick when the canvas makes a newer one). */
export function useSiteSelectionEntry(): SelectionEntry | null {
  return useSyncExternalStore(subscribe, getSiteSelectionEntry, () => null);
}

/** Stores a valid selection (text cut to the schema cap) with its owner; anything invalid, or null, clears it. */
export function setSiteSelection(next: SiteSelectionContext | null, surface?: SelectionSurface, where?: SelectionWhere): void {
  const parsed = next && surface ? Schema.safeParse({ ...next, text: next.text.slice(0, 500) }) : null;
  const prev = current;
  current =
    parsed?.success && surface
      ? {
          selection: parsed.data,
          owner: { surface: surface.surface, canvasId: surface.canvasId, frameId: surface.frameId, makeId: parsed.data.makeId, page: parsed.data.page, rev: parsed.data.rev },
          seq: ++seq,
          where: where ?? null,
        }
      : null;
  if (prev !== current) notify();
}

/** Clears the selection only when the entry with this sequence number is still the current one. */
export function clearSiteSelection(entrySeq: number): void {
  if (!current || current.seq !== entrySeq) return;
  current = null;
  notify();
}
