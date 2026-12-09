"use client";
/**
 * Clip timeline strip (Maker-E; DESIGN.md "Clip timeline"): a 64px segment track on #151515 with the item posters in
 * r10 blocks, a text track below, and a 1.5px #fdfdfd playhead. Blocks sit at their real start (a crossfade overlaps
 * the one before). Clicking the ruler or a block moves the playhead; blocks select for the inspector.
 */
import { clipLayout, clipSourceKey, type ClipSource, type ClipTimeline } from "@stash/schema";
import { AlertTriangle, Film, Type } from "lucide-react";
import { useRef } from "react";
import { cn } from "@/lib/cn";
import { formatTime } from "./timeline-edit";
import { focusRing } from "./ui";

export type Selection = { kind: "segment" | "overlay"; id: string } | null;

const MIN_PPS = 14;
const PAD = 8;

export function Timeline({
  timeline: t,
  sources,
  problems,
  time,
  selection,
  onSelect,
  onSeek,
}: {
  timeline: ClipTimeline;
  sources: Record<string, ClipSource>;
  problems: Set<string>;
  time: number;
  selection: Selection;
  onSelect: (s: Selection) => void;
  onSeek: (s: number) => void;
}) {
  const { segments: times, totalS } = clipLayout(t);
  // Fit about 340px when short; long clips scroll sideways at MIN_PPS.
  const pps = Math.max(MIN_PPS, 330 / Math.max(totalS, 1));
  const width = totalS * pps + PAD * 2;
  const ruler = useRef<HTMLDivElement>(null);
  const ticks = Math.floor(totalS);
  const tickEvery = pps < 24 ? 5 : 1;
  const seekFrom = (clientX: number) => {
    const r = ruler.current?.getBoundingClientRect();
    if (r) onSeek(Math.min(totalS, Math.max(0, (clientX - r.left - PAD) / pps)));
  };

  return (
    <div className="-mx-4 overflow-x-auto px-4 pb-1 [scrollbar-width:thin]" data-testid="clip-timeline">
      <div className="relative" style={{ width }} ref={ruler}>
        <div
          data-testid="clip-ruler"
          aria-hidden
          className="relative h-5 cursor-pointer text-[10px] text-gray-500 tabular-nums"
          onPointerDown={(e) => seekFrom(e.clientX)}
        >
          {Array.from({ length: ticks + 1 }, (_, s) =>
            s % tickEvery === 0 ? (
              <span key={s} className="absolute top-0 -translate-x-1/2" style={{ left: PAD + s * pps }}>
                {s}s
              </span>
            ) : null,
          )}
        </div>

        <div className="relative h-16 rounded-[10px] bg-white/[0.03]" role="listbox" aria-label="Segments" aria-orientation="horizontal">
          {t.segments.map((s, i) => {
            const tm = times[i]!;
            const src = sources[clipSourceKey(s)];
            const bad = problems.has(clipSourceKey(s));
            const selected = selection?.kind === "segment" && selection.id === s.id;
            const poster = src ? (src.kind === "image" ? src.url : src.poster) : null;
            return (
              <button
                key={s.id}
                type="button"
                role="option"
                aria-selected={selected}
                aria-label={`Segment ${i + 1}: ${src?.title ?? "missing source"}, ${s.durationS.toFixed(1)} seconds${s.transition === "fade" && i > 0 ? ", crossfade in" : ""}`}
                data-testid={`clip-segment-${s.id}`}
                onClick={() => {
                  onSelect({ kind: "segment", id: s.id });
                  onSeek(tm.startS + tm.fadeS);
                }}
                className={cn(
                  "group absolute top-0 h-16 overflow-hidden rounded-[10px] bg-gray-800 bg-cover bg-center text-left transition-shadow duration-100",
                  selected ? "z-10 shadow-[inset_0_0_0_1.5px_#fdfdfd]" : "shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)]",
                  bad && "shadow-[inset_0_0_0_1.5px_rgb(var(--destructive))]",
                  focusRing,
                )}
                style={{ left: PAD + tm.startS * pps, width: Math.max(10, s.durationS * pps - 2), backgroundImage: poster ? `url("${poster}")` : undefined }}
              >
                <span className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-transparent" />
                {tm.fadeS > 0 ? (
                  <span aria-hidden className="absolute inset-y-0 left-0 bg-gradient-to-r from-black/60 to-transparent" style={{ width: tm.fadeS * pps }} />
                ) : null}
                <span className="absolute bottom-1 left-1.5 flex items-center gap-1 text-[10px] font-medium text-white tabular-nums">
                  {bad ? <AlertTriangle className="size-3 text-destructive" aria-hidden /> : src?.kind === "video" ? <Film className="size-3" aria-hidden /> : null}
                  {s.durationS * pps > 34 ? `${s.durationS.toFixed(1)}s` : null}
                </span>
              </button>
            );
          })}
        </div>

        <div className="relative mt-1.5 h-7" role="listbox" aria-label="Text overlays" aria-orientation="horizontal">
          {t.overlays.map((o) => {
            const selected = selection?.kind === "overlay" && selection.id === o.id;
            return (
              <button
                key={o.id}
                type="button"
                role="option"
                aria-selected={selected}
                aria-label={`Text "${o.text.slice(0, 40)}", ${formatTime(o.startS)} to ${formatTime(o.endS)}`}
                data-testid={`clip-overlay-${o.id}`}
                onClick={() => {
                  onSelect({ kind: "overlay", id: o.id });
                  onSeek(o.startS);
                }}
                className={cn(
                  "absolute top-0 flex h-7 items-center gap-1 overflow-hidden rounded-[8px] bg-white/[0.09] px-1.5 text-[11px] whitespace-nowrap text-gray-200",
                  selected && "z-10 shadow-[inset_0_0_0_1.5px_#fdfdfd]",
                  focusRing,
                )}
                style={{ left: PAD + o.startS * pps, width: Math.max(12, (o.endS - o.startS) * pps - 2) }}
              >
                <Type className="size-3 shrink-0" aria-hidden />
                <span className="truncate">{o.text}</span>
              </button>
            );
          })}
        </div>

        <div
          aria-hidden
          data-testid="clip-playhead"
          className="pointer-events-none absolute top-0 bottom-0 z-20 w-[1.5px] bg-[#fdfdfd]"
          style={{ left: PAD + Math.min(time, totalS) * pps }}
        >
          <span className="absolute -top-0.5 -left-[3.5px] size-2 rounded-full bg-[#fdfdfd]" />
        </div>
      </div>
    </div>
  );
}
