import { appPath, type InspirationResult } from "@stash/schema";
import { ArrowUpRight, BookmarkPlus, Check, CircleAlert } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import Link from "@/lib/auth/scoped-link";
import { ScopedAnchor, ScopedImg } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { layoutMasonry } from "@/library/masonry";
import { Badge, Button, control, IconButton, MediaFrame, Tooltip } from "@/ui";
import { transitions } from "@/ui/motion";

type Controls = {
  collectionId: string; busy: boolean; selecting: boolean;
  toggle: (row: InspirationResult, range: boolean) => void; save: (row: InspirationResult) => void;
};
type GridProps = Controls & {
  gridRef: RefObject<HTMLUListElement | null>; rows: InspirationResult[]; near: Map<number, string>;
  selected: Set<number>; saving: Set<number>; failed?: InspirationResult[];
};

// No intrinsic dimensions come back from the galleries. Reserve a crop
// before fetching anything, including for images that never load.
const aspect = (r: InspirationResult) => r.tags.some((tag) => ["navigation", "footer", "call to action"].includes(tag)) ? 16 / 9
  : r.tags.includes("brand identity") ? 1 : r.tags.includes("landing page") ? 4 / 5 : 4 / 3;

const reveal = "opacity-0 transition-opacity duration-over ease-out group-hover:opacity-100 group-has-focus-visible:opacity-100";
const corner = "inline-flex size-8 items-center justify-center rounded-control bg-[rgb(var(--base-black)/0.8)] text-paper";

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
    if (!box.container) return null;
    const columns = Math.max(2, Math.round(box.container / 320));
    const gapPx = box.width < 600 ? 4 : 6;
    return layoutMasonry(rows.map((r) => ({ id: String(r.index), aspect: aspect(r) })), box, { columns, gapPx }, box.container);
  }, [box, rows]);
  return (
    <ul ref={gridRef} aria-label="Finds" className={layout ? "relative" : "grid grid-cols-2 gap-1"} style={{ height: layout?.height }}>
      {rows.map((r) => {
        const rect = layout?.rects.get(String(r.index));
        return (
          <motion.li key={r.index} data-index={r.index} layout={reduced ? false : "position"} layoutDependency={near} transition={transitions.open}
            className={rect ? "absolute" : "min-w-0"}
            style={rect ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height } : undefined}>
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
  const titleText = useRef<HTMLSpanElement>(null);
  const [showFullTitle, setShowFullTitle] = useState(false);
  // Only the title itself may need more room. A clipped source alone doesn't warrant a repeat.
  function titleIsClipped() {
    const text = titleText.current;
    return !!text?.parentElement && text.offsetWidth > text.parentElement.clientWidth;
  }
  const tooltip = [showFullTitle && title, reason, row.note].filter(Boolean).join(" · ");
  const credit = row.foundBy === "agent" ? "added by an agent" : "";
  const actionSlot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = actionSlot.current;
    if (slot && document.activeElement === slot && !busy && !saving && (savedItemId || failed)) {
      slot.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
    }
  }, [busy, saving, savedItemId, failed]);
  return (
    <div className="group relative">
      <Tooltip label={tooltip} muted={selecting || !tooltip}>
        <ScopedAnchor href={selecting ? undefined : row.pageUrl} target="_blank" rel="noopener noreferrer"
          // Don't arm an empty hint that could pop open later when taste results arrive.
          onPointerMove={(event) => { if (!tooltip) event.preventDefault(); }}
          onFocus={(event) => {
            const clipped = event.currentTarget.matches(":focus-visible") && titleIsClipped();
            setShowFullTitle(clipped);
            if (!clipped && !tooltip) event.preventDefault();
          }}
          onBlur={() => setShowFullTitle(false)}
          aria-hidden={selecting || undefined} aria-label={selecting ? undefined : `Open ${title} on ${source}${credit ? `, ${credit}` : ""} in a new tab`}
          className="block rounded-grid outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-description={reason}>
          <MediaFrame style={{ aspectRatio: aspect(row) }} className="relative rounded-grid">
            {broken ? <span className="flex size-full flex-col items-center justify-center gap-1 px-2 text-center text-sm text-foreground">
              <span className="max-w-full truncate">Preview unavailable</span>
              <span className="max-w-full truncate text-xs text-muted-foreground">{title}</span>
            </span> : <ScopedImg src={appPath(`/api/inspiration/${collectionId}/${row.index}/thumb`)} alt="" loading="lazy" decoding="async" onError={onError} className="size-full object-cover object-top" />}
            {!selecting && <span aria-hidden className={cn("pointer-events-none absolute inset-0 pointer-coarse:hidden", reveal)}>
              <span className="absolute inset-x-0 bottom-0 flex flex-col items-start gap-1 bg-linear-to-t from-[rgb(var(--base-black)/0.95)] via-[rgb(var(--base-black)/0.7)] to-transparent px-3 pt-10 pb-2 text-paper">
                {credit && <Badge className="py-0.5">{credit}</Badge>}
                <span className="flex w-full items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium group-hover:pointer-events-auto"
                    onPointerEnter={() => setShowFullTitle(titleIsClipped())} onPointerLeave={() => setShowFullTitle(false)}>
                    <span ref={titleText}>{title}</span> · {source}
                  </span>
                  <ArrowUpRight aria-hidden className="size-4 shrink-0" />
                </span>
              </span>
            </span>}
          </MediaFrame>
        </ScopedAnchor>
      </Tooltip>
      {selecting ? <Button variant="quiet" className={cn("absolute inset-0 w-full select-none rounded-grid focus-visible:outline-offset-0 active:bg-brand/10 actionable:hover:bg-transparent", selected && "inset-ring-2 inset-ring-brand")}
        aria-label={`Select ${title}`} aria-description={reason} aria-pressed={selected} disabled={busy || saving} onClick={(e) => toggle(row, e.shiftKey)}>
        <span aria-hidden className={cn("absolute top-2 left-2 grid size-6 place-items-center rounded-control border text-paper",
          selected ? "border-brand bg-brand" : "border-current bg-[rgb(var(--base-black)/0.65)] ring-1 ring-[rgb(var(--base-black)/0.5)]")}>{selected && <Check className="size-4" />}</span>
      </Button> : <div ref={actionSlot} tabIndex={-1} className={cn("absolute top-1 right-1 flex rounded-control pointer-coarse:top-0 pointer-coarse:right-0",
        (savedItemId || (!saving && !failed)) && [reveal, "pointer-events-none group-hover:pointer-events-auto group-has-focus-visible:pointer-events-auto",
          !savedItemId && "pointer-coarse:pointer-events-auto pointer-coarse:opacity-100"])}>
        {savedItemId ? <Tooltip label="Saved · Open in library">
          <Link href={`/i/${encodeURIComponent(savedItemId)}`} prefetch={false} aria-label={`Saved · Open ${title} in the library`}
            className={cn(control("quiet", "sm", true), corner, "actionable:hover:bg-pressed actionable:hover:text-paper")}>
            <Check aria-hidden className="size-4" />
          </Link>
        </Tooltip> : <IconButton icon={failed ? CircleAlert : BookmarkPlus} label={`Save ${title} to library`} disabled={busy || saving} busy={saving}
          aria-description={failed ? "Save failed. Try again." : undefined}
          className={cn(corner, "actionable:hover:bg-pressed actionable:hover:text-paper pointer-coarse:size-11 pointer-coarse:border-8 pointer-coarse:border-transparent pointer-coarse:bg-clip-padding")}
          onClick={(e) => {
            // Keep focus on this card while the disabled button is replaced, unless the user moves on.
            if (document.activeElement === e.currentTarget) actionSlot.current?.focus({ preventScroll: true });
            save(row);
          }} />}
      </div>}
    </div>
  );
}
