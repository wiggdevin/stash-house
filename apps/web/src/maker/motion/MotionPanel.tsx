"use client";
import { frameChildren, getFrame, LOCAL, setFrameMake } from "@stash/doc";
import { isRenderActive, MOTION_DEFAULTS, type FrameNode, type MotionPreset, type NativeNode } from "@stash/schema";
import { CircleCheck, CircleDashed, Image as ImageIcon, Pause, Play, Repeat, Square, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as Y from "yjs";
import type { MotionIntentName } from "@/genui/intents";
import { MotionContext, type MotionHost } from "@/genui/lib/motion/host";
import { MotionAudition, StepList, TimingControls } from "@/genui/lib/motion/parts";
import { cn } from "@/lib/cn";
import { FootBar } from "@/maker-canvas/panel-slot";
import { Button, IconButton } from "@/ui";
import { isTypingTarget, OutputMedia, RenderProgress, Section, useDocTick } from "../clip/ui";
import { motionApi, MotionHttpError, type MotionApi, type MotionRenderState } from "./api";
import { MotionFullscreen } from "./Fullscreen";
import { motionFingerprintMatches } from "./fingerprint";
import { motionIntents, presetTargets, type MotionIntentCtx } from "./intents";
import { motionPlayer, usePlayerView, type MotionPlayer } from "./player";
import { FRESHNESS_LABEL, onMotionRenderRequest, onMotionRenderResult, setMotionFreshness, type MotionFreshness } from "./render-request";

const fmt = (t: number) => t.toFixed(2);
const errMsg = (e: unknown, fallback: string) => (e instanceof MotionHttpError ? e.message : fallback);
const FRESH_ICON = { current: CircleCheck, stale: TriangleAlert, none: CircleDashed } as const;

function useMotionRender(api: MotionApi, canvasId: string, doc: Y.Doc, frame: FrameNode) {
  const [status, setStatus] = useState<{ makeId: string; state: MotionRenderState } | null>(null), [error, setError] = useState<string | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null), [loaded, setLoaded] = useState(false), [refresh, setRefresh] = useState(0);
  const makeId = frame.makeId, state = status?.makeId === makeId ? status.state : null, active = isRenderActive(state?.job);
  const [ver, starting] = [useRef(0), useRef<Promise<string> | null>(null)];
  useEffect(() => (makeId ? onMotionRenderResult(canvasId, makeId, () => setRefresh((n) => n + 1)) : undefined), [canvasId, makeId]);
  useEffect(() => setLoaded(!makeId), [makeId]);
  useEffect(() => {
    if (!makeId) return;
    let live = true; const v = ver.current;
    api.renderState(makeId).then((s) => live && ver.current === v && (setStatus({ makeId, state: s }), setLoaded(true)), () => live && ver.current === v && setLoaded(true));
    return () => { live = false; };
  }, [api, makeId, refresh]);
  useEffect(() => {
    if (!makeId || !active) return;
    let live = true; let timer = setTimeout(poll, 800);
    async function poll() {
      const v = ver.current; let again = true;
      try { const next = await api.renderState(makeId!); if (live && ver.current === v) { setStatus({ makeId: makeId!, state: next }); again = isRenderActive(next.job); } }
      catch (e) { if (live && ver.current === v) setError(errMsg(e, "Lost the render.")); }
      if (live && again) timer = setTimeout(poll, 800);
    }
    return () => { live = false; clearTimeout(timer); };
  }, [api, makeId, active]);
  const ensureMake = useCallback(async () => { const make = await api.ensureMake(canvasId, frame); if (make.id !== frame.makeId) setFrameMake(doc, frame.id, make.id, LOCAL); return make.id; }, [api, canvasId, doc, frame]);
  const fail = (e: unknown, fallback: string) => { const text = errMsg(e, fallback); setError(text); throw new Error(text); };
  const commit = useCallback((id: string, v: number, next: MotionRenderState, done?: boolean) => { if (ver.current === v && getFrame(doc, frame.id)?.makeId === id) { ver.current++; setStatus({ makeId: id, state: next }); if (done) setLoaded(true); } }, [doc, frame.id]);
  const render = useCallback(() => starting.current ?? (starting.current = (async () => {
    setError(null); const v = ++ver.current;
    try { const id = await ensureMake(); commit(id, v, await api.startRender(id), true); return "Rendering"; }
    catch (e) { return fail(e, "The render did not start."); } finally { starting.current = null; }
  })()), [api, commit, ensureMake]);
  const cancel = useCallback(async () => {
    if (!makeId) return;
    const v = ++ver.current;
    try { commit(makeId, v, await api.cancelRender(makeId)); } catch (e) { setError(errMsg(e, "The render did not stop.")); }
  }, [api, commit, makeId]);
  const poster = useCallback(async (t: number) => {
    setError(null);
    try { setPosterUrl((await api.poster(await ensureMake(), frame.id, t)).url); return `Poster at ${fmt(t)} s saved`; }
    catch (e) { return fail(e, "The poster did not export."); }
  }, [api, ensureMake, frame.id]);
  return { state, error, posterUrl, active, loaded, render, cancel, poster };
}

