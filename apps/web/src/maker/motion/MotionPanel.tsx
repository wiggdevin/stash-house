"use client";
import { ScopedAnchor, ScopedVideo } from "@/lib/auth/scoped-tags";
/**
 * Motion panel (M1, make-types spec section 4): transport (Play, scrub, Loop, Stop), the preset audition, the frame's
 * timing, a timing row per step, and one Render action with progress. Panel surface #151515, r16, 48px header
 * (DESIGN.md "Maker layer patterns"), drawn in the canvas inspector's panel slot.
 *
 * Scrubbing never writes to the doc: the player (player.ts) draws the pose onto its own wrappers over the frame. The
 * scrub and the time readout follow the clock by ref, so a play or a drag renders no React.
 */
import { frameChildren, getFrame, setFrameMake, LOCAL } from "@stash/doc";
import { isRenderActive, MOTION_DEFAULTS, type FrameNode, type MotionPreset, type NativeNode } from "@stash/schema";
import { Download, Image as ImageIcon, Loader2, Pause, Play, Repeat, Square, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as Y from "yjs";
import type { MotionIntentName } from "@/genui/intents";
import { MotionContext, type MotionHost } from "@/genui/lib/motion/host";
import { MotionAudition, StepList, TimingControls } from "@/genui/lib/motion/parts";
import { cn } from "@/lib/cn";
import { IconButton, Section, focusRing } from "../clip/ui";
import { motionApi, MotionHttpError, type MotionApi, type MotionRenderState } from "./api";
import { MotionFullscreen } from "./Fullscreen";
import { motionFingerprintMatches } from "./fingerprint";
import { FRESHNESS_LABEL, onMotionRenderRequest, onMotionRenderResult, setMotionFreshness, type MotionFreshness } from "./render-request";
import { motionIntents, presetTargets, type MotionIntentCtx } from "./intents";
import { motionPlayer, usePlayerView, type MotionPlayer } from "./player";
import { FootBar } from "@/maker-canvas/panel-slot";

const typing = (t: EventTarget | null) => t instanceof HTMLElement && !!t.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
const fmt = (t: number) => t.toFixed(2);
const mb = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

/** Re-render on every doc change, so steps a peer or the agent writes show at once. */
function useDocTick(doc: Y.Doc): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setTick((n) => n + 1);
    doc.on("update", bump);
    return () => doc.off("update", bump);
  }, [doc]);
  return tick;
}

