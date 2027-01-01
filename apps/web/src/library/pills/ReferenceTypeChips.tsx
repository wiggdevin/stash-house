"use client";
import { REFERENCE_TYPES, type FacetsResponse, type ReferenceType } from "@stash/schema";
import { FilterRow } from "@/ui";
import { useRef, type ReactNode } from "react";
import type { ItemsQuery } from "../api-client";
import { queryString } from "../maker-api";
import { FilterPill } from "./FilterPill";
import { useFacets, useSelectedPillScroll } from "./use-pills";

const LABELS: Record<ReferenceType, string> = {
  logo: "Logos", typography: "Typography", ui: "UI", web: "Web", motion: "Motion refs", illustration: "Illustration",
  photo: "Photo", icon: "Icons", palette: "Palette refs", "3d": "3D", packaging: "Packaging", print: "Print",
};

export function ReferenceTypeChips({ query, path, facets }: { query: ItemsQuery; path: "/" | "/search"; facets?: FacetsResponse }) {
  const counts = new Map(facets?.types.map(({ type, count }) => [type, count]));
  return (
    <>
      {REFERENCE_TYPES.filter((type) => (counts.get(type) ?? 0) > 0 || query.type === type).map((type) => {
        const on = type === query.type;
        return <FilterPill key={type} href={path + queryString({ ...query, work: undefined, type: on ? undefined : type })} data-testid={`type-${type}`} selected={on} count={facets ? (counts.get(type) ?? 0) : null} label={LABELS[type]} />;
      })}
    </>
  );
}

export function SearchTypeRow({ query, children }: { query: ItemsQuery; children: ReactNode }) {
  const facets = useFacets(query), scroller = useRef<HTMLDivElement>(null);
  useSelectedPillScroll(scroller, query.type ? `type-${query.type}` : undefined, !facets.isPending);
  return (
    <FilterRow navigation={scroller} label="Search filters">
      {children}
      <ReferenceTypeChips query={query} path="/search" facets={facets.data} />
    </FilterRow>
  );
}
