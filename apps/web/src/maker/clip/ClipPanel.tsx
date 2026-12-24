"use client";
import { frameChildren, setFrameMake } from "@stash/doc";
import { CLIP_LIMITS, clipLayout, clipSourceKey, isRenderActive, type ClipSource, type ClipTimeline, type FrameNode, type ItemSummary, type LayerNode, type StashItem } from "@stash/schema";
import { useQueries } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, ArrowRight, Clapperboard, Copy, Film, Layers, ListPlus, Loader2, Pause, Play, Plus, Redo2, RefreshCw, Trash2, Type, Undo2, Volume2, VolumeX, Wand2, X } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type * as Y from "yjs";
import { fetchItem, itemQueryKey } from "@/canvas/CanvasNode";
import { cn } from "@/lib/cn";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import { FootBar, PanelHeader } from "@/maker-canvas/panel-slot";
import { Button, EmptyState, Field, IconButton, Row, Swatch, Tooltip } from "@/ui";
import { usePicks } from "../picks";
import { clipApi, ClipHttpError, type ClipApi } from "./client";
import type { ClipController, ClipView } from "./controller";
import { Preview } from "./Preview";
import * as E from "./timeline-edit";
import { ActionMenu, isTypingTarget, NumberField, OutputMedia, RenderProgress, Section, Segmented } from "./ui";
import { useClip } from "./useClip";

type Selection = { kind: "segment" | "overlay"; id: string } | null;
interface Picked { itemId: string; part: string | null; item: StashItem | null | undefined }
const MEDIA_KINDS = new Set(["image", "video", "motion"]), RECIPE_KINDS = new Set(["recipe", "editing-tactic"]), PAD = 8;
const FPS = CLIP_LIMITS.fps.map((f) => ({ value: f, label: `${f} fps` }));
const SAVE_LABELS = { saved: "Saved", pending: "Unsaved", saving: "Saving", conflict: "Changed elsewhere", error: "Not saved" } as const;
const OP_TEXT: Record<string, (o: Record<string, unknown>) => string> = {
  set_duration: (o) => `Each segment ${o.seconds}s`, fit_total: (o) => `Whole clip ${o.seconds}s`,
  set_transition: (o) => (o.transition === "fade" ? "Crossfade between segments" : "Hard cuts"),
  set_fit: (o) => (o.fit === "contain" ? "Fit media inside the frame" : "Fill the frame"),
  set_fps: (o) => `${o.fps} fps`, set_muted: (o) => (o.muted ? "Mute video sound" : "Keep video sound"),
  set_background: (o) => `Background ${o.hex}`, add_caption: (o) => `Caption "${String(o.text)}" (${o.position})`,
};
const clipKindOf = (p: Picked): "image" | "video" | null => !p.item?.kind ? null : p.item.kind === "video" || p.item.kind === "motion" ? "video" : p.item.kind === "image" || p.part?.startsWith("assets[") ? "image" : null;
const ColorSwatch = ({ label, testId, value, onChange }: { label: string; testId: string; value: string; onChange: (hex: string) => void }) => (
  <label className="relative grid size-8 shrink-0 place-items-center rounded-control has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-white max-sm:size-11 pointer-coarse:size-11">
    <Swatch color={value} />
    <Tooltip label={label}>
      <input type="color" aria-label={label} data-testid={testId} value={value} className="absolute inset-0 size-full cursor-pointer opacity-0" onChange={(e) => onChange(e.currentTarget.value.toLowerCase())} />
    </Tooltip>
  </label>
);

function usePicked(canvasId: string): Picked[] {
  const picks = usePicks(canvasId);
  const results = useQueries({ queries: picks.map((p) => ({ queryKey: itemQueryKey(p.itemId), queryFn: ({ signal }: { signal: AbortSignal }) => fetchItem(p.itemId, signal), staleTime: 60_000 })) });
  return picks.map((p, i) => ({ itemId: p.itemId, part: p.part ?? null, item: results[i]?.data }));
}

