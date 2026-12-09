"use client";
/**
 * Site state for the editor (Maker-D): one query per make; every write answers the new state, which replaces the
 * cache. A 409 reloads the state and says so. Writes run one at a time (`busy`), so a second click cannot race.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SiteEdit, SiteExportResponse, SiteState, SiteWriteResponse } from "@stash/schema";
import { useCallback, useState } from "react";
import { SiteApiError, siteApi } from "./client";

export type SiteAction =
  | { kind: "build-canvas" }
  | { kind: "rebuild" }
  | { kind: "edit"; edits: SiteEdit[] }
  | { kind: "restore"; restoreRev: number };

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
  const qc = useQueryClient();
  const query = useQuery(siteQuery(makeId));
  const [error, setError] = useState<string | null>(null);
  const [lastExport, setLastExport] = useState<SiteExportResponse | null>(null);

  const write = useMutation({
    mutationFn: async (action: SiteAction): Promise<SiteWriteResponse> => {
      const state = qc.getQueryData<SiteState>(siteKey(makeId));
      const rev = state?.rev ?? 0;
      if (action.kind === "build-canvas") return siteApi.build(makeId, { source: "canvas", expectRev: rev });
      if (action.kind === "rebuild") {
        if (!state?.spec) throw new SiteApiError(400, "There is no stored build to repeat. Build from frames instead.");
        return siteApi.build(makeId, { source: "spec", spec: state.spec, expectRev: rev });
      }
      if (action.kind === "edit") return siteApi.edit(makeId, { rev, edits: action.edits });
      return siteApi.restore(makeId, { rev, restoreRev: action.restoreRev });
    },
    onMutate: () => setError(null),
    onSuccess: (res) => qc.setQueryData(siteKey(makeId), res.state),
    onError: (e) => {
      const err = e instanceof SiteApiError ? e : new SiteApiError(500, "Something went wrong.");
      setError(err.conflict ? `${err.message}. The newest version is loaded now.` : err.message);
      if (err.conflict) void qc.invalidateQueries({ queryKey: siteKey(makeId) });
    },
  });

  const exporter = useMutation({
    mutationFn: () => siteApi.export(makeId),
    onMutate: () => setError(null),
    onSuccess: (res) => {
      setLastExport(res);
      void qc.invalidateQueries({ queryKey: siteKey(makeId) });
    },
    onError: (e) => setError(e instanceof SiteApiError ? e.message : "The export failed."),
  });

  const run = useCallback((action: SiteAction) => (write.isPending ? Promise.resolve(null) : write.mutateAsync(action).catch(() => null)), [write]);

  return {
    query,
    state: query.data ?? null,
    busy: write.isPending || exporter.isPending,
    pending: write.isPending ? (write.variables?.kind ?? null) : exporter.isPending ? "export" : null,
    error,
    clearError: () => setError(null),
    run,
    exportSite: () => (exporter.isPending ? Promise.resolve(null) : exporter.mutateAsync().catch(() => null)),
    /** Newest export of this session, else the stored one: { rev, folder, files (count), bytes }. */
    lastExport: lastExport ? { rev: lastExport.rev, folder: lastExport.folder, files: lastExport.files.length, bytes: lastExport.bytes } : (query.data?.lastExport ?? null),
  };
}
