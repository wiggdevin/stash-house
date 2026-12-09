"use client";
/**
 * The pill row over the library grid (Maker-B), after Savee's Explore topic strip (DESIGN.md: 39px pills, p8x20,
 * gap 8, 15px 500; selected off-white with dark text). Each pill is a link to `/?tab=<slug>` ("all" is `/`). The row
 * scrolls sideways and keeps the selected pill in view, so a 390px screen still shows where you are. The menu
 * button at the end creates and manages pills; right-click (or Shift+F10) on a pill opens the same menu on it.
 */
import { SlidersHorizontal } from "lucide-react";
import Link from "@/lib/auth/scoped-link";
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import type { Pill } from "@stash/schema";
import { cn } from "@/lib/cn";
import { Popover } from "../Popover";
import { PillMenu } from "./PillMenu";
import { pillClass } from "./pill-style";
import { pillCount, useFacets, usePills, visiblePills } from "./use-pills";

export const pillHref = (slug: string) => (slug === "all" ? "/" : `/?tab=${encodeURIComponent(slug)}`);
const fmt = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function PillRow({ active, initial }: { active: string; initial?: Pill[] }) {
  const pills = usePills(initial);
  const facets = useFacets();
  // Built-in kind pills with nothing in them stay out of the row (the menu still lists them); the active one stays.
  const row = visiblePills(pills.data ?? [], active).filter((p) => p.slug === active || pillCount(p, facets.data) !== 0);
  const scroller = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ focus: string | null } | null>(null);
  const close = useCallback(() => setMenu(null), []);

  useEffect(() => {
    const el = scroller.current?.querySelector<HTMLElement>('[aria-current="page"]');
    // Inline "nearest" keeps the page from jumping vertically; only the row scrolls.
    el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active, row.length]);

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
        className="flex min-w-0 flex-1 snap-x items-center gap-2 overflow-x-auto [mask-image:linear-gradient(to_right,#000_calc(100%-32px),transparent)] pr-8 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {row.map((p) => {
          const on = p.slug === active;
          const n = pillCount(p, facets.data);
          return (
            <Link
              key={p.id}
              href={pillHref(p.slug)}
              scroll={false}
              data-testid={`pill-${p.slug}`}
              aria-current={on ? "page" : undefined}
              onContextMenu={(e) => openOn(e, p.id)}
              onKeyDown={(e) => {
                if (e.key === "F10" && e.shiftKey) openOn(e as unknown as MouseEvent, p.id);
              }}
              className={cn(pillClass(on), "snap-start", p.hidden && "opacity-60")}
            >
              {p.label}
              {n !== null && (
                <span aria-label={`${n} items`} className={cn("text-[13px] tabular-nums", on ? "text-[#0e0e0e]/55" : "text-[#8a8a8a]")}>
                  {fmt.format(n)}
                </span>
              )}
            </Link>
          );
        })}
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
