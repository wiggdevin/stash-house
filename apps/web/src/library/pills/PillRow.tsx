"use client";
import { SlidersHorizontal } from "lucide-react";
import { useCallback, useRef, useState, type MouseEvent } from "react";
import type { Pill } from "@stash/schema";
import { cn } from "@/lib/cn";
import type { ItemsQuery } from "../api-client";
import { Popover } from "../Popover";
import { FilterPill, pillScrollerClass } from "./FilterPill";
import { PillMenu } from "./PillMenu";
import { pillClass } from "./pill-style";
import { ReferenceTypeChips } from "./ReferenceTypeChips";
import { pillCount, useFacets, usePills, useSelectedPillScroll, visiblePills } from "./use-pills";

export const pillHref = (slug: string) => (slug === "all" ? "/" : `/?tab=${encodeURIComponent(slug)}`);

export function PillRow({ active, initial, query = {} }: { active: string; initial?: Pill[]; query?: ItemsQuery }) {
  const pills = usePills(initial), facets = useFacets(), typeFacets = useFacets(query);
  const row = visiblePills(pills.data ?? [], active).filter((p) => p.slug === active || pillCount(p, facets.data) !== 0);
  const scroller = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ focus: string | null } | null>(null);
  const close = useCallback(() => setMenu(null), []);
  useSelectedPillScroll(scroller, query.type ? `type-${query.type}` : `pill-${active}`, !pills.isPending && !facets.isPending && !typeFacets.isPending);
  const openOn = (e: MouseEvent, id: string) => { e.preventDefault(); setMenu({ focus: id }); };

  return (
    <div className="relative mt-2 mb-6 flex items-center gap-2" data-testid="pill-row">
      <div ref={scroller} role="navigation" aria-label="Library filters" className={pillScrollerClass}>
        {row.map((p) => (
          <FilterPill
            key={p.id} href={pillHref(p.slug)} data-testid={`pill-${p.slug}`}
            selected={p.slug === active && (active !== "all" || !query.type)} hidden={p.hidden} count={pillCount(p, facets.data)} label={p.label}
            onContextMenu={(e) => openOn(e, p.id)}
            onKeyDown={(e) => { if (e.key === "F10" && e.shiftKey) openOn(e as unknown as MouseEvent, p.id); }}
          />
        ))}
        <ReferenceTypeChips query={query} path="/" facets={typeFacets.data} />
      </div>
      <div className="relative shrink-0">
        <button type="button" data-testid="pill-menu-button" aria-label="Edit filters" aria-haspopup="dialog" aria-expanded={menu !== null} onClick={() => setMenu((m) => (m ? null : { focus: null }))} className={cn(pillClass(menu !== null), "w-[39px] justify-center px-0")}>
          <SlidersHorizontal aria-hidden className="size-4" strokeWidth={1.75} />
        </button>
        <Popover open={menu !== null} onClose={close} label="Edit filters" testId="pill-menu" className="w-[min(340px,calc(100vw-32px))] border-0 bg-[#151515] p-1.5 backdrop-blur-none">
          {menu && <PillMenu pills={pills.data ?? []} focus={menu.focus} onDone={close} />}
        </Popover>
      </div>
    </div>
  );
}
