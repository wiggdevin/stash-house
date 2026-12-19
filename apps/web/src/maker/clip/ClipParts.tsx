"use client";
import { CLIP_LIMITS, clipLayout, clipSourceKey, isRenderActive, type ClipSource, type ClipTimeline, type StashItem } from "@stash/schema";
import { useQueries } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, ArrowRight, Copy, Film, Trash2, Type, Volume2, VolumeX, Wand2, X } from "lucide-react";
import { useRef } from "react";
import type * as Y from "yjs";
import { fetchItem, itemQueryKey } from "@/canvas/CanvasNode";
import { cn } from "@/lib/cn";
import { FootBar } from "@/maker-canvas/panel-slot";
import { usePicks } from "../picks";
import type { ClipController, ClipView } from "./controller";
import * as E from "./timeline-edit";
import { focusRing, IconButton, NumberField, OutputMedia, RenderProgress, Section, Segmented } from "./ui";

export type Selection = { kind: "segment" | "overlay"; id: string } | null;
export const MEDIA_KINDS = new Set(["image", "video", "motion"]);
export const RECIPE_KINDS = new Set(["recipe", "editing-tactic"]);
export interface Picked { itemId: string; part: string | null; item: StashItem | null | undefined }
const PAD = 8;
const FPS = CLIP_LIMITS.fps.map((f) => ({ value: f, label: `${f} fps` }));
const OP_TEXT: Record<string, (o: Record<string, unknown>) => string> = {
  set_duration: (o) => `Each segment ${o.seconds}s`, fit_total: (o) => `Whole clip ${o.seconds}s`,
  set_transition: (o) => (o.transition === "fade" ? "Crossfade between segments" : "Hard cuts"),
  set_fit: (o) => (o.fit === "contain" ? "Fit media inside the frame" : "Fill the frame"),
  set_fps: (o) => `${o.fps} fps`, set_muted: (o) => (o.muted ? "Mute video sound" : "Keep video sound"),
  set_background: (o) => `Background ${o.hex}`, add_caption: (o) => `Caption "${String(o.text)}" (${o.position})`,
};

export function usePicked(canvasId: string): Picked[] {
  const picks = usePicks(canvasId);
  const results = useQueries({ queries: picks.map((p) => ({ queryKey: itemQueryKey(p.itemId), queryFn: ({ signal }: { signal: AbortSignal }) => fetchItem(p.itemId, signal), staleTime: 60_000 })) });
  return picks.map((p, i) => ({ itemId: p.itemId, part: p.part ?? null, item: results[i]?.data }));
}
export const clipKindOf = (p: Picked): "image" | "video" | null => !p.item?.kind ? null : p.item.kind === "video" || p.item.kind === "motion" ? "video" : p.item.kind === "image" || p.part?.startsWith("assets[") ? "image" : null;