/** The render job of this frame's make: polls while one runs; makes the make on first render or poster. */
function useMotionRender(api: MotionApi, canvasId: string, doc: Y.Doc, frame: FrameNode) {
  const [status, setStatus] = useState<{ makeId: string; state: MotionRenderState } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  // The first answer (or refusal) about this make's render has come: until then the freshness is unknown.
  const [loaded, setLoaded] = useState(false);
  const makeId = frame.makeId;
  const state = status?.makeId === makeId ? status?.state ?? null : null;
  const active = isRenderActive(state?.job);
  const statusVersion = useRef(0);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!makeId) return;
    return onMotionRenderResult(canvasId, makeId, () => setRefresh(n => n + 1));
  }, [canvasId, makeId]);

  useEffect(() => {
    setLoaded(!makeId);
  }, [makeId]);

  useEffect(() => {
    if (!makeId) return;
    let live = true;
    const version = statusVersion.current;
    // A make with no motion route yet (501) or no render (404) simply shows no output.
    api.renderState(makeId).then(
      (s) => {
        if (!live || statusVersion.current !== version) return;
        setStatus({ makeId, state: s });
        setLoaded(true);
      },
      () => live && statusVersion.current === version && setLoaded(true),
    );
    return () => void (live = false);
  }, [api, makeId, refresh]);

  useEffect(() => {
    if (!makeId || !active) return;
    let live = true;
    let timer = setTimeout(poll, 800);
    async function poll() {
      const version = statusVersion.current;
      let again = true;
      try {
        const next = await api.renderState(makeId!);
        if (live && statusVersion.current === version) {
          setStatus({ makeId: makeId!, state: next });
          again = isRenderActive(next.job);
        }
      } catch (e) {
        if (live && statusVersion.current === version) setError(e instanceof MotionHttpError ? e.message : "Lost the render.");
      }
      if (live && again) timer = setTimeout(poll, 800);
    }
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, makeId, active]);

  const ensureMake = useCallback(async () => {
    // A deleted or foreign make link is replaced, not trusted (3z W7).
    const make = await api.ensureMake(canvasId, frame);
    if (make.id !== frame.makeId) setFrameMake(doc, frame.id, make.id, LOCAL);
    return make.id;
  }, [api, canvasId, doc, frame]);

  // A click while a start is on its way joins it: a second POST would get 429 and drop the first one's 202 (audit 2026-12-15).
  const starting = useRef<Promise<string> | null>(null);
  const render = useCallback(() => {
    if (starting.current) return starting.current;
    const start = (async () => {
      setError(null);
      const version = ++statusVersion.current;
      try {
        const id = await ensureMake();
        const next = await api.startRender(id);
        if (statusVersion.current === version && getFrame(doc, frame.id)?.makeId === id) {
          statusVersion.current++;
          setStatus({ makeId: id, state: next });
          setLoaded(true);
        }
        return "Rendering";
      } catch (e) {
        const text = e instanceof MotionHttpError ? e.message : "The render did not start.";
        setError(text);
        throw new Error(text);
      } finally {
        starting.current = null;
      }
    })();
    starting.current = start;
    return start;
  }, [api, doc, ensureMake, frame.id]);

  const cancel = useCallback(async () => {
    if (!makeId) return;
    const version = ++statusVersion.current;
    try {
      const next = await api.cancelRender(makeId);
      if (statusVersion.current === version && getFrame(doc, frame.id)?.makeId === makeId) {
        statusVersion.current++;
        setStatus({ makeId, state: next });
      }
    } catch (e) {
      setError(e instanceof MotionHttpError ? e.message : "The render did not stop.");
    }
  }, [api, doc, frame.id, makeId]);

  const poster = useCallback(
    async (t: number) => {
      setError(null);
      try {
        const id = await ensureMake();
        const out = await api.poster(id, frame.id, t);
        setPosterUrl(out.url);
        return `Poster at ${fmt(t)} s saved`;
      } catch (e) {
        const text = e instanceof MotionHttpError ? e.message : "The poster did not export.";
        setError(text);
        throw new Error(text);
      }
    },
    [api, ensureMake, frame.id],
  );

  return { state, error, posterUrl, active, loaded, render, cancel, poster };
}

