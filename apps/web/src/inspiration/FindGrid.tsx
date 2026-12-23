import { appPath, type InspirationResult } from "@stash/schema";
import { ArrowUpRight, Check } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import Link from "@/lib/auth/scoped-link";
import { ScopedAnchor, ScopedImg } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { gridMetrics, layoutMasonry } from "@/library/masonry";
import { Badge, Button, control, focusRing, MediaFrame, Tooltip } from "@/ui";
import { transitions } from "@/ui/motion";

type Controls = {
  collectionId: string; busy: boolean; selecting: boolean;
  toggle: (row: InspirationResult, range: boolean) => void; save: (row: InspirationResult) => void;
};
type GridProps = Controls & {
  gridRef: RefObject<HTMLUListElement | null>; rows: InspirationResult[]; near: Map<number, string>;
  selected: Set<number>; saving: Set<number>; failed?: InspirationResult[];
};

// No intrinsic dimensions come back from the galleries. Reserve a crop and a fixed caption
// before fetching anything, including for images that never load.
const aspect = (r: InspirationResult) => r.tags.some((tag) => ["navigation", "footer", "call to action"].includes(tag)) ? 16 / 9
  : r.tags.includes("brand identity") ? 1 : r.tags.includes("landing page") ? 4 / 5 : 4 / 3;

const footerHeight = 56;
const cardHeight = (width: number, row: InspirationResult) => width / aspect(row) + footerHeight;

// Short grid tracks let phone cards fill the next free column in reading order.
// Newspaper-style columns would put the 61st result next to the first on a full page.
function phoneTracks(container: number, row: InspirationResult) {
  const width = (container - 12) / 2;
  return `span ${Math.ceil((cardHeight(width, row) + 16) / 4)}`;
}

export function FindGrid({ gridRef, rows, near, selected, saving, failed, ...controls }: GridProps) {
  const reduced = useReducedMotion();
  const [broken, setBroken] = useState(new Set<number>());
  const [box, setBox] = useState({ width: 0, height: 0, container: 0 });
  useLayoutEffect(() => {
    const el = gridRef.current!;
    const measure = () => setBox({ width: window.innerWidth, height: window.innerHeight, container: el.clientWidth });
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [gridRef]);
  const layout = useMemo(() => {
    // The library's four phone columns are too narrow for a title and a touch target.
    if (!box.container || box.width < 600) return null;
    const { columnWidth: width } = gridMetrics(box, undefined, box.container);
    return layoutMasonry(rows.map((r) => ({ id: String(r.index), aspect: width / cardHeight(width, r) })), box, undefined, box.container);
  }, [box, rows]);
  return (
    <ul ref={gridRef} aria-label="Finds" className={layout ? "relative" : "grid auto-rows-[4px] grid-cols-2 gap-x-3"} style={{ height: layout?.height }}>
      {rows.map((r) => {
        const rect = layout?.rects.get(String(r.index));
        return (
          <motion.li key={r.index} data-index={r.index} layout={reduced ? false : "position"} layoutDependency={near} transition={transitions.open}
            className={rect ? "absolute" : "min-w-0"}
            style={rect ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height } : { gridRow: phoneTracks(box.container, r) }}>
            <Find {...controls} row={r} near={near.get(r.index)} selected={selected.has(r.index)} saving={saving.has(r.index)}
              failed={failed?.some((f) => f.index === r.index)} broken={broken.has(r.index)} onError={() => setBroken((prev) => new Set(prev).add(r.index))} />
          </motion.li>
        );
      })}
    </ul>
  );
}