function Timeline({ timeline: t, sources, problems, time, selection, onSelect, onSeek }: { timeline: ClipTimeline; sources: Record<string, ClipSource>; problems: Set<string>; time: number; selection: Selection; onSelect: (s: Selection) => void; onSeek: (s: number) => void }) {
  const { segments: times, totalS } = clipLayout(t), pps = Math.max(14, 330 / Math.max(totalS, 1)), ruler = useRef<HTMLDivElement>(null), tickEvery = pps < 32 ? 5 : 1;
  return (
    <div className="-mx-4 overflow-x-auto px-4 pb-1 [scrollbar-width:thin]" data-testid="clip-timeline">
      <div className="relative" style={{ width: totalS * pps + PAD * 2 }} ref={ruler}>
        <div
          data-testid="clip-ruler" aria-hidden className="relative h-5 cursor-pointer text-xs text-muted-foreground tabular-nums max-sm:h-11 pointer-coarse:h-11"
          onPointerDown={(e) => { const r = ruler.current?.getBoundingClientRect(); if (r) onSeek(Math.min(totalS, Math.max(0, (e.clientX - r.left - PAD) / pps))); }}
        >
          {Array.from({ length: Math.floor(totalS) + 1 }, (_, s) => s % tickEvery === 0 && <span key={s} className="absolute bottom-1 -translate-x-1/2" style={{ left: PAD + s * pps }}>{s}s</span>)}
        </div>
        <div className="relative h-16 rounded-row bg-surface" role="listbox" aria-label="Segments" aria-orientation="horizontal">
          {t.segments.map((s, i) => {
            const tm = times[i]!, key = clipSourceKey(s), src = sources[key], bad = problems.has(key), selected = selection?.kind === "segment" && selection.id === s.id;
            const poster = src ? (src.kind === "image" ? src.url : src.poster) : null, Mark = bad ? AlertTriangle : src?.kind === "video" ? Film : null;
            return (
              <Row
                key={s.id} role="option" aria-selected={selected} data-testid={`clip-segment-${s.id}`}
                aria-label={`Segment ${i + 1}: ${src?.title ?? "missing source"}, ${s.durationS.toFixed(1)} seconds${s.transition === "fade" && i > 0 ? ", crossfade in" : ""}`}
                onClick={() => (onSelect({ kind: "segment", id: s.id }), onSeek(tm.startS + tm.fadeS))}
                className={cn("absolute top-0 block h-16 min-h-0 w-auto overflow-hidden bg-gray-800 bg-cover bg-center p-0 focus-visible:z-10 actionable:hover:bg-gray-700", selected && "z-10")}
                style={{ left: PAD + tm.startS * pps, width: Math.max(10, s.durationS * pps - 2), backgroundImage: poster ? `url("${poster}")` : undefined }}
              >
                {tm.fadeS > 0 && <span aria-hidden className="absolute inset-y-0 left-0 bg-black/40" style={{ width: tm.fadeS * pps }} />}
                <span className="absolute inset-x-0 bottom-0 flex h-5 items-center gap-1 bg-black/70 px-1.5 text-xs font-medium whitespace-nowrap text-white tabular-nums">
                  {Mark && <Mark className={cn("size-3 shrink-0", bad && "text-destructive")} aria-hidden />}{s.durationS * pps > (Mark ? 56 : 40) && `${s.durationS.toFixed(1)}s`}
                </span>
                {bad && selected && <span aria-hidden className="pointer-events-none absolute inset-0.5 rounded-row ring-2 ring-destructive ring-inset" />}
                <span aria-hidden className={cn("pointer-events-none absolute inset-0 rounded-row ring-inset", selected ? "ring-2 ring-white" : bad ? "ring-2 ring-destructive" : "ring-1 ring-white/10")} />
              </Row>
            );
          })}
        </div>
        <div className="relative mt-1.5 h-7 max-sm:h-11 pointer-coarse:h-11" role="listbox" aria-label="Text overlays" aria-orientation="horizontal">
          {t.overlays.map((o) => {
            const on = selection?.kind === "overlay" && selection.id === o.id;
            return (
              <Row
                key={o.id} role="option" aria-selected={on} data-testid={`clip-overlay-${o.id}`}
                aria-label={`Text "${o.text.slice(0, 40)}", ${E.formatTime(o.startS)} to ${E.formatTime(o.endS)}`}
                onClick={() => (onSelect({ kind: "overlay", id: o.id }), onSeek(o.startS))}
                className={cn("absolute top-0 h-full min-h-0 w-auto gap-1 overflow-hidden bg-gray-800 px-1.5 py-0 text-xs whitespace-nowrap focus-visible:z-10 actionable:hover:bg-gray-700", on && "z-10")}
                style={{ left: PAD + o.startS * pps, width: Math.max(12, (o.endS - o.startS) * pps - 2) }}
              >
                <Type className="size-3 shrink-0" aria-hidden /><span className="truncate">{o.text}</span>
                {on && <span aria-hidden className="pointer-events-none absolute inset-0 rounded-row ring-2 ring-white ring-inset" />}
              </Row>
            );
          })}
        </div>
        <div aria-hidden data-testid="clip-playhead" className="pointer-events-none absolute top-0 bottom-0 z-20 w-0.5 -translate-x-1/2 bg-white" style={{ left: PAD + Math.min(time, totalS) * pps }}>
          <span className="absolute -top-0.5 left-1/2 size-2 -translate-x-1/2 rounded-control bg-white" />
        </div>
      </div>
    </div>
  );
}