/** Play, scrub, time, Loop and Stop. The scrub opens the player over the frame; Stop takes it away. */
function Transport({ doc, canvasId, frame, kids, player }: { doc: Y.Doc; canvasId: string; frame: FrameNode; kids: NativeNode[]; player: MotionPlayer }) {
  const view = usePlayerView(player);
  const open = view?.canvasId === canvasId && view.frameId === frame.id;
  const durationS = frame.durationS ?? MOTION_DEFAULTS.durationS;
  const scrub = useRef<HTMLInputElement>(null);
  const readout = useRef<HTMLSpanElement>(null);
  const dragging = useRef(false);
  const reduced = player.reducedMotion;

  // The clock writes the scrub and readout directly (no React render per tick).
  useEffect(() => {
    const paint = (t: number) => {
      if (readout.current) readout.current.textContent = fmt(t);
      if (scrub.current && !dragging.current) scrub.current.value = String(t);
    };
    paint(open ? player.time : 0);
    return player.onTime((t) => open && paint(t));
  }, [player, open]);

  const ensureOpen = (at = 0) => {
    if (!open) player.open(canvasId, frame.id, durationS, at);
  };
  const onScrub = (v: number) => {
    ensureOpen(v);
    player.seek(v);
    if (readout.current) readout.current.textContent = fmt(v);
  };

  return (
    <div className="flex flex-col gap-2 px-4 pb-3" data-testid="motion-transport">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          data-testid="motion-play"
          aria-label={view?.playing && open ? "Pause" : "Play"}
          aria-describedby={reduced ? `motion-reduced-${frame.id}` : undefined}
          disabled={reduced}
          onClick={() => {
            ensureOpen(player.time);
            player.toggle();
          }}
          className={cn("grid size-9 shrink-0 place-items-center rounded-full bg-[#fdfdfd] text-[#0e0e0e] transition-opacity duration-150 hover:bg-white disabled:opacity-40 max-sm:size-11", focusRing)}
        >
          {view?.playing && open ? <Pause className="size-4" aria-hidden /> : <Play className="size-4 translate-x-px" aria-hidden />}
        </button>
        <label className="flex min-w-0 flex-1 items-center">
          <span className="sr-only">Time</span>
          <input
            ref={scrub}
            type="range"
            min={0}
            max={durationS}
            step={0.001}
            defaultValue={0}
            data-testid="motion-scrub"
            onPointerDown={() => (dragging.current = true)}
            onPointerUp={() => (dragging.current = false)}
            onBlur={() => (dragging.current = false)}
            onInput={(e) => onScrub(Number(e.currentTarget.value))}
            className="motion-scrub h-9 w-full min-w-0 cursor-pointer accent-[#fdfdfd] max-sm:h-11"
          />
        </label>
        <span className="shrink-0 text-right text-xs whitespace-nowrap text-gray-400 tabular-nums" data-testid="motion-time">
          <span ref={readout}>0.00</span> / {fmt(durationS)} s
        </span>
        <MotionFullscreen source={{ doc, canvasId, frame, kids }} />
      </div>
      {reduced ? (
        // 3z WARN 13: said on screen, not only in a title (touch and keyboard users never see a title).
        <p id={`motion-reduced-${frame.id}`} data-testid="motion-reduced-note" className="text-xs text-gray-300">
          Reduced motion is on. Drag the timeline to preview.
        </p>
      ) : null}
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-testid="motion-loop"
          aria-pressed={!!view?.loop && open}
          onClick={() => {
            ensureOpen(player.time);
            player.setLoop(!(view?.loop ?? false));
          }}
          className={cn("flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs text-gray-300 hover:bg-white/10 max-sm:h-11", view?.loop && open && "bg-white/85 text-[#0e0e0e] hover:bg-white/85", focusRing)}
        >
          <Repeat className="size-3.5" aria-hidden /> Loop
        </button>
        <button
          type="button"
          data-testid="motion-stop"
          disabled={!open}
          onClick={() => player.close()}
          className={cn("flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs text-gray-300 hover:bg-white/10 disabled:opacity-35 max-sm:h-11", focusRing)}
        >
          <Square className="size-3" aria-hidden /> Stop
        </button>
        <span className="ml-auto text-[11px] text-gray-500" aria-live="polite">
          {open ? "Previewing on the canvas" : "Edit on the canvas"}
        </span>
      </div>
    </div>
  );
}

function Status({ text, tone }: { text: string; tone: "ok" | "error" }) {
  return (
    <p role={tone === "error" ? "alert" : "status"} data-testid="motion-status" className={cn("px-4 pb-2 text-xs", tone === "error" ? "text-destructive" : "text-gray-400")}>
      {text}
    </p>
  );
}

