"use client";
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
  | { kind: "change"; expectRev: number; ops: SiteWriteOp[] };

export const siteKey = (makeId: string) => ["site", makeId] as const;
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
  const chatRunning = useFrameChatRunning(query.data?.canvasId, query.data?.frameId);
  const stored = query.data?.lastExport ?? null, session = cmd.lastExport;
  return {
    query, state: query.data ?? null, busy: cmd.busy || chatRunning,
    pending: cmd.pending, error: cmd.error, clearError: cmd.clearError, run: cmd.run, exportSite: cmd.exportSite,
    press: cmd.press, confirm: cmd.confirm, confirmFor: cmd.confirmFor, cancelConfirm: cmd.cancelConfirm,
    needsRebuild: cmd.needsRebuild, rebuildStored: cmd.rebuildStored,
    lastExport: session && (!stored || session.rev >= stored.rev) ? { rev: session.rev, folder: session.folder, files: session.files.length, bytes: session.bytes } : stored,
  };
}
