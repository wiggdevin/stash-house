"use client";
import { Pencil } from "lucide-react";
import { useCallback, useRef, useState, type SyntheticEvent } from "react";
import type { Pill } from "@stash/schema";
import { Button, FilterRow } from "@/ui";
import type { ItemsQuery } from "../api-client";
import { Popover } from "../Popover";
import { FilterPill } from "./FilterPill";
import { PillMenu } from "./PillMenu";
import { ReferenceTypeChips } from "./ReferenceTypeChips";
import { pillCount, useFacets, usePills, useSelectedPillScroll, visiblePills } from "./use-pills";

export const pillHref = (slug: string) => (slug === "all" ? "/" : `/?tab=${encodeURIComponent(slug)}`);

export function PillRow({ active, initial, query = {} }: { active: string; initial?: Pill[]; query?: ItemsQuery }) {
  const pills = usePills(initial), facets = useFacets({ work: query.work }), typeFacets = useFacets(query);
  const row = visiblePills(pills.data ?? [], active).filter((p) => p.slug === active || pillCount(p, facets.data) !== 0);
  const scroller = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ focus: string | null } | null>(null);
  const trigger = useRef<HTMLElement | null>(null), edit = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => {
    setMenu(null);
    trigger.current?.focus({ preventScroll: true });
  }, []);
  useSelectedPillScroll(scroller, query.type ? `type-${query.type}` : `pill-${active}`, !pills.isPending && !facets.isPending && !typeFacets.isPending);
  const openOn = (e: SyntheticEvent<HTMLElement>, focus: string | null) => {
    e.preventDefault();
    trigger.current = e.currentTarget;
    setMenu({ focus });
  };

  return (
    <div className="relative flex min-w-0 flex-1 items-center" data-testid="pill-row">
      <FilterRow navigation={scroller} label="Library filters">
        {row.map((p) => (
          <FilterPill
            key={p.id} href={pillHref(p.slug)} data-testid={`pill-${p.slug}`}
            selected={p.slug === active && (active !== "all" || !query.type)} hidden={p.hidden} count={pillCount(p, facets.data)} label={p.label}
            onContextMenu={(e) => openOn(e, p.id)}
            onKeyDown={(e) => { if (e.key === "F10" && e.shiftKey) openOn(e, p.id); }}
          />
        ))}
        <ReferenceTypeChips query={query} path="/" facets={typeFacets.data} />
        <Button ref={edit} variant="quiet" size="sm" data-testid="pill-menu-button" icon={Pencil} aria-haspopup="dialog"
          aria-expanded={!!menu} onClick={e => menu ? close() : openOn(e, null)}>Edit filters</Button>
      </FilterRow>
      <Popover trigger={edit} open={menu !== null} onClose={close} label="Edit filters" testId="pill-menu" className="w-[min(360px,calc(100vw-3rem))] max-h-[calc(100dvh-10rem)] overflow-y-auto border-0 bg-raised p-1.5 backdrop-blur-none">
        {menu && <PillMenu pills={pills.data ?? []} focus={menu.focus} onDone={close} />}
      </Popover>
    </div>
  );
}
