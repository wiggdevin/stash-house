"use client";
import { appPath, type CreatePillInput, type Pill, type UpdatePillInput } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, type RefObject } from "react";
import { waitForPicture } from "../ranked-page";
import type { ItemsQuery } from "../api-client";
import { makerApi, makerKeys } from "../maker-api";

export const usePills = (initial?: Pill[]) => useQuery({ queryKey: makerKeys.pills(), queryFn: ({ signal }) => makerApi.pills(signal), initialData: initial, staleTime: 30_000 });
export function useFacets({ limit: _limit, ...query }: ItemsQuery = {}) {
  if (query.imageQueryId) delete query.nearColor;
  return useQuery({
    queryKey: makerKeys.facets(query), queryFn: ({ signal }) => makerApi.facets(query, signal),
    staleTime: 60_000, ...waitForPicture,
  });
}

export function usePillMutations() {
  const qc = useQueryClient(), router = useRouter(), params = useSearchParams();
  const done = () => void qc.invalidateQueries({ queryKey: makerKeys.pills() });
  return {
    create: useMutation({ mutationFn: (input: CreatePillInput) => makerApi.createPill(input), onSuccess: done }),
    update: useMutation({ mutationFn: ({ id, patch }: { id: string; patch: UpdatePillInput }) => makerApi.updatePill(id, patch), onSuccess: done }),
    remove: useMutation({
      mutationFn: (id: string) => makerApi.deletePill(id),
      onSuccess: (_, id) => {
        if (qc.getQueryData<Pill[]>(makerKeys.pills())?.find((p) => p.id === id)?.slug === params.get("tab")) router.replace(appPath("/"), { scroll: false });
        done();
      },
    }),
  };
}

export const visiblePills = (pills: readonly Pill[], active: string): Pill[] =>
  [...pills].sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0)).filter((p) => !p.hidden || p.slug === active);

export function pillCount(pill: Pill, facets: { total: number; kinds: { kind: string; count: number }[] } | undefined): number | null {
  if (!facets) return null;
  if (pill.slug === "all") return facets.total;
  const kinds = pill.filter.kinds;
  return pill.source === "builtin" && kinds?.length === 1 && Object.keys(pill.filter).length === 1 ? (facets.kinds.find((k) => k.kind === kinds[0])?.count ?? 0) : null;
}

export function useSelectedPillScroll(scroller: RefObject<HTMLDivElement | null>, selectedId: string | undefined, ready: boolean) {
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!selectedId) { last.current = undefined; return; }
    if (!ready || last.current === selectedId) return;
    const strip = scroller.current, chip = strip?.querySelector<HTMLElement>(`[data-testid="${selectedId}"]`);
    if (!strip || !chip) return;
    const bounds = strip.getBoundingClientRect(), rect = chip.getBoundingClientRect();
    const inset = parseFloat(getComputedStyle(strip).scrollPaddingInlineStart) || 0;
    if (rect.left < bounds.left + inset || rect.right >= bounds.right - inset) {
      strip.scrollLeft += rect.left - bounds.left - inset;
    }
    last.current = selectedId;
  }, [scroller, selectedId, ready]);
}
