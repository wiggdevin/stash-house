import { appPath, type InspirationResult } from "@stash/schema";
import { ArrowUpRight, Check } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "@/lib/auth/scoped-link";
import { ScopedAnchor, ScopedImg } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { gridMetrics, layoutMasonry } from "@/library/masonry";

type Controls = {
  collectionId: string; busy: boolean; selecting: boolean;
  toggle: (row: InspirationResult, range: boolean) => void; save: (row: InspirationResult) => void;
};
type GridProps = Controls & { rows: InspirationResult[]; selected: Set<number>; saving: Set<number>; failed?: InspirationResult[] };

// No intrinsic dimensions come back from the galleries. Reserve a crop and a fixed caption
// before fetching anything, including for images that never load.
const aspect = (r: InspirationResult) => r.tags.some((tag) => ["navigation", "footer", "call to action"].includes(tag)) ? 16 / 9
  : r.tags.includes("brand identity") ? 1 : r.tags.includes("landing page") ? 4 / 5 : 4 / 3;

// Short grid tracks let phone cards fill the next free column in reading order.
// Newspaper-style columns would put the 61st result next to the first on a full page.
function phoneTracks(container: number, row: InspirationResult) {
  const width = (container - 12) / 2;
  return `span ${Math.ceil((width / aspect(row) + 56 + 16) / 4)}`;
}

export function FindGrid({ rows, selected, saving, failed, ...controls }: GridProps) {
  const ref = useRef<HTMLUListElement>(null);
  const [broken, setBroken] = useState(new Set<number>());
  const [box, setBox] = useState({ width: 0, height: 0, container: 0 });
  useLayoutEffect(() => {
    const el = ref.current!;
    const measure = () => setBox({ width: window.innerWidth, height: window.innerHeight, container: el.clientWidth });
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, []);
  const layout = useMemo(() => {
    // The library's four phone columns are too narrow for a title and a touch target.
    if (!box.container || box.width < 600) return null;
    const { columnWidth: width } = gridMetrics(box, undefined, box.container);
    return layoutMasonry(rows.map((r) => ({ id: String(r.index), aspect: width / (width / aspect(r) + 56) })), box, undefined, box.container);
  }, [box, rows]);
  return (
    <ul ref={ref} aria-label="Finds" className={layout ? "relative" : "grid auto-rows-[4px] grid-cols-2 gap-x-3"} style={{ height: layout?.height }}>
      {rows.map((r) => {
        const rect = layout?.rects.get(String(r.index));
        return (
          <li key={r.index} className={rect ? "absolute" : "min-w-0"}
            style={rect ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height } : { gridRow: phoneTracks(box.container, r) }}>
            <Find {...controls} row={r} selected={selected.has(r.index)} busy={controls.busy || saving.has(r.index)}
              failed={failed?.some((f) => f.index === r.index)} broken={broken.has(r.index)} onError={() => setBroken((prev) => new Set(prev).add(r.index))} />
          </li>
        );
      })}
    </ul>
  );
}

const action = "inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-full bg-gray-800 px-3 text-xs text-white hover:bg-gray-700 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 max-sm:h-11 pointer-coarse:h-11";

function Find({ collectionId, row, selected, selecting, toggle, save, busy, failed, broken, onError }: Controls & {
  row: InspirationResult; selected: boolean; failed?: boolean; broken: boolean; onError: () => void;
}) {
  const { savedItemId, title, source } = row;
  const credit = row.foundBy === "agent" ? "added by an agent" : "";
  const actionSlot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = actionSlot.current;
    if (slot && document.activeElement === slot && !busy && (savedItemId || failed)) {
      slot.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
    }
  }, [busy, savedItemId, failed]);
  return (
    <div className="relative">
      {/* Keep the actual image mounted while swapping the card's interaction. */}
      <ScopedAnchor href={selecting ? undefined : row.pageUrl} target="_blank" rel="noopener noreferrer"
        aria-hidden={selecting || undefined} aria-label={selecting ? undefined : `Open ${title} on ${source}${credit ? `, ${credit}` : ""} in a new tab`}
        className={cn("block rounded-grid focus-visible:ring-2 focus-visible:ring-ring", !selecting && "hover:underline")} title={row.note || title}>
        <span className="relative block w-full overflow-hidden rounded-grid bg-gray-900" style={{ aspectRatio: aspect(row) }}>
          {broken ? <span className="flex size-full flex-col items-center justify-center gap-1 px-3 text-center text-sm text-gray-300">
            <span>Preview unavailable</span>
            <span className="max-w-full truncate text-xs text-gray-400">{title}</span>
          </span> : <ScopedImg src={appPath(`/api/inspiration/${collectionId}/${row.index}/thumb`)} alt="" loading="lazy" decoding="async" onError={onError} className="size-full object-cover object-top" />}
          {selecting && <span aria-hidden className={cn("absolute top-2 left-2 grid size-6 place-items-center rounded-full border border-white bg-black/50", selected && "bg-white text-black")}>{selected && <Check className="size-4" />}</span>}
        </span>
        <span className="flex h-14 min-w-0 flex-col justify-center text-left">
          <span className={cn("truncate text-sm text-gray-200", !selecting && "pr-19")} title={title}>{title}</span>
          <span className={cn("flex items-center gap-1 text-xs text-muted-foreground", !selecting && "pr-19")}><span className="truncate">{source}</span>{!selecting && <ArrowUpRight aria-hidden className="size-3 shrink-0" />}</span>
          {credit && <span className="text-xs text-muted-foreground">{credit}</span>}
        </span>
      </ScopedAnchor>
      {selecting ? <button type="button" className={cn("absolute inset-0 w-full select-none rounded-grid focus-visible:ring-2 focus-visible:ring-ring", selected && "ring-2 ring-brand")}
        aria-label={`Select ${title}`} aria-pressed={selected} disabled={busy} onClick={(e) => toggle(row, e.shiftKey)} />
        : <div ref={actionSlot} tabIndex={-1} className={cn("absolute right-0 bottom-0 flex h-14 items-center", credit && "bottom-4 h-10")}>
          {savedItemId ? <Link href={`/i/${encodeURIComponent(savedItemId)}`} prefetch={false} aria-label={`Saved · Open ${title} in the library`} className={action}>
            <Check aria-hidden className="size-3" />Saved
          </Link> : <button type="button" aria-label={`Save ${title} to library`} disabled={busy} className={action}
            onClick={(e) => {
              // Keep focus on this card while the disabled button is replaced, unless the user moves on.
              if (document.activeElement === e.currentTarget) actionSlot.current?.focus({ preventScroll: true });
              save(row);
            }}>Save</button>}
        </div>}
    </div>
  );
}
