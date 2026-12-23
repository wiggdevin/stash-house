import { appPath, type InspirationResult } from "@stash/schema";
import { ArrowUpRight, Check } from "lucide-react";
import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "@/lib/auth/scoped-link";
import { ScopedAnchor, ScopedImg } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { gridMetrics, layoutMasonry } from "@/library/masonry";

type Controls = {
  collectionId: string; busy: boolean; selecting: boolean;
  toggle: (row: InspirationResult, range: boolean) => void; save: (row: InspirationResult) => void;
};
type GridProps = Controls & { rows: InspirationResult[]; selected: Set<number>; ids: Map<number, string> };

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

export function FindGrid({ rows, selected, ids, ...controls }: GridProps) {
  const ref = useRef<HTMLUListElement>(null);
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
            <Find {...controls} row={r} selected={selected.has(r.index)} itemId={ids.get(r.index)} />
          </li>
        );
      })}
    </ul>
  );
}

const action = "inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-full bg-gray-800 px-3 text-xs text-white hover:bg-gray-700 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 max-sm:h-11 pointer-coarse:h-11";

function Find({ collectionId, row, selected, selecting, itemId, toggle, save, busy }: Controls & {
  row: InspirationResult; selected: boolean; itemId?: string;
}) {
  const preview = <Preview collectionId={collectionId} row={row} selected={selected} selecting={selecting} />;
  const caption = (
    <span className="flex h-14 min-w-0 flex-col justify-center gap-0.5 text-left">
      <span className="truncate text-sm text-gray-200" title={row.title}>{row.title}</span>
      <span className="flex items-center gap-1 text-xs text-muted-foreground"><span className="truncate">{row.source}</span>{!selecting && <ArrowUpRight aria-hidden className="size-3 shrink-0" />}</span>
    </span>
  );
  return selecting ? (
    <button type="button" className={cn("block w-full select-none rounded-grid focus-visible:ring-2 focus-visible:ring-ring", selected && "ring-2 ring-brand")}
      aria-label={`Select ${row.title}`} aria-pressed={selected} disabled={busy} onClick={(e) => toggle(row, e.shiftKey)}>
      {preview}{caption}
    </button>
  ) : (
    <div className="relative">
      <ScopedAnchor href={row.pageUrl} target="_blank" rel="noopener noreferrer" aria-label={`Open ${row.title} on ${row.source} in a new tab`}
        className="block rounded-grid hover:underline focus-visible:ring-2 focus-visible:ring-ring" title={row.note || row.title}>
        {preview}<span className="block pr-19">{caption}</span>
      </ScopedAnchor>
      <div className="absolute right-0 bottom-0 flex h-14 items-center">
        {itemId ? <Link href={`/i/${encodeURIComponent(itemId)}`} prefetch={false} aria-label={`Saved · Open ${row.title} in the library`} className={action}>
          <Check aria-hidden className="size-3" />Saved
        </Link> : <button type="button" aria-label={`Save ${row.title} to library`} disabled={busy} onClick={() => save(row)} className={action}>Save</button>}
      </div>
    </div>
  );
}

const Preview = memo(function Preview({ collectionId, row, selected, selecting }: {
  collectionId: string; row: InspirationResult; selected: boolean; selecting: boolean;
}) {
  const [broken, setBroken] = useState(false);
  return (
    <span className="relative block w-full overflow-hidden rounded-grid bg-gray-900" style={{ aspectRatio: aspect(row) }}>
      {broken ? <span className="flex size-full flex-col items-center justify-center gap-1 px-3 text-center text-sm text-gray-300">
        <span className="line-clamp-2 [overflow-wrap:anywhere]">{row.title}</span><span className="max-w-full truncate text-xs text-gray-400">{row.source}</span>
      </span> : <ScopedImg src={appPath(`/api/inspiration/${collectionId}/${row.index}/thumb`)} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} className="size-full object-cover object-top" />}
      {selecting && <span aria-hidden className={cn("absolute top-2 left-2 grid size-6 place-items-center rounded-full border border-white bg-black/50", selected && "bg-white text-black")}>{selected && <Check className="size-4" />}</span>}
    </span>
  );
});