function Transport({ doc, canvasId, frame, kids, player }: { doc: Y.Doc; canvasId: string; frame: FrameNode; kids: NativeNode[]; player: MotionPlayer }) {
  const view = usePlayerView(player), open = view?.canvasId === canvasId && view.frameId === frame.id, durationS = frame.durationS ?? MOTION_DEFAULTS.durationS;
  const [scrub, readout, dragging] = [useRef<HTMLInputElement>(null), useRef<HTMLSpanElement>(null), useRef(false)], reduced = player.reducedMotion;
  useEffect(() => {
    const paint = (t: number) => { if (readout.current) readout.current.textContent = fmt(t); if (scrub.current && !dragging.current) scrub.current.value = String(t); };
    paint(open ? player.time : 0);
    return player.onTime((t) => open && paint(t));
  }, [player, open]);
  const ensureOpen = (at = 0) => { if (!open) player.open(canvasId, frame.id, durationS, at); };
  return (
    <div className="flex flex-col gap-2 px-4 py-3" data-testid="motion-transport">
      <div className="flex items-center gap-stack">
        <label className="flex min-w-0 flex-1 items-center"><span className="sr-only">Time</span>
          <input ref={scrub} type="range" min={0} max={durationS} step={0.001} defaultValue={0} data-testid="motion-scrub" onPointerDown={() => (dragging.current = true)} onPointerUp={() => (dragging.current = false)} onBlur={() => (dragging.current = false)} onInput={(e) => { const v = Number(e.currentTarget.value); ensureOpen(v); player.seek(v); if (readout.current) readout.current.textContent = fmt(v); }} className="motion-scrub h-control-sm w-full min-w-0 cursor-pointer accent-white max-sm:h-11 pointer-coarse:h-11" />
        </label>
        <span className="shrink-0 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums" data-testid="motion-time"><span ref={readout}>0.00</span> / {fmt(durationS)} s</span>
      </div>
      <div className="flex items-center gap-1">
        <IconButton
          label={view?.playing && open ? "Pause" : "Play"} icon={view?.playing && open ? Pause : Play} variant="secondary" size="md"
          data-testid="motion-play" aria-describedby={reduced ? `motion-reduced-${frame.id}` : undefined} disabled={reduced}
          onClick={() => { ensureOpen(player.time); player.toggle(); }}
        />
        <IconButton label="Loop" icon={Repeat} pressed={!!view?.loop && open} data-testid="motion-loop" onClick={() => { ensureOpen(player.time); player.setLoop(!(view?.loop ?? false)); }} />
        <IconButton label="Stop" icon={Square} disabled={!open} data-testid="motion-stop" onClick={() => player.close()} />
        <span className="flex-1" />
        <MotionFullscreen source={{ doc, canvasId, frame, kids }} />
      </div>
      {reduced && <p id={`motion-reduced-${frame.id}`} data-testid="motion-reduced-note" className="text-xs text-muted-foreground">Reduced motion is on. Drag the timeline to preview.</p>}
      <span className="sr-only" aria-live="polite">{open ? "Previewing on the canvas" : "Edit on the canvas"}</span>
    </div>
  );
}

