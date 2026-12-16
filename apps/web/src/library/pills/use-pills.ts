"use client";
/** Pill row data: the pills (seeded server-side), unfiltered facet counts, and the pill mutations. Owner: Maker-B. */
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, type RefObject } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { appPath, type CreatePillInput, type Pill, type UpdatePillInput } from "@stash/schema";
import type { ItemsQuery } from "../api-client";
import { makerApi, makerKeys } from "../maker-api";

export function usePills(initial?: Pill[]) {
  return useQuery({ queryKey: makerKeys.pills(), queryFn: ({ signal }) => makerApi.pills(signal), initialData: initial, staleTime: 30_000 });
}

export function useFacets({ limit: _limit, ...query }: ItemsQuery = {}) {
  return useQuery({ queryKey: makerKeys.facets(query), queryFn: ({ signal }) => makerApi.facets(query, signal), staleTime: 60_000, retry: false });
}

export function usePillMutations() {
  const qc = useQueryClient();
  const router = useRouter();
  const params = useSearchParams();
  const done = () => void qc.invalidateQueries({ queryKey: makerKeys.pills() });
  return {
    create: useMutation({ mutationFn: (input: CreatePillInput) => makerApi.createPill(input), onSuccess: done }),
    update: useMutation({ mutationFn: ({ id, patch }: { id: string; patch: UpdatePillInput }) => makerApi.updatePill(id, patch), onSuccess: done }),
    remove: useMutation({
      mutationFn: (id: string) => makerApi.deletePill(id),
      onSuccess: (_, id) => {
        // The open tab was deleted: go to All, or the grid keeps paging a tab the server no longer knows.
        const gone = qc.getQueryData<Pill[]>(makerKeys.pills())?.find((p) => p.id === id);
        if (gone && gone.slug === params.get("tab")) router.replace(appPath("/"), { scroll: false });
        done();
      },
    }),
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

/** Reveal the selected pill once after initial counts settle, and only when the selection changes.
 * Scroll the strip itself: scrollIntoView could move the page when the user is reading the grid.
 */
export function useSelectedPillScroll(scroller: RefObject<HTMLDivElement | null>, selectedId: string | undefined, ready: boolean) {
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!selectedId) { last.current = undefined; return; }
    if (!ready || last.current === selectedId) return;
    const strip = scroller.current;
    const chip = strip?.querySelector<HTMLElement>(`[data-testid="${selectedId}"]`);
    if (!strip || !chip) return;
    const bounds = strip.getBoundingClientRect();
    const rect = chip.getBoundingClientRect();
    // The existing strip fades its last 32px. Align to the start if outside the visible area.
    if (rect.left < bounds.left || rect.right > bounds.right - 32) {
      strip.scrollLeft += rect.left - bounds.left;
    }
    last.current = selectedId;
  }, [scroller, selectedId, ready]);
}