function ClipInspector({ c, timeline: t, sources, problems, selection, onSelect }: { c: ClipController; timeline: ClipTimeline; sources: Record<string, ClipSource>; problems: Map<string, string>; selection: Selection; onSelect: (s: Selection) => void }) {
  const seg = selection?.kind === "segment" ? t.segments.find((s) => s.id === selection.id) : undefined;
  const ov = selection?.kind === "overlay" ? t.overlays.find((o) => o.id === selection.id) : undefined;
  if (seg) {
    const i = t.segments.indexOf(seg), key = clipSourceKey(seg), src = sources[key], problem = problems.get(key), video = src?.kind === "video";
    const upd = (p: Parameters<typeof E.updateSegment>[2]) => c.edit((x) => x && E.updateSegment(x, seg.id, p));
    return (
      <Section title={`Segment ${i + 1}`} action={
        <ActionMenu label="Segment actions" testId="clip-seg-menu" actions={[
          { label: "Move earlier", icon: ArrowLeft, testId: "clip-seg-earlier", disabled: i === 0, keepOpen: true, onSelect: () => c.edit((x) => x && E.moveSegment(x, seg.id, -1)) },
          { label: "Move later", icon: ArrowRight, testId: "clip-seg-later", disabled: i === t.segments.length - 1, keepOpen: true, onSelect: () => c.edit((x) => x && E.moveSegment(x, seg.id, 1)) },
          { label: "Duplicate segment", icon: Copy, testId: "clip-seg-duplicate", onSelect: () => c.edit((x) => x && E.duplicateSegment(x, seg.id)) },
          { label: "Remove segment", icon: Trash2, testId: "clip-seg-remove", disabled: t.segments.length <= 1, onSelect: () => c.edit((x) => x && E.removeSegment(x, seg.id)) && onSelect(null) },
        ]} />
      }>
        <p className="flex gap-2 text-sm text-white" data-testid="clip-seg-title">
          <span className="truncate">{src?.title ?? "Missing source"}</span>
          {video && !!src.durationS && <span className="shrink-0 text-muted-foreground tabular-nums">{src.durationS.toFixed(1)}s</span>}
        </p>
        {problem && <p role="alert" className="text-xs text-destructive" data-testid="clip-seg-problem">{problem}</p>}
        <div className="flex gap-2">
          <NumberField label="Length" unit="s" value={seg.durationS} min={0.2} max={CLIP_LIMITS.maxDurationS} testId="clip-seg-duration" onCommit={(durationS) => upd({ durationS })} />
          {video && <NumberField label="Start in video" unit="s" value={seg.inS} min={0} max={src?.durationS ?? undefined} testId="clip-seg-in" onCommit={(inS) => upd({ inS })} />}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segmented label="Fit" testId="clip-seg-fit" value={seg.fit} options={[{ value: "cover", label: "Fill" }, { value: "contain", label: "Fit" }]} onChange={(fit) => upd({ fit })} />
          {i > 0 && <Segmented label="Transition in" testId="clip-seg-transition" value={seg.transition} options={[{ value: "cut", label: "Cut" }, { value: "fade", label: "Crossfade" }]} onChange={(transition) => upd({ transition })} />}
          {video && <IconButton label={seg.muted ? "Turn sound on" : "Mute sound"} icon={seg.muted ? VolumeX : Volume2} pressed={!seg.muted} data-testid="clip-seg-sound" onClick={() => upd({ muted: !seg.muted })} />}
        </div>
      </Section>
    );
  }
  if (ov) {
    const upd = (p: Parameters<typeof E.updateOverlay>[2], opts?: { merge?: string }) => c.edit((x) => x && E.updateOverlay(x, ov.id, p), opts);
    return (
      <Section title="Text" action={<IconButton label="Remove text" icon={Trash2} data-testid="clip-ov-remove" onClick={() => c.edit((x) => x && E.removeOverlay(x, ov.id)) && onSelect(null)} />}>
        <Field
          as="textarea" key={ov.id + ov.text} label="Words" defaultValue={ov.text} rows={2} maxLength={300} data-testid="clip-ov-text" className="resize-none sm:text-sm"
          onBlur={(e) => { const v = e.currentTarget.value.trim(); if (v && v !== ov.text) upd({ text: v }); }}
        />
        <div className="flex gap-2">
          <NumberField label="From" unit="s" value={ov.startS} min={0} testId="clip-ov-start" onCommit={(startS) => upd({ startS })} />
          <NumberField label="To" unit="s" value={ov.endS} min={0} testId="clip-ov-end" onCommit={(endS) => upd({ endS })} />
          <NumberField label="Size" unit="px" step={1} value={ov.fontSize} min={8} max={400} testId="clip-ov-size" onCommit={(fontSize) => upd({ fontSize })} />
        </div>
        <div className="flex items-center justify-between gap-2">
          <Segmented label="Position" testId="clip-ov-position" value={ov.position} options={[{ value: "top", label: "Top" }, { value: "center", label: "Middle" }, { value: "bottom", label: "Bottom" }]} onChange={(position) => upd({ position })} />
          <ColorSwatch label="Text colour" testId="clip-ov-color" value={ov.color} onChange={(color) => upd({ color }, { merge: `ov-color-${ov.id}` })} />
        </div>
      </Section>
    );
  }
  return (
    <Section title="Clip" action={<span className="text-xs text-muted-foreground tabular-nums">{t.width}×{t.height}</span>}>
      <div className="flex items-center justify-between gap-2">
        <Segmented label="Frame rate" testId="clip-fps" value={t.fps} options={FPS} onChange={(fps) => c.edit((x) => x && E.setClipSettings(x, { fps }))} />
        <ColorSwatch label="Background colour" testId="clip-background" value={t.background} onChange={(background) => c.edit((x) => x && E.setClipSettings(x, { background }), { merge: "background" })} />
      </div>
    </Section>
  );
}