export function Timeline({ timeline: t, sources, problems, time, selection, onSelect, onSeek }: { timeline: ClipTimeline; sources: Record<string, ClipSource>; problems: Set<string>; time: number; selection: Selection; onSelect: (s: Selection) => void; onSeek: (s: number) => void }) {
  const { segments: times, totalS } = clipLayout(t);
  const pps = Math.max(14, 330 / Math.max(totalS, 1));
  const ruler = useRef<HTMLDivElement>(null);
  const tickEvery = pps < 24 ? 5 : 1;
  return (
    <div className="-mx-4 overflow-x-auto px-4 pb-1 [scrollbar-width:thin]" data-testid="clip-timeline">
      <div className="relative" style={{ width: totalS * pps + PAD * 2 }} ref={ruler}>
        <div data-testid="clip-ruler" aria-hidden className="relative h-5 cursor-pointer text-[10px] text-gray-500 tabular-nums" onPointerDown={(e) => { const r = ruler.current?.getBoundingClientRect(); if (r) onSeek(Math.min(totalS, Math.max(0, (e.clientX - r.left - PAD) / pps))); }}>
          {Array.from({ length: Math.floor(totalS) + 1 }, (_, s) => s % tickEvery === 0 && <span key={s} className="absolute top-0 -translate-x-1/2" style={{ left: PAD + s * pps }}>{s}s</span>)}
        </div>
        <div className="relative h-16 rounded-[10px] bg-white/[0.03]" role="listbox" aria-label="Segments" aria-orientation="horizontal">
          {t.segments.map((s, i) => {
            const tm = times[i]!;
            const src = sources[clipSourceKey(s)];
            const bad = problems.has(clipSourceKey(s));
            const selected = selection?.kind === "segment" && selection.id === s.id;
            const poster = src ? (src.kind === "image" ? src.url : src.poster) : null;
            return (
              <button key={s.id} type="button" role="option" aria-selected={selected} aria-label={`Segment ${i + 1}: ${src?.title ?? "missing source"}, ${s.durationS.toFixed(1)} seconds${s.transition === "fade" && i > 0 ? ", crossfade in" : ""}`} data-testid={`clip-segment-${s.id}`} onClick={() => { onSelect({ kind: "segment", id: s.id }); onSeek(tm.startS + tm.fadeS); }} className={cn("group absolute top-0 h-16 overflow-hidden rounded-[10px] bg-gray-800 bg-cover bg-center text-left transition-shadow duration-100", selected ? "z-10 shadow-[inset_0_0_0_1.5px_#fdfdfd]" : "shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)]", bad && "shadow-[inset_0_0_0_1.5px_rgb(var(--destructive))]", focusRing)} style={{ left: PAD + tm.startS * pps, width: Math.max(10, s.durationS * pps - 2), backgroundImage: poster ? `url("${poster}")` : undefined }}>
                <span className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-transparent" />
                {tm.fadeS > 0 && <span aria-hidden className="absolute inset-y-0 left-0 bg-gradient-to-r from-black/60 to-transparent" style={{ width: tm.fadeS * pps }} />}
                <span className="absolute bottom-1 left-1.5 flex items-center gap-1 text-[10px] font-medium text-white tabular-nums">
                  {bad ? <AlertTriangle className="size-3 text-destructive" aria-hidden /> : src?.kind === "video" ? <Film className="size-3" aria-hidden /> : null}
                  {s.durationS * pps > 34 && `${s.durationS.toFixed(1)}s`}
                </span>
              </button>
            );
          })}
        </div>
        <div className="relative mt-1.5 h-7" role="listbox" aria-label="Text overlays" aria-orientation="horizontal">
          {t.overlays.map((o) => (
            <button key={o.id} type="button" role="option" aria-selected={selection?.kind === "overlay" && selection.id === o.id} aria-label={`Text "${o.text.slice(0, 40)}", ${E.formatTime(o.startS)} to ${E.formatTime(o.endS)}`} data-testid={`clip-overlay-${o.id}`} onClick={() => { onSelect({ kind: "overlay", id: o.id }); onSeek(o.startS); }} className={cn("absolute top-0 flex h-7 items-center gap-1 overflow-hidden rounded-[8px] bg-white/[0.09] px-1.5 text-[11px] whitespace-nowrap text-gray-200", selection?.kind === "overlay" && selection.id === o.id && "z-10 shadow-[inset_0_0_0_1.5px_#fdfdfd]", focusRing)} style={{ left: PAD + o.startS * pps, width: Math.max(12, (o.endS - o.startS) * pps - 2) }}>
              <Type className="size-3 shrink-0" aria-hidden /><span className="truncate">{o.text}</span>
            </button>
          ))}
        </div>
        <div aria-hidden data-testid="clip-playhead" className="pointer-events-none absolute top-0 bottom-0 z-20 w-[1.5px] bg-[#fdfdfd]" style={{ left: PAD + Math.min(time, totalS) * pps }}>
          <span className="absolute -top-0.5 -left-[3.5px] size-2 rounded-full bg-[#fdfdfd]" />
        </div>
      </div>
    </div>
  );
}

const ColorSwatch = ({ label, testId, value, onChange }: { label: string; testId: string; value: string; onChange: (hex: string) => void }) => (
  <label className={`relative size-7 shrink-0 overflow-hidden rounded-full shadow-[inset_0_0_0_1px_rgba(255,255,255,.2)] ${focusRing}`} style={{ background: value }}>
    <span className="sr-only">{label}</span>
    <input type="color" aria-label={label} data-testid={testId} value={value} className="absolute inset-0 cursor-pointer opacity-0" onChange={(e) => onChange(e.currentTarget.value.toLowerCase())} />
  </label>
);

