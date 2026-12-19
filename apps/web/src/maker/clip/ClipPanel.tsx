"use client";
import { frameChildren, setFrameMake } from "@stash/doc";
import type { FrameNode, ItemSummary, LayerNode } from "@stash/schema";
import { Clapperboard, Layers, ListPlus, Loader2, Pause, Play, Plus, Redo2, RefreshCw, Type, Undo2, X } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type * as Y from "yjs";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import { PanelHeader } from "@/maker-canvas/panel-slot";
import { clipApi, ClipHttpError, type ClipApi } from "./client";
import { clipKindOf, Inspector, MEDIA_KINDS, OutputSection, RECIPE_KINDS, RecipeSection, RenderBar, Timeline, usePicked, type Picked, type Selection } from "./ClipParts";
import type { ClipController, ClipView } from "./controller";
import { Preview } from "./Preview";
import * as E from "./timeline-edit";
import { focusRing, IconButton, isTypingTarget } from "./ui";
import { useClip } from "./useClip";

const SAVE_LABELS = { saved: "Saved", pending: "Unsaved", saving: "Saving", conflict: "Changed elsewhere", error: "Not saved" } as const;

function usePlayback(totalS: number) {
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [last, timeRef] = [useRef<number | null>(null), useRef(0)];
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
  const toggle = useCallback(() => setPlaying((p) => { if (!p) setTime((t) => (t >= totalS - 0.05 ? 0 : t)); return !p; }), [totalS]);
  const seek = useCallback((s: number) => setTime(Math.min(totalS, Math.max(0, s))), [totalS]);
  return { time, playing, toggle, seek, pause: () => setPlaying(false) };
}

function Shell({ title, children, status }: { title: string; children: ReactNode; status?: ReactNode }) {
  const embedded = useContext(PanelHeader);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;
  return (
    <aside aria-label={`Clip: ${title}`} data-testid="clip-panel" data-hotkey-boundary="" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()} className="mx-2 my-2 flex flex-col overflow-hidden rounded-2xl bg-[#151515] text-white ring-1 ring-white/[0.06]">
      {embedded ? (status && <div className="flex justify-end px-3 py-2">{status}</div>) : (
        <header className="flex h-12 shrink-0 items-center gap-2 pr-2 pl-4"><Clapperboard className="size-4 shrink-0 text-gray-400" aria-hidden /><h2 className="min-w-0 flex-1 truncate text-sm2 font-medium" data-testid="clip-title">{title}</h2>{status}</header>
      )}
      <div>{children}</div>
    </aside>
  );
}

const Banner = ({ tone, children, action, testId }: { tone: "error" | "info"; children: ReactNode; action?: ReactNode; testId: string }) => (
  <div role={tone === "error" ? "alert" : "status"} data-testid={testId} className={`mx-4 mb-3 flex items-start gap-2 rounded-[10px] px-3 py-2 text-xs ${tone === "error" ? "bg-destructive/15 text-red-200" : "bg-white/[0.06] text-gray-200"}`}><span className="flex-1 py-1">{children}</span>{action}</div>
);

const mediaDrop = (items: ItemSummary[], apply: (segments: E.NewSegment[]) => void) =>
  items.some((item) => !MEDIA_KINDS.has(item.kind)) ? "Drop images or videos here." : void apply(items.map((item) => ({ itemId: item.id, part: null, kind: item.kind === "image" ? "image" : "video" })));