function RecipeSection({ c, view, picked }: { c: ClipController; view: ClipView; picked: Picked[] }) {
  const recipes = picked.filter((p) => p.item && RECIPE_KINDS.has(p.item.kind)), r = view.recipe;
  return (
    <Section title="Recipes">
      {!recipes.length ? <p className="text-sm text-muted-foreground" data-testid="clip-recipe-empty">Drop a recipe here or pick one in the tray.</p> : (
        <ul className="-mx-3 flex flex-col" aria-label="Recipe picks">
          {recipes.map((p) => (
            <li key={p.itemId}>
              <Row data-testid={`clip-recipe-preview-${p.itemId}`} aria-label={`Preview ${p.item!.title}`} disabled={r.busy} onClick={() => void c.previewRecipe(p.itemId)}>
                <Wand2 className="size-4 shrink-0" aria-hidden /><span className="min-w-0 flex-1 truncate">{p.item!.title}</span>
                <span className="text-xs text-muted-foreground">{p.item!.kind === "recipe" ? "recipe" : "tactic"}</span>
              </Row>
            </li>
          ))}
        </ul>
      )}
      {r.itemId && (r.plan || r.error || r.busy) && (
        <div className="flex flex-col gap-2 rounded-row bg-surface p-3" data-testid="clip-recipe-plan" aria-live="polite">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">{r.busy ? "Reading recipe…" : "What would change"}</span>
            <IconButton label="Close recipe preview" icon={X} data-testid="clip-recipe-close" onClick={() => c.closeRecipe()} />
          </div>
          {r.error && <p role="alert" className="text-xs text-destructive">{r.error}</p>}
          {r.plan && (
            <>
              <ul className="flex flex-col gap-1 text-xs">
                {r.plan.applied.map((a, i) => <li key={`a${i}`} className="text-white"><span className="text-muted-foreground">Step {a.step} · </span>{OP_TEXT[a.op.op]?.(a.op as Record<string, unknown>) ?? a.op.op}</li>)}
                {r.plan.skipped.map((s, i) => <li key={`s${i}`} className="text-muted-foreground">Step {s.step} skipped: {s.reason}</li>)}
              </ul>
              <Button variant="secondary" data-testid="clip-recipe-apply" disabled={r.busy || !r.plan.applied.length} onClick={() => void c.applyRecipe()}>
                {r.plan.applied.length ? `Apply ${r.plan.applied.length} change${r.plan.applied.length === 1 ? "" : "s"}` : "Nothing to apply"}
              </Button>
            </>
          )}
        </div>
      )}
    </Section>
  );
}

