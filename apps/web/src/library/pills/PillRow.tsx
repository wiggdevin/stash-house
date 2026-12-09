"use client";
/**
 * The pill row over the library grid (Maker-B), after Savee's Explore topic strip (DESIGN.md: 39px pills, p8x20,
 * gap 8, 15px 500; selected off-white with dark text). Each pill is a link to `/?tab=<slug>` ("all" is `/`). The row
 * scrolls sideways and keeps the selected pill in view, so a 390px screen still shows where you are. The menu
 * button at the end creates and manages pills; right-click (or Shift+F10) on a pill opens the same menu on it.
 */
import { SlidersHorizontal } from "lucide-react";
import { useCallback, useRef, useState, type MouseEvent } from "react";
import type { Pill } from "@stash/schema";
import { cn } from "@/lib/cn";
import { Popover } from "../Popover";
import { PillMenu } from "./PillMenu";
import type { ItemsQuery } from "../api-client";
import { FilterPill, pillScrollerClass } from "./FilterPill";
import { ReferenceTypeChips } from "./ReferenceTypeChips";
import { pillClass } from "./pill-style";
import { pillCount, useFacets, usePills, useSelectedPillScroll, visiblePills } from "./use-pills";

export const pillHref = (slug: string) => (slug === "all" ? "/" : `/?tab=${encodeURIComponent(slug)}`);

export function PillRow({ active, initial, query = {} }: { active: string; initial?: Pill[]; query?: ItemsQuery }) {
  const pills = usePills(initial);
  const facets = useFacets();
  const typeFacets = useFacets(query);
  // Built-in kind pills with nothing in them stay out of the row (the menu still lists them); the active one stays.
  const row = visiblePills(pills.data ?? [], active).filter((p) => p.slug === active || pillCount(p, facets.data) !== 0);
  const scroller = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ focus: string | null } | null>(null);
  const close = useCallback(() => setMenu(null), []);

  // Wait for initial counts to settle: removing empty kind pills changes the selected chip's offset.
  useSelectedPillScroll(scroller, query.type ? `type-${query.type}` : `pill-${active}`,
    !pills.isPending && !facets.isPending && !typeFacets.isPending);

  const openOn = (e: MouseEvent, id: string) => {
    e.preventDefault();
    setMenu({ focus: id });
  };

  return (
    <div className="relative mt-2 mb-6 flex items-center gap-2" data-testid="pill-row">
      <div
        ref={scroller}
        role="navigation"
        aria-label="Library filters"
        className={pillScrollerClass}
      >
        {row.map((p) => {
          const on = p.slug === active && (active !== "all" || !query.type);
          const n = pillCount(p, facets.data);
          return (
            <FilterPill
              key={p.id}
              href={pillHref(p.slug)}
              data-testid={`pill-${p.slug}`}
              selected={on}
              hidden={p.hidden}
              count={n}
              label={p.label}
              onContextMenu={(e) => openOn(e, p.id)}
              onKeyDown={(e) => {
                if (e.key === "F10" && e.shiftKey) openOn(e as unknown as MouseEvent, p.id);
              }}
            />
          );
        })}
        <ReferenceTypeChips query={query} path="/" facets={typeFacets.data} />
      </div>
      <div className="relative shrink-0">
        <button
          type="button"
          data-testid="pill-menu-button"
          aria-label="Edit filters"
          aria-haspopup="dialog"
          aria-expanded={menu !== null}
          onClick={() => setMenu((m) => (m ? null : { focus: null }))}
          className={cn(pillClass(menu !== null), "w-[39px] justify-center px-0")}
        >
          <SlidersHorizontal aria-hidden className="size-4" strokeWidth={1.75} />
        </button>
        <Popover open={menu !== null} onClose={close} label="Edit filters" testId="pill-menu" className="w-[min(340px,calc(100vw-32px))] border-0 bg-[#151515] p-1.5 backdrop-blur-none">
          {menu && <PillMenu pills={pills.data ?? []} focus={menu.focus} onDone={close} />}
        </Popover>
      </div>
    </div>
  );
}