export function Inspector({ c, timeline: t, sources, problems, selection, onSelect }: { c: ClipController; timeline: ClipTimeline; sources: Record<string, ClipSource>; problems: Map<string, string>; selection: Selection; onSelect: (s: Selection) => void }) {
  const seg = selection?.kind === "segment" ? t.segments.find((s) => s.id === selection.id) : undefined;
  const ov = selection?.kind === "overlay" ? t.overlays.find((o) => o.id === selection.id) : undefined;
  if (seg) {
    const [i, src, problem] = [t.segments.indexOf(seg), sources[clipSourceKey(seg)], problems.get(clipSourceKey(seg))];
    const video = src?.kind === "video";
    return (
      <Section title={`Segment ${i + 1}`} action={
        <div className="flex items-center">
          <IconButton label="Move earlier" data-testid="clip-seg-earlier" disabled={i === 0} onClick={() => c.edit((x) => x && E.moveSegment(x, seg.id, -1))}><ArrowLeft className="size-4" aria-hidden /></IconButton>
          <IconButton label="Move later" data-testid="clip-seg-later" disabled={i === t.segments.length - 1} onClick={() => c.edit((x) => x && E.moveSegment(x, seg.id, 1))}><ArrowRight className="size-4" aria-hidden /></IconButton>
          <IconButton label="Duplicate segment" data-testid="clip-seg-duplicate" onClick={() => c.edit((x) => x && E.duplicateSegment(x, seg.id))}><Copy className="size-4" aria-hidden /></IconButton>
          <IconButton label="Remove segment" data-testid="clip-seg-remove" disabled={t.segments.length <= 1} onClick={() => c.edit((x) => x && E.removeSegment(x, seg.id)) && onSelect(null)}><Trash2 className="size-4" aria-hidden /></IconButton>
        </div>
      }>
        <p className="truncate text-sm text-white" data-testid="clip-seg-title">{src?.title ?? "Missing source"}<span className="ml-1.5 text-xs text-gray-500">{src ? (video ? `video${src.durationS ? ` · ${src.durationS.toFixed(1)}s` : ""}` : "image") : ""}</span></p>
        {problem && <p role="alert" className="text-xs text-destructive" data-testid="clip-seg-problem">{problem}</p>}
        <div className="flex gap-2">
          <NumberField label="Length" unit="s" value={seg.durationS} min={0.2} max={CLIP_LIMITS.maxDurationS} testId="clip-seg-duration" onCommit={(v) => c.edit((x) => x && E.updateSegment(x, seg.id, { durationS: v }))} />
          {video && <NumberField label="Start in video" unit="s" value={seg.inS} min={0} max={src?.durationS ?? undefined} testId="clip-seg-in" onCommit={(v) => c.edit((x) => x && E.updateSegment(x, seg.id, { inS: v }))} />}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segmented label="Fit" testId="clip-seg-fit" value={seg.fit} options={[{ value: "cover", label: "Fill" }, { value: "contain", label: "Fit" }]} onChange={(fit) => c.edit((x) => x && E.updateSegment(x, seg.id, { fit }))} />
          {i > 0 && <Segmented label="Transition in" testId="clip-seg-transition" value={seg.transition} options={[{ value: "cut", label: "Cut" }, { value: "fade", label: "Crossfade" }]} onChange={(transition) => c.edit((x) => x && E.updateSegment(x, seg.id, { transition }))} />}
          {video && <IconButton label={seg.muted ? "Turn sound on" : "Mute sound"} aria-pressed={!seg.muted} data-testid="clip-seg-sound" onClick={() => c.edit((x) => x && E.updateSegment(x, seg.id, { muted: !seg.muted }))}>{seg.muted ? <VolumeX className="size-4" aria-hidden /> : <Volume2 className="size-4" aria-hidden />}</IconButton>}
        </div>
      </Section>
    );
  }
  if (ov) return (
    <Section title="Text" action={<IconButton label="Remove text" data-testid="clip-ov-remove" onClick={() => c.edit((x) => x && E.removeOverlay(x, ov.id)) && onSelect(null)}><Trash2 className="size-4" aria-hidden /></IconButton>}>
      <label className="flex flex-col gap-1 text-xs text-gray-400"><span>Words</span>
        <textarea key={ov.id + ov.text} defaultValue={ov.text} rows={2} maxLength={300} aria-label="Words" data-testid="clip-ov-text" className="resize-none rounded-[10px] bg-white/[0.06] px-2.5 py-1.5 text-sm text-white outline-none focus:ring-1 focus:ring-white/40" onBlur={(e) => { const v = e.currentTarget.value.trim(); if (v && v !== ov.text) c.edit((x) => x && E.updateOverlay(x, ov.id, { text: v })); }} />
      </label>
      <div className="flex gap-2">
        <NumberField label="From" unit="s" value={ov.startS} min={0} testId="clip-ov-start" onCommit={(v) => c.edit((x) => x && E.updateOverlay(x, ov.id, { startS: v }))} />
        <NumberField label="To" unit="s" value={ov.endS} min={0} testId="clip-ov-end" onCommit={(v) => c.edit((x) => x && E.updateOverlay(x, ov.id, { endS: v }))} />
        <NumberField label="Size" unit="px" step={1} value={ov.fontSize} min={8} max={400} testId="clip-ov-size" onCommit={(v) => c.edit((x) => x && E.updateOverlay(x, ov.id, { fontSize: v }))} />
      </div>
      <div className="flex items-center justify-between gap-2">
        <Segmented label="Position" testId="clip-ov-position" value={ov.position} options={[{ value: "top", label: "Top" }, { value: "center", label: "Middle" }, { value: "bottom", label: "Bottom" }]} onChange={(position) => c.edit((x) => x && E.updateOverlay(x, ov.id, { position }))} />
        <ColorSwatch label="Text colour" testId="clip-ov-color" value={ov.color} onChange={(color) => c.edit((x) => x && E.updateOverlay(x, ov.id, { color }), { merge: `ov-color-${ov.id}` })} />
      </div>
    </Section>
  );
  return (
    <Section title="Clip">
      <div className="flex items-center justify-between gap-2">
        <Segmented label="Frame rate" testId="clip-fps" value={t.fps} options={FPS} onChange={(fps) => c.edit((x) => x && E.setClipSettings(x, { fps }))} />
        <ColorSwatch label="Background colour" testId="clip-background" value={t.background} onChange={(background) => c.edit((x) => x && E.setClipSettings(x, { background }), { merge: "background" })} />
      </div>
      <p className="text-xs text-gray-500">{t.width}×{t.height} · {t.segments.length} segment{t.segments.length === 1 ? "" : "s"} · select a block to edit it.</p>
    </Section>
  );
}