function RenderBar({ doc, c, view, blocked }: { doc: Y.Doc; c: ClipController; view: ClipView; blocked: string | null }) {
  const job = view.job, active = isRenderActive(job), failed = job?.status === "failed" ? job.error : null;
  return (
    <FootBar doc={doc} inPlace="sticky bottom-0 z-10" className="flex flex-col gap-2 border-t border-white/10 bg-raised px-4 py-3" data-testid="clip-render">
      <div className="flex items-center gap-2">
        {view.renderStatus ? (
          <Button variant="secondary" className="flex-1" busy={view.renderStatus === "checking"} data-testid="clip-render-check" onClick={() => void c.checkRenderStatus()}>{view.renderStatus === "checking" ? "Checking status…" : "Check status"}</Button>
        ) : active ? (
          <RenderProgress status={job?.status} pct={Math.round((job?.progress ?? 0) * 100)} progressId="clip-render-progress" cancelId="clip-render-cancel" onCancel={() => void c.cancel()} />
        ) : (
          <Button className="flex-1" data-testid="clip-render-start" disabled={!!blocked || view.save === "conflict"} onClick={() => void c.render()}>{view.output ? "Render again" : "Render MP4"}</Button>
        )}
      </div>
      {blocked && !active && <p className="text-xs text-muted-foreground" data-testid="clip-render-blocked">{blocked}</p>}
      {(view.renderStatus === "unknown" || view.renderError || failed) && <p role="alert" className="text-xs text-destructive" data-testid="clip-render-error">{view.renderStatus === "unknown" ? "The render status is unavailable." : view.renderError ?? `Render failed: ${failed}`}</p>}
    </FootBar>
  );
}

function usePlayback(totalS: number) {
  const [time, setTime] = useState(0), [playing, setPlaying] = useState(false), last = useRef<number | null>(null), timeRef = useRef(0);
  timeRef.current = time;
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = (now: number) => {
      const n = Math.min(totalS, timeRef.current + (last.current == null ? 0 : (now - last.current) / 1000));
      last.current = now; timeRef.current = n; setTime(n);
      if (n >= totalS) setPlaying(false); else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); last.current = null; };
  }, [playing, totalS]);
  useEffect(() => setTime((t) => Math.min(t, totalS)), [totalS]);
  return {
    time, playing,
    toggle: useCallback(() => setPlaying((p) => { if (!p) setTime((t) => (t >= totalS - 0.05 ? 0 : t)); return !p; }), [totalS]),
    seek: useCallback((s: number) => setTime(Math.min(totalS, Math.max(0, s))), [totalS]),
    pause: () => setPlaying(false),
  };
}