function RenderBar({ doc, r, durationS, fps, stale, freshness, onRender, onPoster }: { doc: Y.Doc; r: ReturnType<typeof useMotionRender>; durationS: number; fps: number; stale: boolean; freshness: MotionFreshness | null; onRender(): void; onPoster(): void }) {
  const job = r.state?.job;
  const pct = Math.round((job?.progress ?? 0) * 100);
  const failed = job?.status === "failed" ? job.error : null;
  const stopped = failed === "render cancelled";
  const out = r.state?.output;
  return (
    <FootBar doc={doc} inPlace="sticky bottom-0 z-10" className="flex flex-col gap-2 border-t border-white/[0.06] bg-[#151515] px-4 py-3" data-testid="motion-render">
      <div className="flex items-center gap-2">
        {r.active ? (
          <>
            <div
              role="progressbar"
              aria-label="Render progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              data-testid="motion-render-progress"
              className="relative flex h-8 flex-1 items-center overflow-hidden rounded-full bg-white/10 px-3.5 text-sm font-medium text-white max-sm:h-11"
            >
              <span className="absolute inset-y-0 left-0 bg-[#fdfdfd] transition-[width] duration-300 ease-out" style={{ width: `${Math.max(4, pct)}%` }} />
              <span className="relative flex items-center gap-1.5 mix-blend-difference">
                <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
                {job?.status === "queued" ? "Starting render" : `Rendering ${pct}%`}
              </span>
            </div>
            <IconButton label="Cancel render" data-testid="motion-render-cancel" onClick={() => void r.cancel()} className="max-sm:size-11">
              <X className="size-4" aria-hidden />
            </IconButton>
          </>
        ) : (
          <>
            <button
              type="button"
              data-testid="motion-render-start"
              onClick={onRender}
              className={cn("h-8 flex-1 rounded-full bg-[#fdfdfd] px-3.5 text-sm font-medium text-[#0e0e0e] transition-opacity duration-150 hover:bg-white max-sm:h-11", focusRing)}
            >
              {out ? (stale ? "Render again" : "Render MP4") : "Render MP4"}{" "}
              <span className="text-[#0e0e0e]/55 tabular-nums">
                · {fmt(durationS)} s · {fps} fps
              </span>
            </button>
            <IconButton label="Export a poster PNG at the scrub time" data-testid="motion-poster" onClick={onPoster} className="max-sm:size-11">
              <ImageIcon className="size-4" aria-hidden />
            </IconButton>
          </>
        )}
      </div>
      {freshness && !r.active ? (
        <p data-testid="motion-render-freshness" data-freshness={freshness} className={cn("flex items-center gap-1.5 text-xs", freshness === "current" ? "text-emerald-300" : freshness === "stale" ? "text-amber-200" : "text-gray-300")}>
          <span aria-hidden className={cn("size-1.5 rounded-full", freshness === "current" ? "bg-emerald-400" : freshness === "stale" ? "bg-amber-300" : "bg-gray-400")} />
          {FRESHNESS_LABEL[freshness]}
        </p>
      ) : null}
      {r.error || (failed && !stopped) ? (
        <p role="alert" className="text-xs text-destructive" data-testid="motion-render-error">
          {r.error ?? `Render failed: ${failed}`}
        </p>
      ) : stopped && !r.active ? (
        <p role="status" className="text-xs text-gray-400" data-testid="motion-render-stopped">
          Render stopped.
        </p>
      ) : null}
    </FootBar>
  );
}

function Output({ r, stale }: { r: ReturnType<typeof useMotionRender>; stale: boolean }) {
  const out = r.state?.output;
  if (!out && !r.posterUrl) return null;
  return (
    <Section title={stale ? "Previous render" : "Latest render"}>
      {out ? (
        <div className="flex flex-col gap-2" data-testid="motion-output">
          <ScopedVideo src={out.url} controls loop playsInline preload="metadata" className="max-h-48 w-full rounded-[10px] bg-black" aria-label="Rendered motion" data-testid="motion-output-video" />
          <div className="flex items-center justify-between text-xs text-gray-400">
            <span className="tabular-nums">
              {out.width}×{out.height} · {mb(out.bytes)}
              {stale ? (
                <span className="ml-1.5 text-amber-200" data-testid="motion-output-stale">
                  · before your edits
                </span>
              ) : null}
            </span>
            <MotionFullscreen source={out} />
            <ScopedAnchor href={out.url} download className={cn("flex items-center gap-1 rounded-full px-2 py-1 text-gray-200 hover:bg-white/10 max-sm:min-h-11", focusRing)} data-testid="motion-output-download">
              <Download className="size-3.5" aria-hidden /> {stale ? "Download previous MP4" : "Download"}
            </ScopedAnchor>
          </div>
        </div>
      ) : null}
      {r.posterUrl ? (
        <ScopedAnchor href={r.posterUrl} target="_blank" rel="noreferrer" className={cn("w-fit text-xs text-gray-300 underline-offset-2 hover:underline", focusRing)} data-testid="motion-poster-link">
          Open the poster PNG
        </ScopedAnchor>
      ) : null}
    </Section>
  );
}