export function RecipeSection({ c, view, picked }: { c: ClipController; view: ClipView; picked: Picked[] }) {
  const recipes = picked.filter((p) => p.item && RECIPE_KINDS.has(p.item.kind));
  const r = view.recipe;
  return (
    <Section title="Recipes">
      {!recipes.length ? <p className="text-xs text-gray-500" data-testid="clip-recipe-empty">Pick a recipe or editing tactic in the tray to apply its timing, transitions and captions here.</p> : (
        <ul className="flex flex-col gap-1" aria-label="Recipe picks">
          {recipes.map((p) => (
            <li key={p.itemId} className="flex h-9 items-center gap-2 rounded-[10px] px-2.5 hover:bg-white/[0.05]">
              <Wand2 className="size-3.5 shrink-0 text-gray-400" aria-hidden /><span className="min-w-0 flex-1 truncate text-sm text-white">{p.item!.title}</span>
              <span className="text-xs text-gray-500">{p.item!.kind === "recipe" ? "recipe" : "tactic"}</span>
              <button type="button" data-testid={`clip-recipe-preview-${p.itemId}`} aria-label={`Preview ${p.item!.title}`} disabled={r.busy} onClick={() => void c.previewRecipe(p.itemId)} className={`h-7 max-sm:h-11 rounded-full px-3 text-xs font-medium text-gray-200 shadow-[inset_0_0_0_1px_#2f2f2f] hover:bg-white/10 disabled:opacity-40 ${focusRing}`}>Preview</button>
            </li>
          ))}
        </ul>
      )}
      {r.itemId && (r.plan || r.error || r.busy) && (
        <div className="flex flex-col gap-2 rounded-[10px] bg-white/[0.04] p-3" data-testid="clip-recipe-plan" aria-live="polite">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-300">{r.busy ? "Reading recipe…" : "What would change"}</span>
            <IconButton label="Close recipe preview" data-testid="clip-recipe-close" className="size-6" onClick={() => c.closeRecipe()}><X className="size-3.5" aria-hidden /></IconButton>
          </div>
          {r.error && <p role="alert" className="text-xs text-destructive">{r.error}</p>}
          {r.plan && (
            <>
              <ul className="flex flex-col gap-1 text-xs">
                {r.plan.applied.map((a, i) => <li key={`a${i}`} className="text-white"><span className="text-gray-500">Step {a.step} · </span>{OP_TEXT[a.op.op]?.(a.op as Record<string, unknown>) ?? a.op.op}</li>)}
                {r.plan.skipped.map((s, i) => <li key={`s${i}`} className="text-gray-500">Step {s.step} skipped: {s.reason}</li>)}
              </ul>
              <button type="button" data-testid="clip-recipe-apply" disabled={r.busy || !r.plan.applied.length} onClick={() => void c.applyRecipe()} className={`h-8 max-sm:h-11 rounded-full bg-[#fdfdfd] px-3.5 text-sm font-medium text-[#0e0e0e] disabled:opacity-40 ${focusRing}`}>
                {r.plan.applied.length ? `Apply ${r.plan.applied.length} change${r.plan.applied.length === 1 ? "" : "s"}` : "Nothing to apply"}
              </button>
            </>
          )}
        </div>
      )}
    </Section>
  );
}