function Shell({ title, children, status }: { title: string; children: ReactNode; status?: ReactNode }) {
  const embedded = useContext(PanelHeader), [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;
  return (
    <aside aria-label={`Clip: ${title}`} data-testid="clip-panel" data-hotkey-boundary="" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()} className="mx-2 my-2 flex flex-col overflow-hidden rounded-card bg-raised text-white ring-1 ring-white/10">
      {embedded ? (status && <div className="flex justify-end px-3 py-2">{status}</div>) : (
        <header className="flex h-12 shrink-0 items-center gap-2 pr-2 pl-4">
          <Clapperboard className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <h2 className="min-w-0 flex-1 truncate text-sm2 font-medium" data-testid="clip-title">{title}</h2>
          {status}
        </header>
      )}
      <div>{children}</div>
    </aside>
  );
}

const Banner = ({ tone, children, action, testId }: { tone: "error" | "info"; children: ReactNode; action?: ReactNode; testId: string }) => (
  <div role={tone === "error" ? "alert" : "status"} data-testid={testId} className={cn("mx-4 mb-3 flex items-center gap-2 rounded-row px-3 py-2 text-xs", tone === "error" ? "bg-destructive/12 text-destructive" : "bg-surface text-foreground")}>
    <span className="min-w-0 flex-1 py-1 break-words">{children}</span>{action}
  </div>
);
const mediaDrop = (items: ItemSummary[], apply: (segments: E.NewSegment[]) => void) =>
  items.some((item) => !MEDIA_KINDS.has(item.kind)) ? "Drop images or videos here." : void apply(items.map((item) => ({ itemId: item.id, part: null, kind: item.kind === "image" ? "image" : "video" })));

function Editor({ doc, c, view, picked }: { doc: Y.Doc; c: ClipController; view: ClipView; picked: Picked[] }) {
  const t = view.history.present!, totalS = E.totalSeconds(t), pb = usePlayback(totalS), [selection, setSelection] = useState<Selection>(null);
  const problemMap = new Map(view.problems.map((p) => [`${p.itemId}#${p.part ?? ""}`, p.reason])), media = picked.filter((p) => clipKindOf(p));
  const sel = selection && (selection.kind === "segment" ? t.segments : t.overlays).some((x) => x.id === selection.id) ? selection : null;
  const blocked = view.problems.length ? `${view.problems.length} source${view.problems.length === 1 ? "" : "s"} cannot be rendered: ${view.problems[0]!.reason}. Remove or replace ${view.problems.length === 1 ? "it" : "them"} to render.` : null;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!(e.key === "Escape" && !sel)) e.stopPropagation();
    if (isTypingTarget(e.target)) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? c.redo() : c.undo(); }
    else if (e.key === " " && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); pb.toggle(); }
    else if ((e.key === "Delete" || e.key === "Backspace") && sel && !(e.target instanceof HTMLButtonElement && !e.target.closest('[data-testid="clip-timeline"]'))) {
      e.preventDefault();
      if (c.edit((x) => x && (sel.kind === "segment" ? E.removeSegment(x, sel.id) : E.removeOverlay(x, sel.id)))) setSelection(null);
    } else if (e.key === "Escape" && sel) setSelection(null);
  };

  return (
    <div onKeyDown={onKeyDown} className="flex min-h-full flex-col" data-testid="clip-editor">
      {view.save === "conflict" && <Banner tone="error" testId="clip-conflict" action={<Button variant="secondary" size="sm" icon={RefreshCw} data-testid="clip-reload" onClick={() => void c.reload()}>Reload</Button>}>This clip changed elsewhere. Reloading drops unsaved edits.</Banner>}
      {view.save === "error" && <Banner tone="error" testId="clip-save-error" action={<Button variant="secondary" size="sm" data-testid="clip-save-retry" onClick={() => void c.flush()}>Retry</Button>}>{view.saveError}</Banner>}
      {view.notice && <Banner tone="info" testId="clip-notice" action={<IconButton label="Dismiss" icon={X} data-testid="clip-notice-dismiss" onClick={() => c.clearNotice()} />}>{view.notice}</Banner>}
      <div className="px-4"><Preview timeline={t} sources={view.sources} time={pb.time} playing={pb.playing} /></div>
      <ItemDrop label="Append clip media" onItems={(items) => mediaDrop(items, (segments) => c.edit((x) => x && E.appendSegments(x, segments)))}>
        <div className="flex items-center gap-1 px-4 pt-3 pb-1">
          <IconButton label={pb.playing ? "Pause" : "Play"} icon={pb.playing ? Pause : Play} variant="secondary" data-testid="clip-play" onClick={pb.toggle} />
          <span className="px-2 text-xs text-white tabular-nums" data-testid="clip-time">{E.formatTime(pb.time)} <span className="text-muted-foreground">/ {E.formatTime(totalS)}</span></span>
          <span className="flex-1" />
          <IconButton
            label="Add text at the playhead" icon={Type} data-testid="clip-add-text"
            onClick={() => { let id: string | null = null; if (c.edit((x) => { const r = x && E.addOverlay(x, pb.time); if (r && "timeline" in r) id = r.timeline.overlays.at(-1)!.id; return r; }) && id) setSelection({ kind: "overlay", id }); }}
          />
          <IconButton
            label={media.length ? `Add ${media.length} tray pick${media.length === 1 ? "" : "s"} to the end` : "Add tray picks (pick images or videos first)"} icon={Plus} data-testid="clip-add-picks" disabled={!media.length}
            onClick={() => c.edit((x) => x && E.appendSegments(x, media.map((p) => ({ itemId: p.itemId, part: p.part, kind: clipKindOf(p) }))))}
          />
        </div>
        <div className="px-4 pb-3"><Timeline timeline={t} sources={view.sources} problems={new Set(problemMap.keys())} time={pb.time} selection={sel} onSelect={setSelection} onSeek={(s) => (pb.pause(), pb.seek(s))} /></div>
      </ItemDrop>
      <ClipInspector c={c} timeline={t} sources={view.sources} problems={problemMap} selection={sel} onSelect={setSelection} />
      <ItemDrop label="Preview recipe" onItems={([item, ...others]) => (!item || others.length || !RECIPE_KINDS.has(item.kind) ? "Drop one recipe or editing tactic." : void c.previewRecipe(item.id))}><RecipeSection c={c} view={view} picked={picked} /></ItemDrop>
      {view.output && <Section title="Latest render"><OutputMedia prefix="clip" out={view.output} label="Rendered clip" staleText={view.output.rev < view.rev ? "older than your edits" : undefined} /></Section>}
      <span className="flex-1" />
      <RenderBar doc={doc} c={c} view={view} blocked={blocked} />
    </div>
  );
}

