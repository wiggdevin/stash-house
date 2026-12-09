"use client";
/** Pill row data: the pills (seeded server-side), unfiltered facet counts, and the pill mutations. Owner: Maker-B. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreatePillInput, Pill, UpdatePillInput } from "@stash/schema";
import { makerApi, makerKeys } from "../maker-api";

export function usePills(initial?: Pill[]) {
  return useQuery({ queryKey: makerKeys.pills(), queryFn: ({ signal }) => makerApi.pills(signal), initialData: initial, staleTime: 30_000 });
}

export function useFacets() {
  return useQuery({ queryKey: makerKeys.facets({}), queryFn: ({ signal }) => makerApi.facets({}, signal), staleTime: 60_000, retry: false });
}

export function usePillMutations() {
  const qc = useQueryClient();
  const done = () => void qc.invalidateQueries({ queryKey: makerKeys.pills() });
  return {
    create: useMutation({ mutationFn: (input: CreatePillInput) => makerApi.createPill(input), onSuccess: done }),
    update: useMutation({ mutationFn: ({ id, patch }: { id: string; patch: UpdatePillInput }) => makerApi.updatePill(id, patch), onSuccess: done }),
    remove: useMutation({ mutationFn: (id: string) => makerApi.deletePill(id), onSuccess: done }),
  };
}

/** The row in order, with hidden pills left out (the active one always shows, so the page never loses its tab). */
export function visiblePills(pills: readonly Pill[], active: string): Pill[] {
  return [...pills].sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0)).filter((p) => !p.hidden || p.slug === active);
}

/** Facet count for a pill: All = total, a one-kind built-in = that kind's count; saved filters show none. */
export function pillCount(pill: Pill, facets: { total: number; kinds: { kind: string; count: number }[] } | undefined): number | null {
  if (!facets) return null;
  if (pill.slug === "all") return facets.total;
  const kinds = pill.filter.kinds;
  if (pill.source === "builtin" && kinds?.length === 1 && Object.keys(pill.filter).length === 1) return facets.kinds.find((k) => k.kind === kinds[0])?.count ?? 0;
  return null;
}