export function MotionPanel({ canvasId, doc, frame, selectedNodeIds, api = motionApi }: { canvasId: string; doc: Y.Doc; frame: FrameNode; selectedNodeIds: string[]; api?: MotionApi }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const tick = useDocTick(doc);
  const player = motionPlayer();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- tick: the doc changed
  const kids = useMemo<NativeNode[]>(() => frameChildren(doc, frame.id), [doc, frame.id, tick]);
  const targets = useMemo(() => presetTargets(frame, kids, selectedNodeIds), [frame, kids, selectedNodeIds]);
  const [chosen, setChosen] = useState<MotionPreset | null>(null);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const r = useMotionRender(api, canvasId, doc, frame);
  const durationS = frame.durationS ?? MOTION_DEFAULTS.durationS;
  const fps = frame.fps ?? MOTION_DEFAULTS.fps;

  // 3z WARN 8: an MP4 with no fingerprint (rendered before fingerprints) is not shown as current: saving refuses it.
  const stored = r.state?.fingerprint;
  const matches = useMemo(() => !!stored && motionFingerprintMatches(stored, frame, kids), [stored, frame, kids]);
  const freshness: MotionFreshness | null = !r.loaded ? null : !r.state?.output ? "none" : matches ? "current" : "stale";
  const stale = freshness === "stale";
  useEffect(() => {
    setMotionFreshness(frame.id, freshness);
  }, [frame.id, freshness]);
  useEffect(() => () => setMotionFreshness(frame.id, null), [frame.id]);
  // The status line follows the job to its end ("Rendering" must not outlive the render).
  const wasActive = useRef(false);
  useEffect(() => {
    const job = r.state?.job;
    if (r.active) wasActive.current = true;
    else if (wasActive.current && job) {
      wasActive.current = false;
      // A failed or stopped job is shown by the Render bar, which also shows it after a reload.
      setStatus(job.status === "done" ? { text: "MP4 ready", tone: "ok" } : null);
    }
  }, [r.active, r.state?.job]);

  // Leaving the frame (deselect, another frame) takes the player off the canvas.
  useEffect(() => () => {
    const v = player.state;
    if (v && v.canvasId === canvasId && v.frameId === frame.id) player.close();
  }, [player, canvasId, frame.id]);

  const ctx: MotionIntentCtx = { doc, frameId: frame.id, player, render: r.render, poster: r.poster };
  const act = (name: MotionIntentName, payload: Record<string, unknown>) => {
    const done = (res: { ok: true; status: string } | { ok: false; reason: string }) => {
      setStatus(res.ok ? { text: res.status, tone: "ok" } : { text: res.reason, tone: "error" });
      if (res.ok && name === "motion.applyPreset") setChosen(payload.preset as MotionPreset);
    };
    const out = (motionIntents[name] as (raw: unknown, c: MotionIntentCtx) => ReturnType<(typeof motionIntents)[typeof name]>)(payload, ctx);
    if (out instanceof Promise) void out.then(done);
    else done(out);
  };
  const host: MotionHost = { frame, kids, targets, chosen, act };
  // "Render again" from the Make actions after Save to Made refused a stale MP4.
  const actRef = useRef(act);
  actRef.current = act;
  useEffect(() => onMotionRenderRequest(frame.id, () => actRef.current("motion.render", {})), [frame.id]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (typing(e.target)) return;
    if (e.key === " " && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      e.stopPropagation();
      if (!player.state || player.state.frameId !== frame.id) player.open(canvasId, frame.id, durationS, 0);
      player.toggle();
    }
  };

  if (!mounted) return null;
  return (
    <aside
      aria-label={`Motion: ${frame.name || "frame"}`}
      data-testid="motion-panel"
      data-hotkey-boundary=""
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={onKeyDown}
      className="mx-2 my-2 flex flex-col overflow-clip rounded-2xl bg-[#151515] text-white ring-1 ring-white/[0.06]"
    >
      <div className="flex items-center justify-between px-3 py-2 text-xs">
        <h3 className="font-medium">Playback</h3>
        <span className="text-muted-foreground tabular-nums">{fmt(durationS)} s · {fps} fps</span>
      </div>
      <MotionContext.Provider value={host}>
        <Transport doc={doc} canvasId={canvasId} frame={frame} kids={kids} player={player} />
        {status ? <Status {...status} /> : null}
        <Section title="Presets">
          <MotionAudition />
        </Section>
        <Section title="Timing">
          <TimingControls />
        </Section>
        <Section title="Steps">
          <StepList />
        </Section>
        <Output r={r} stale={stale} />
        <RenderBar
          doc={doc}
          r={r}
          durationS={durationS}
          fps={fps}
          stale={stale}
          freshness={freshness}
          onRender={() => act("motion.render", {})}
          onPoster={() => act("motion.poster", { t: Math.min(player.time, durationS) })}
        />
      </MotionContext.Provider>
    </aside>
  );
}