function Find({ collectionId, row, near, selected, selecting, toggle, save, busy, saving, failed, broken, onError }: Controls & {
  row: InspirationResult; near?: string; selected: boolean; saving: boolean; failed?: boolean; broken: boolean; onError: () => void;
}) {
  const { savedItemId, title, source } = row;
  const reason = near ? `Close to ${near}` : undefined;
  const tooltip = [reason, row.note].filter(Boolean).join(" · ") || title;
  const credit = row.foundBy === "agent" ? "added by an agent" : "";
  const actionSlot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = actionSlot.current;
    if (slot && document.activeElement === slot && !busy && !saving && (savedItemId || failed)) {
      slot.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
    }
  }, [busy, saving, savedItemId, failed]);
  return (
    // Reserve the crop above the flex row. The thumbnail stays inside the same source
    // link as its caption, positioned against the card so the action never narrows it.
    <div className="relative flex items-center gap-2" style={{ paddingTop: `${100 / aspect(row)}%` }}>
      <Tooltip label={tooltip} muted={selecting}>
        <ScopedAnchor href={selecting ? undefined : row.pageUrl} target="_blank" rel="noopener noreferrer"
          aria-hidden={selecting || undefined} aria-label={selecting ? undefined : `Open ${title} on ${source}${credit ? `, ${credit}` : ""} in a new tab`}
          className={cn(focusRing, "group flex min-w-0 flex-1 flex-col justify-center rounded-media text-left", !selecting && "hover:underline")}
          style={{ height: footerHeight }} aria-description={reason}>
          <MediaFrame style={{ aspectRatio: aspect(row) }}
            className={cn("@container absolute top-0 left-0 rounded-media transition-transform duration-over motion-safe:group-active:scale-[0.97]", selected && "ring-2 ring-brand")}>
            {broken ? <span className={cn("flex size-full flex-col items-center justify-center gap-1 px-2 text-center text-sm text-foreground", credit && "pb-7", selecting && "pl-9")}>
              <span className="max-w-full truncate">Preview unavailable</span>
              {!credit && <span className="max-w-full truncate text-xs text-muted-foreground">{title}</span>}
            </span> : <ScopedImg src={appPath(`/api/inspiration/${collectionId}/${row.index}/thumb`)} alt="" loading="lazy" decoding="async" onError={onError} className="size-full object-cover object-top" />}
            {credit && <Badge className="absolute bottom-1 left-1 py-0.5 text-white">
              <span className="@max-[144px]:sr-only">{credit}</span>
              <span aria-hidden className="@min-[144px]:hidden">Agent</span>
            </Badge>}
            {selecting && <span aria-hidden className={cn("absolute top-2 left-2 grid size-6 place-items-center rounded-control border text-paper",
              selected ? "border-brand bg-brand" : "border-current bg-[rgb(var(--base-black)/0.65)] ring-1 ring-[rgb(var(--base-black)/0.5)]")}>{selected && <Check className="size-4" />}</span>}
          </MediaFrame>
          <span className="truncate text-sm font-medium text-gray-200">{title}</span>
          <span className="flex items-center gap-1 overflow-hidden text-xs text-muted-foreground"><span className="truncate">{source}</span>{!selecting && <ArrowUpRight aria-hidden className="size-3 shrink-0" />}</span>
        </ScopedAnchor>
      </Tooltip>
      {selecting ? <Button variant="quiet" className="absolute inset-0 w-full select-none rounded-media active:bg-brand/10 actionable:hover:bg-transparent"
        aria-label={`Select ${title}`} aria-description={reason} aria-pressed={selected} disabled={busy || saving} onClick={(e) => toggle(row, e.shiftKey)} />
        : <div ref={actionSlot} tabIndex={-1} className="flex shrink-0">
          {savedItemId ? <Link href={`/i/${encodeURIComponent(savedItemId)}`} prefetch={false} aria-label={`Saved · Open ${title} in the library`} className={cn(control("quiet", "sm"), "bg-raised")}>
            <Check aria-hidden className="size-3" />Saved
          </Link> : <Button variant="secondary" size="sm" aria-label={`Save ${title} to library`} disabled={busy || saving} busy={saving} className="min-w-16"
            onClick={(e) => {
              // Keep focus on this card while the disabled button is replaced, unless the user moves on.
              if (document.activeElement === e.currentTarget) actionSlot.current?.focus({ preventScroll: true });
              save(row);
            }}>
            {!saving && "Save"}
          </Button>}
        </div>}
    </div>
  );
}