export function RenderBar({ doc, c, view, totalS, blocked }: { doc: Y.Doc; c: ClipController; view: ClipView; totalS: number; blocked: string | null }) {
  const job = view.job;
  const active = isRenderActive(job);
  const failed = job?.status === "failed" ? job.error : null;
  return (
    <FootBar doc={doc} inPlace="sticky bottom-0 z-10" className="flex flex-col gap-2 border-t border-white/[0.06] bg-[#151515] px-4 py-3" data-testid="clip-render">
      <div className="flex items-center gap-2">
        {view.renderStatus ? (
          <button type="button" data-testid="clip-render-check" disabled={view.renderStatus === "checking"} onClick={() => void c.checkRenderStatus()} className={`h-8 max-sm:h-11 flex-1 rounded-full bg-white/10 px-3.5 text-sm font-medium text-white disabled:opacity-40 ${focusRing}`}>{view.renderStatus === "checking" ? "Checking status…" : "Check status"}</button>
        ) : active ? (
          <RenderProgress status={job?.status} pct={Math.round((job?.progress ?? 0) * 100)} progressId="clip-render-progress" cancelId="clip-render-cancel" onCancel={() => void c.cancel()} />
        ) : (
          <button type="button" data-testid="clip-render-start" disabled={!!blocked || view.save === "conflict"} onClick={() => void c.render()} className={`h-8 max-sm:h-11 flex-1 rounded-full bg-[#fdfdfd] px-3.5 text-sm font-medium text-[#0e0e0e] transition-opacity duration-150 hover:bg-white disabled:opacity-40 ${focusRing}`}>
            {view.output ? "Render again" : "Render MP4"} <span className="text-[#0e0e0e]/55 tabular-nums">· {E.formatTime(totalS)}</span>
          </button>
        )}
      </div>
      {blocked && !active && <p className="text-xs text-gray-400" data-testid="clip-render-blocked">{blocked}</p>}
      {(view.renderStatus === "unknown" || view.renderError || failed) && <p role="alert" className="text-xs text-destructive" data-testid="clip-render-error">{view.renderStatus === "unknown" ? "The render status is unavailable." : view.renderError ?? `Render failed: ${failed}`}</p>}
    </FootBar>
  );
}

export const OutputSection = ({ view }: { view: ClipView }) => view.output ? (
  <Section title="Latest render"><OutputMedia prefix="clip" out={view.output} label="Rendered clip" staleText={view.output.rev < view.rev ? "older than your edits" : undefined} staleClass="text-amber-300/90" /></Section>
) : null;