function MakeView({ doc, makeId, frame, layers, canvasId, api }: { doc: Y.Doc; makeId: string; frame: FrameNode; layers: LayerNode[]; canvasId: string; api: ClipApi }) {
  const { c, view } = useClip(doc, makeId, api), picked = usePicked(canvasId), media = picked.filter((p) => clipKindOf(p));
  return (
    <Shell title={view.make?.title ?? String(frame.name ?? "Clip")} status={view.phase === "ready" && view.history.present ? (
      <span className="relative flex items-center gap-1">
        <span data-testid="clip-save-state" data-state={view.save} aria-live="polite" className={view.save === "saved" ? "sr-only" : cn("px-1.5 text-xs whitespace-nowrap", view.save === "error" || view.save === "conflict" ? "text-destructive" : "text-muted-foreground")}>
          {view.save === "saving" && <Loader2 className="mr-1 inline size-3 motion-safe:animate-spin" aria-hidden />}{SAVE_LABELS[view.save]}
        </span>
        <IconButton label="Undo" icon={Undo2} data-testid="clip-undo" disabled={!c.canUndo || view.save === "conflict"} onClick={() => c.undo()} />
        <IconButton label="Redo" icon={Redo2} data-testid="clip-redo" disabled={!c.canRedo || view.save === "conflict"} onClick={() => c.redo()} />
      </span>
    ) : null}>
      {view.phase === "loading" ? (
        <div className="flex flex-col gap-stack p-4" data-testid="clip-loading" aria-busy="true">
          <div className="aspect-video rounded-row bg-white/5 motion-safe:animate-pulse" />
          <div className="h-16 rounded-row bg-white/5 motion-safe:animate-pulse" />
          <span className="sr-only">Loading the clip</span>
        </div>
      ) : view.phase === "error" ? (
        <div className="flex flex-col items-start gap-stack p-4" data-testid="clip-load-error">
          <p role="alert" className="text-sm text-foreground">{view.unavailable ? "The clip editor cannot reach its service in this build. " : "The clip could not be loaded. "}<span className="text-muted-foreground">{view.loadError}</span></p>
          <Button variant="secondary" data-testid="clip-retry" onClick={() => void c.load()}>Try again</Button>
        </div>
      ) : view.history.present ? <Editor doc={doc} c={c} view={view} picked={picked} /> : (
        <ItemDrop label="Start clip with media" onItems={(items) => mediaDrop(items, (segments) => c.edit(() => E.newTimeline(frame, segments)))}>
          <div className="flex flex-col gap-2 p-4" data-testid="clip-start">
            <h3 className="text-base font-medium">Start the clip</h3>
            <Row data-testid="clip-start-frame" disabled={!layers.length} className="bg-surface text-white" onClick={() => c.edit(() => E.newTimeline(frame, E.segmentsFromLayers(layers)))}>
              <Layers className="size-4 shrink-0" aria-hidden /><span className="min-w-0 flex-1">From this frame</span>
              <span className="text-xs text-muted-foreground">{layers.length ? `${layers.length} layer${layers.length === 1 ? "" : "s"}` : "no media layers"}</span>
            </Row>
            <Row data-testid="clip-start-picks" disabled={!media.length} className="bg-surface text-white" onClick={() => c.edit(() => E.newTimeline(frame, media.map((p) => ({ itemId: p.itemId, part: p.part, kind: clipKindOf(p) }))))}>
              <ListPlus className="size-4 shrink-0" aria-hidden /><span className="min-w-0 flex-1">From tray picks</span>
              <span className="text-xs text-muted-foreground">{media.length ? `${media.length} image${media.length === 1 ? "" : "s"} or video${media.length === 1 ? "" : "s"}` : "none picked"}</span>
            </Row>
            {view.notice && <p role="alert" className="text-xs text-destructive">{view.notice}</p>}
          </div>
        </ItemDrop>
      )}
    </Shell>
  );
}