export function MotionPanel({ canvasId, doc, frame, selectedNodeIds, api = motionApi }: { canvasId: string; doc: Y.Doc; frame: FrameNode; selectedNodeIds: string[]; api?: MotionApi }) {
  const [mounted, setMounted] = useState(false), tick = useDocTick(doc), player = motionPlayer();
  useEffect(() => setMounted(true), []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const kids = useMemo<NativeNode[]>(() => frameChildren(doc, frame.id), [doc, frame.id, tick]);
  const targets = useMemo(() => presetTargets(frame, kids, selectedNodeIds), [frame, kids, selectedNodeIds]);
  const [chosen, setChosen] = useState<MotionPreset | null>(null), [status, setStatus] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const r = useMotionRender(api, canvasId, doc, frame), durationS = frame.durationS ?? MOTION_DEFAULTS.durationS;
  const stored = r.state?.fingerprint, matches = useMemo(() => !!stored && motionFingerprintMatches(stored, frame, kids), [stored, frame, kids]);
  const freshness: MotionFreshness | null = !r.loaded ? null : !r.state?.output ? "none" : matches ? "current" : "stale";
  const FreshIcon = freshness && FRESH_ICON[freshness];
  const stale = freshness === "stale", job = r.state?.job, failed = job?.status === "failed" ? job.error : null, stopped = failed === "render cancelled", out = r.state?.output;
  useEffect(() => setMotionFreshness(frame.id, freshness), [frame.id, freshness]);
  useEffect(() => () => setMotionFreshness(frame.id, null), [frame.id]);
  const wasActive = useRef(false);
  useEffect(() => {
    if (r.active) wasActive.current = true;
    else if (wasActive.current && job) { wasActive.current = false; setStatus(job.status === "done" ? { text: "MP4 ready", tone: "ok" } : null); }
  }, [r.active, job]);
  useEffect(() => () => { if (player.state?.canvasId === canvasId && player.state.frameId === frame.id) player.close(); }, [player, canvasId, frame.id]);
  const ctx: MotionIntentCtx = { doc, frameId: frame.id, player, render: r.render, poster: r.poster };
  const act = (name: MotionIntentName, payload: Record<string, unknown>) => {
    const done = (res: { ok: true; status: string } | { ok: false; reason: string }) => { setStatus(res.ok ? { text: res.status, tone: "ok" } : { text: res.reason, tone: "error" }); if (res.ok && name === "motion.applyPreset") setChosen(payload.preset as MotionPreset); };
    const res = (motionIntents[name] as (raw: unknown, c: MotionIntentCtx) => ReturnType<(typeof motionIntents)[typeof name]>)(payload, ctx);
    res instanceof Promise ? void res.then(done) : done(res);
  };
  const actRef = useRef(act); actRef.current = act;
  useEffect(() => onMotionRenderRequest(frame.id, () => actRef.current("motion.render", {})), [frame.id]);
  if (!mounted) return null;
  return (
    <aside aria-label={`Motion: ${frame.name || "frame"}`} data-testid="motion-panel" data-hotkey-boundary="" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()} onKeyDown={(e) => {
      if (isTypingTarget(e.target) || e.key !== " " || e.target instanceof HTMLButtonElement) return;
      e.preventDefault(); e.stopPropagation();
      if (player.state?.frameId !== frame.id) player.open(canvasId, frame.id, durationS, 0);
      player.toggle();
    }} className="mx-2 my-2 flex flex-col overflow-clip rounded-card bg-raised text-white ring-1 ring-white/10">
      <MotionContext.Provider value={{ frame, kids, targets, chosen, act } satisfies MotionHost}>
        <Transport doc={doc} canvasId={canvasId} frame={frame} kids={kids} player={player} />
        {status && <p role={status.tone === "error" ? "alert" : "status"} data-testid="motion-status" className={cn("px-4 pb-2 text-xs", status.tone === "error" ? "text-destructive" : "text-muted-foreground")}>{status.text}</p>}
        <Section title="Presets"><MotionAudition /></Section>
        <Section title="Timing"><TimingControls /></Section>
        <Section title="Steps"><StepList /></Section>
        {(out || r.posterUrl) && (
          <Section title={stale ? "Previous render" : "Latest render"}>
            {out && (
              <OutputMedia
                prefix="motion" out={out} label="Rendered motion" loop staleText={stale ? "before your edits" : undefined}
                downloadLabel={stale ? "Download previous MP4" : "Download"} extra={<MotionFullscreen source={out} />}
              />
            )}
            {r.posterUrl && (
              <Button href={r.posterUrl} target="_blank" rel="noreferrer" variant="quiet" size="sm" className="-ml-3 w-fit" data-testid="motion-poster-link">Open the poster PNG</Button>
            )}
          </Section>
        )}
        <FootBar doc={doc} inPlace="sticky bottom-0 z-10" className="flex flex-col gap-2 border-t border-white/10 bg-raised px-4 py-3" data-testid="motion-render">
          <div className="flex items-center gap-2">
            {r.active ? <RenderProgress status={job?.status} pct={Math.round((job?.progress ?? 0) * 100)} progressId="motion-render-progress" cancelId="motion-render-cancel" onCancel={() => void r.cancel()} /> : (
              <>
                <Button data-testid="motion-render-start" className="flex-1" onClick={() => act("motion.render", {})}>{out && stale ? "Render again" : "Render MP4"}</Button>
                <IconButton label="Export a poster PNG at the scrub time" icon={ImageIcon} size="md" data-testid="motion-poster" onClick={() => act("motion.poster", { t: Math.min(player.time, durationS) })} />
              </>
            )}
          </div>
          {freshness && FreshIcon && !r.active && (
            <p data-testid="motion-render-freshness" data-freshness={freshness} className={cn("flex items-center gap-1.5 text-xs", stale ? "text-white" : "text-muted-foreground")}>
              <FreshIcon className="size-3.5 shrink-0" aria-hidden />{FRESHNESS_LABEL[freshness]}
            </p>
          )}
          {r.error || (failed && !stopped) ? <p role="alert" className="text-xs text-destructive" data-testid="motion-render-error">{r.error ?? `Render failed: ${failed}`}</p>
            : stopped && !r.active ? <p role="status" className="text-xs text-muted-foreground" data-testid="motion-render-stopped">Render stopped.</p> : null}
        </FootBar>
      </MotionContext.Provider>
    </aside>
  );
}
