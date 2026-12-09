"use client";

import { REFERENCE_TYPES, type ReferenceType, type FacetsResponse } from "@stash/schema";
import { useRef } from "react";
import type { ItemsQuery } from "../api-client";
import { queryString } from "../maker-api";
import { FilterPill, pillScrollerClass } from "./FilterPill";
import { useFacets, useSelectedPillScroll } from "./use-pills";

const LABELS: Record<ReferenceType, string> = {
  logo: "Logos", typography: "Typography", ui: "UI", web: "Web", motion: "Motion refs",
  illustration: "Illustration", photo: "Photo", icon: "Icons", palette: "Palette refs",
  "3d": "3D", packaging: "Packaging", print: "Print",
};

type Props = { query: ItemsQuery; path: "/" | "/search"; facets?: FacetsResponse };

/** Derived links, never persisted in the pill store. Clicking the selected type clears just that filter. */
export function ReferenceTypeChips({ query, path, facets }: Props) {
  const counts = new Map(facets?.types.map(({ type, count }) => [type, count]));
  const types = REFERENCE_TYPES.filter(type => (counts.get(type) ?? 0) > 0 || query.type === type);

  return (
    <>
      {types.map(type => {
        const on = type === query.type;
        return (
          <FilterPill
            key={type}
            href={path + queryString({ ...query, type: on ? undefined : type })}
            data-testid={`type-${type}`}
            selected={on}
            count={facets ? counts.get(type) ?? 0 : null}
            label={LABELS[type]}
          />
        );
      })}
    </>
  );
}

/** Search has its own filter controls, so only derived type chips sit beneath them. */
export function SearchTypeRow({ query }: { query: ItemsQuery }) {
  const facets = useFacets(query);
  const scroller = useRef<HTMLDivElement>(null);
  useSelectedPillScroll(scroller, query.type ? `type-${query.type}` : undefined, !facets.isPending);
  return (
    <div ref={scroller} role="navigation" aria-label="Reference types" className={pillScrollerClass}>
      <ReferenceTypeChips query={query} path="/search" facets={facets.data} />
    </div>
  );
}