function Editor({ doc, c, view, picked }: { doc: Y.Doc; c: ClipController; view: ClipView; picked: Picked[] }) {
  const t = view.history.present!;
  const totalS = E.totalSeconds(t);
  const pb = usePlayback(totalS);
  const [selection, setSelection] = useState<Selection>(null);
  const problemMap = new Map(view.problems.map((p) => [`${p.itemId}#${p.part ?? ""}`, p.reason]));
  const media = picked.filter((p) => clipKindOf(p));
  const sel = selection && (selection.kind === "segment" ? t.segments : t.overlays).some((x) => x.id === selection.id) ? selection : null;
  const blocked = view.problems.length ? `${view.problems.length} source${view.problems.length === 1 ? "" : "s"} cannot be rendered: ${view.problems[0]!.reason}. Remove or replace ${view.problems.length === 1 ? "it" : "them"} to render.` : null;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!(e.key === "Escape" && !sel)) e.stopPropagation();
    if (isTypingTarget(e.target)) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? c.redo() : c.undo(); }
    else if (e.key === " " && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); pb.toggle(); }
    else if ((e.key === "Delete" || e.key === "Backspace") && sel) {
      if (e.target instanceof HTMLButtonElement && !e.target.closest('[data-testid="clip-timeline"]')) return;
      e.preventDefault();
      if (c.edit((x) => x && (sel.kind === "segment" ? E.removeSegment(x, sel.id) : E.removeOverlay(x, sel.id)))) setSelection(null);
    } else if (e.key === "Escape" && sel) setSelection(null);
  };

  return (
    <div onKeyDown={onKeyDown} className="flex min-h-full flex-col" data-testid="clip-editor">
      {view.save === "conflict" && <Banner tone="error" testId="clip-conflict" action={<button type="button" data-testid="clip-reload" onClick={() => void c.reload()} className={`flex h-7 max-sm:h-11 items-center gap-1 rounded-full bg-white/90 px-3 font-medium text-[#0e0e0e] ${focusRing}`}><RefreshCw className="size-3" aria-hidden /> Reload</button>}>This clip changed somewhere else (another tab or the agent). Reload to continue; edits made here since the last save are dropped.</Banner>}
      {view.save === "error" && <Banner tone="error" testId="clip-save-error" action={<button type="button" data-testid="clip-save-retry" onClick={() => void c.flush()} className={`h-7 max-sm:h-11 rounded-full px-3 font-medium text-white shadow-[inset_0_0_0_1px_rgba(255,255,255,.3)] ${focusRing}`}>Retry</button>}>{view.saveError}</Banner>}
      {view.notice && <Banner tone="info" testId="clip-notice" action={<IconButton label="Dismiss" data-testid="clip-notice-dismiss" className="size-6" onClick={() => c.clearNotice()}><X className="size-3.5" aria-hidden /></IconButton>}>{view.notice}</Banner>}
      <div className="px-4"><Preview timeline={t} sources={view.sources} time={pb.time} playing={pb.playing} /></div>
      <ItemDrop label="Append clip media" onItems={(items) => mediaDrop(items, (segments) => c.edit((x) => x && E.appendSegments(x, segments)))}>
        <div className="flex items-center gap-1 px-3 pt-2 pb-1">
          <IconButton label={pb.playing ? "Pause" : "Play"} data-testid="clip-play" onClick={pb.toggle} className="bg-white/[0.08] text-white">{pb.playing ? <Pause className="size-4" aria-hidden /> : <Play className="size-4 translate-x-[1px]" aria-hidden />}</IconButton>
          <span className="px-1.5 text-xs text-gray-300 tabular-nums" data-testid="clip-time">{E.formatTime(pb.time)} <span className="text-gray-500">/ {E.formatTime(totalS)}</span></span>
          <span className="flex-1" />
          <IconButton label="Add text at the playhead" data-testid="clip-add-text" onClick={() => { let id: string | null = null; if (c.edit((x) => { const r = x && E.addOverlay(x, pb.time); if (r && "timeline" in r) id = r.timeline.overlays.at(-1)!.id; return r; }) && id) setSelection({ kind: "overlay", id }); }}><Type className="size-4" aria-hidden /></IconButton>
          <IconButton label={media.length ? `Add ${media.length} tray pick${media.length === 1 ? "" : "s"} to the end` : "Add tray picks (pick images or videos first)"} data-testid="clip-add-picks" disabled={!media.length} onClick={() => c.edit((x) => x && E.appendSegments(x, media.map((p) => ({ itemId: p.itemId, part: p.part, kind: clipKindOf(p) }))))}><Plus className="size-4" aria-hidden /></IconButton>
        </div>
        <div className="px-4 pb-3"><Timeline timeline={t} sources={view.sources} problems={new Set(problemMap.keys())} time={pb.time} selection={sel} onSelect={setSelection} onSeek={(s) => { pb.pause(); pb.seek(s); }} /></div>
      </ItemDrop>
      <Inspector c={c} timeline={t} sources={view.sources} problems={problemMap} selection={sel} onSelect={setSelection} />
      <ItemDrop label="Preview recipe" onItems={([item, ...others]) => (!item || others.length || !RECIPE_KINDS.has(item.kind) ? "Drop one recipe or editing tactic." : void c.previewRecipe(item.id))}><RecipeSection c={c} view={view} picked={picked} /></ItemDrop>
      <OutputSection view={view} />
      <span className="flex-1" />
      <RenderBar doc={doc} c={c} view={view} totalS={totalS} blocked={blocked} />
    </div>
  );
}