function NoMake({ canvasId, doc, frame, api }: { canvasId: string; doc: Y.Doc; frame: FrameNode; api: ClipApi }) {
  const [busy, setBusy] = useState(false), [err, setErr] = useState<{ text: string; unavailable: boolean } | null>(null), title = String(frame.name ?? "Clip");
  const start = async () => {
    setBusy(true); setErr(null);
    try { setFrameMake(doc, frame.id, (await api.createMake({ canvasId, frameId: frame.id, title })).id, "local-user"); }
    catch (e) { const he = e instanceof ClipHttpError ? e : null; setErr({ text: he?.message ?? "Something went wrong.", unavailable: !!he?.unavailable }); }
    finally { setBusy(false); }
  };
  return (
    <Shell title={title}>
      <div className="px-4" data-testid="clip-no-make">
        <EmptyState action={
          <>
            <Button busy={busy} data-testid="clip-create" onClick={() => void start()}>{busy ? "Starting…" : "Start clip"}</Button>
            {err && <p role="alert" className="text-xs text-destructive" data-testid="clip-create-error">{err.unavailable ? "Clips cannot be created in this build yet (the makes service is not built). " : ""}{err.text}</p>}
          </>
        }><p className="text-base font-medium text-foreground">Make this frame a clip</p></EmptyState>
      </div>
    </Shell>
  );
}

export function ClipPanel({ canvasId, doc, frame, api = clipApi }: { canvasId: string; doc: Y.Doc; frame: FrameNode; api?: ClipApi }) {
  const layers = frameChildren(doc, frame.id).filter((n): n is LayerNode => n.type === "layer");
  return frame.makeId ? <MakeView key={frame.makeId} doc={doc} makeId={frame.makeId} frame={frame} layers={layers} canvasId={canvasId} api={api} /> : <NoMake canvasId={canvasId} doc={doc} frame={frame} api={api} />;
}
