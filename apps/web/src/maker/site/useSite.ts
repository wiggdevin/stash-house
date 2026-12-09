"use client";
/**
 * Site state for the editor (Maker-D): one query per make; every write answers the new state, which replaces the
 * cache. A 409 reloads the state and says so. Command state (pending, error, confirmation, last export) lives in the
 * shared action controller (controller.ts, S2a), so the panel and the canvas frame bar see one state and a second
 * press sends nothing.
 */
import { useQuery } from "@tanstack/react-query";
import type { SiteEdit, SiteWriteOp } from "@stash/schema";
import { SiteApiError, siteApi } from "./client";
import { useSiteCommands } from "./controller";
import { useFrameChatRunning } from "./start";

export type SiteAction =
  | { kind: "build-canvas" }
  | { kind: "rebuild" }
  | { kind: "edit"; edits: SiteEdit[] }
  | { kind: "restore"; restoreRev: number }
  /** A structural change from the frame bar, pinned to the rev the person acted on (never the cached rev). */
  | { kind: "change"; expectRev: number; ops: SiteWriteOp[] };

export const siteKey = (makeId: string) => ["site", makeId] as const;

/**
 * The one site-state query, shared by the panel and the canvas frame. Observers with equal options on one key share
 * a single poll (each fetch re-arms every observer's timer), so a frame adds no request while the panel is open.
 */
export const siteQuery = (makeId: string) => ({
  queryKey: siteKey(makeId),
  queryFn: () => siteApi.state(makeId),
  staleTime: 5_000,
  refetchInterval: 10_000,
  retry: (n: number, e: Error) => !(e instanceof SiteApiError && e.status < 500) && n < 2,
});

export function useSite(makeId: string) {
  const query = useQuery(siteQuery(makeId));
  const cmd = useSiteCommands(makeId);
  // A chat start building into this make's frame makes the whole site busy here too (review B5).
  const chatRunning = useFrameChatRunning(query.data?.canvasId, query.data?.frameId);
  const stored = query.data?.lastExport ?? null;
  const session = cmd.lastExport;
  return {
    query,
    state: query.data ?? null,
    busy: cmd.busy || chatRunning,
    pending: cmd.pending,
    error: cmd.error,
    clearError: cmd.clearError,
    run: cmd.run,
    exportSite: cmd.exportSite,
    /** The shared build press for the rev shown (request, or the yes of an open confirmation); see controller.ts. */
    press: cmd.press,
    confirm: cmd.confirm,
    /** The action whose confirmation is open: "again" (Build again) or "replace" (Replace from canvas). */
    confirmFor: cmd.confirmFor,
    cancelConfirm: cmd.cancelConfirm,
    /** The needs_rebuild named state and its one action (S3b-1 decision 11). */
    needsRebuild: cmd.needsRebuild,
    rebuildStored: cmd.rebuildStored,
    /** The newest export, this session's or the stored one (review W3): { rev, folder, files (count), bytes }. */
    lastExport:
      session && (!stored || session.rev >= stored.rev) ? { rev: session.rev, folder: session.folder, files: session.files.length, bytes: session.bytes } : stored,
  };
}