function MakeView({ doc, makeId, frame, layers, canvasId, api }: { doc: Y.Doc; makeId: string; frame: FrameNode; layers: LayerNode[]; canvasId: string; api: ClipApi }) {
  const { c, view } = useClip(doc, makeId, api);
  const picked = usePicked(canvasId);
  const media = picked.filter((p) => clipKindOf(p));
  const startBtn = `flex h-10 w-full items-center gap-2.5 rounded-[10px] px-3 text-sm text-white bg-white/[0.06] hover:bg-white/[0.1] disabled:opacity-40 disabled:hover:bg-white/[0.06] ${focusRing}`;
  return (
    <Shell title={view.make?.title ?? String(frame.name ?? "Clip")} status={view.phase === "ready" && view.history.present ? (
      <span className="flex items-center gap-1">
        <span data-testid="clip-save-state" data-state={view.save} aria-live="polite" className={`px-1.5 text-xs ${view.save === "error" || view.save === "conflict" ? "text-destructive" : "text-gray-500"}`}>
          {view.save === "saving" && <Loader2 className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" aria-hidden />}{SAVE_LABELS[view.save]}
        </span>
        <IconButton label="Undo" data-testid="clip-undo" disabled={!c.canUndo || view.save === "conflict"} onClick={() => c.undo()}><Undo2 className="size-4" aria-hidden /></IconButton>
        <IconButton label="Redo" data-testid="clip-redo" disabled={!c.canRedo || view.save === "conflict"} onClick={() => c.redo()}><Redo2 className="size-4" aria-hidden /></IconButton>
      </span>
    ) : null}>
      {view.phase === "loading" ? (
        <div className="flex flex-col gap-3 p-4" data-testid="clip-loading" aria-busy="true"><div className="aspect-video animate-pulse rounded-[10px] bg-white/[0.05] motion-reduce:animate-none" /><div className="h-16 animate-pulse rounded-[10px] bg-white/[0.04] motion-reduce:animate-none" /><span className="sr-only">Loading the clip</span></div>
      ) : view.phase === "error" ? (
        <div className="flex flex-col items-start gap-3 p-4" data-testid="clip-load-error">
          <p role="alert" className="text-sm text-gray-200">{view.unavailable ? "The clip editor cannot reach its service in this build. " : "The clip could not be loaded. "}<span className="text-gray-400">{view.loadError}</span></p>
          <button type="button" data-testid="clip-retry" onClick={() => void c.load()} className={`h-8 max-sm:h-11 rounded-full px-3.5 text-sm font-medium text-white shadow-[inset_0_0_0_1px_#2f2f2f] hover:bg-white/10 ${focusRing}`}>Try again</button>
        </div>
      ) : view.history.present ? <Editor doc={doc} c={c} view={view} picked={picked} /> : (
        <ItemDrop label="Start clip with media" onItems={(items) => mediaDrop(items, (segments) => c.edit(() => E.newTimeline(frame, segments)))}>
          <div className="flex flex-col items-stretch gap-3 px-4 py-6" data-testid="clip-start">
            <div className="flex flex-col items-center gap-2 pb-2 text-center">
              <span className="grid size-11 place-items-center rounded-full bg-white/[0.06]"><Clapperboard className="size-5 text-gray-300" aria-hidden /></span>
              <p className="text-base font-medium text-white">Start the clip</p>
              <p className="max-w-[18rem] text-sm text-gray-400">Images hold for 2 s and videos play 3 s; change any of it after. Up to 60 s.</p>
            </div>
            <button type="button" data-testid="clip-start-frame" disabled={!layers.length} className={startBtn} onClick={() => c.edit(() => E.newTimeline(frame, E.segmentsFromLayers(layers)))}>
              <Layers className="size-4 text-gray-400" aria-hidden /><span className="flex-1 text-left">From this frame</span><span className="text-xs text-gray-500">{layers.length ? `${layers.length} layer${layers.length === 1 ? "" : "s"}` : "no media layers"}</span>
            </button>
            <button type="button" data-testid="clip-start-picks" disabled={!media.length} className={startBtn} onClick={() => c.edit(() => E.newTimeline(frame, media.map((p) => ({ itemId: p.itemId, part: p.part, kind: clipKindOf(p) }))))}>
              <ListPlus className="size-4 text-gray-400" aria-hidden /><span className="flex-1 text-left">From tray picks</span><span className="text-xs text-gray-500">{media.length ? `${media.length} image${media.length === 1 ? "" : "s"} or video${media.length === 1 ? "" : "s"}` : "pick images or videos"}</span>
            </button>
            {view.notice && <p role="alert" className="text-xs text-destructive">{view.notice}</p>}
          </div>
        </ItemDrop>
      )}
    </Shell>
  );
}

function NoMake({ canvasId, doc, frame, api }: { canvasId: string; doc: Y.Doc; frame: FrameNode; api: ClipApi }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ text: string; unavailable: boolean } | null>(null);
  const title = String(frame.name ?? "Clip");
  const start = async () => {
    setBusy(true); setErr(null);
    try { setFrameMake(doc, frame.id, (await api.createMake({ canvasId, frameId: frame.id, title })).id, "local-user"); }
    catch (e) { const he = e instanceof ClipHttpError ? e : null; setErr({ text: he?.message ?? "Something went wrong.", unavailable: !!he?.unavailable }); }
    finally { setBusy(false); }
  };
  return (
    <Shell title={title}>
      <div className="flex flex-col items-center gap-3 px-4 py-8 text-center" data-testid="clip-no-make">
        <span className="grid size-11 place-items-center rounded-full bg-white/[0.06]"><Clapperboard className="size-5 text-gray-300" aria-hidden /></span>
        <p className="text-base font-medium">Make this frame a clip</p>
        <p className="max-w-[18rem] text-sm text-gray-400">A clip keeps its timeline with the frame, renders to MP4 on this Mac, and saves back to your library.</p>
        <button type="button" data-testid="clip-create" disabled={busy} onClick={() => void start()} className={`h-8 max-sm:h-11 rounded-full bg-[#fdfdfd] px-4 text-sm font-medium text-[#0e0e0e] disabled:opacity-50 ${focusRing}`}>{busy ? "Starting…" : "Start clip"}</button>
        {err && <p role="alert" className="text-xs text-destructive" data-testid="clip-create-error">{err.unavailable ? "Clips cannot be created in this build yet (the makes service is not built). " : ""}{err.text}</p>}
      </div>
    </Shell>
  );
}

export function ClipPanel({ canvasId, doc, frame, api = clipApi }: { canvasId: string; doc: Y.Doc; frame: FrameNode; api?: ClipApi }) {
  const layers = frameChildren(doc, frame.id).filter((n): n is LayerNode => n.type === "layer");
  return frame.makeId ? <MakeView key={frame.makeId} doc={doc} makeId={frame.makeId} frame={frame} layers={layers} canvasId={canvasId} api={api} /> : <NoMake canvasId={canvasId} doc={doc} frame={frame} api={api} />;
}
