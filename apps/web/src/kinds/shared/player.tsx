"use client";
import { ScopedVideo } from "@/lib/auth/scoped-tags";
import { Maximize, Pause, Play, Repeat, Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Chapter } from "@stash/schema";
import { cn } from "@/lib/cn";
import { ChapterList, formatTime } from "./ui";

const safePlay = (el: HTMLVideoElement | null) => { try { const p = el?.play?.() as Promise<void> | undefined; p?.catch?.(() => undefined); } catch {} };
const safePause = (el: HTMLVideoElement | null) => { try { el?.pause?.(); } catch {} };
const safeSeek = (el: HTMLVideoElement, t: number) => { try { el.currentTime = t; } catch {} };
const BTN = "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-white/85 transition-colors duration-over hover:bg-white/10 hover:text-white disabled:opacity-40";

export function Player({
  src, poster, title, chapters = [], loop: loopProp, muted: mutedProp, defaultLoop = true, defaultMuted = false,
  onLoopChange, onMutedChange, trimIn, trimOut, autoPlay = false, compact = false, testIdPrefix = "player", className, onTime, aspect,
}: {
  src: string; poster: string | null; title: string; chapters?: readonly Chapter[];
  loop?: boolean; muted?: boolean; defaultLoop?: boolean; defaultMuted?: boolean;
  onLoopChange?: (loop: boolean) => void; onMutedChange?: (muted: boolean) => void;
  trimIn?: number | null; trimOut?: number | null; autoPlay?: boolean; compact?: boolean;
  testIdPrefix?: string; className?: string; onTime?: (t: number) => void; aspect?: number | null;
}) {
  const [innerLoop, setInnerLoop] = useState(defaultLoop);
  const [innerMuted, setInnerMuted] = useState(defaultMuted);
  const loop = loopProp ?? innerLoop, muted = mutedProp ?? innerMuted;
  const setLoop = loopProp !== undefined ? onLoopChange : setInnerLoop;
  const setMuted = mutedProp !== undefined ? onMutedChange : setInnerMuted;
  const ref = useRef<HTMLVideoElement>(null), frame = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null), [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0), [duration, setDuration] = useState(0);

  useEffect(() => { if (ref.current) ref.current.muted = muted; }, [muted]);
  const trimmed = Boolean(trimIn) || trimOut != null;
  const seek = (s: number, play: boolean) => { const el = ref.current; if (!el) return; safeSeek(el, s); setTime(s); if (play) safePlay(el); };
  const toggle = () => {
    const el = ref.current;
    if (!el) return;
    if (el.paused || el.ended) { if (el.ended || (trimOut != null && el.currentTime >= trimOut)) safeSeek(el, trimIn ?? 0); safePlay(el); }
    else safePause(el);
  };
  const fullscreen = () => { try { if (typeof document !== "undefined" && document.fullscreenElement) void document.exitFullscreen?.(); else void frame.current?.requestFullscreen?.()?.catch?.(() => undefined); } catch {} };
  const syncDuration = () => { const d = ref.current?.duration; if (d != null && Number.isFinite(d)) setDuration(d); };
  const onTimeUpdate = () => {
    const el = ref.current;
    if (!el) return;
    const t = el.currentTime;
    setTime(t);
    onTime?.(t);
    if (trimOut != null && t >= trimOut) { if (loop) el.currentTime = trimIn ?? 0; else el.pause(); }
    let idx: number | null = null;
    chapters.forEach((c, i) => { if (c.startS != null && c.startS <= t) idx = i; });
    if (idx !== active) setActive(idx);
  };

  const fit = Boolean(aspect && Number.isFinite(aspect) && aspect > 0 && !compact);
  const icon = compact ? "size-3.5" : "size-4";
  return (
    <div data-testid={testIdPrefix} className={cn("space-y-3", className)}>
      <div ref={frame} data-testid={`${testIdPrefix}-frame`} data-playing={playing ? "true" : "false"} className={cn("group/player relative overflow-hidden rounded-grid bg-black", fit && "mx-auto max-w-full")} style={fit ? { aspectRatio: aspect!, width: `min(100%, calc(70vh * ${aspect}))` } : undefined}>
        <ScopedVideo
          ref={ref} data-testid={`${testIdPrefix}-video`} src={src} poster={poster ?? undefined}
          loop={loop && !trimmed} muted={muted} autoPlay={autoPlay && muted} playsInline preload="metadata" aria-label={title}
          onClick={toggle} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
          onEnded={() => { const el = ref.current; if (loop && trimmed && el) { safeSeek(el, trimIn ?? 0); safePlay(el); } else setPlaying(false); }}
          onLoadedMetadata={() => { syncDuration(); if (trimIn && ref.current) seek(trimIn, false); }}
          onDurationChange={syncDuration} onTimeUpdate={onTimeUpdate}
          className={cn("block w-full bg-black object-contain", fit ? "h-full" : "max-h-[70vh]")}
        />
        {!playing && (
          <button type="button" data-testid={`${testIdPrefix}-play-overlay`} aria-label={`Play ${title}`} onClick={toggle} className="absolute inset-0 m-auto flex size-14 items-center justify-center rounded-full border-[1.5px] border-white/15 bg-black/40 text-white backdrop-blur-md transition-transform duration-over hover:scale-105">
            <Play aria-hidden className="ml-0.5 size-6 fill-current" />
          </button>
        )}
        <div data-testid={`${testIdPrefix}-bar`} className={cn("absolute inset-x-0 bottom-0 flex items-center gap-1 bg-gradient-to-t from-black/70 to-transparent text-white transition-opacity duration-over-long", compact ? "px-1.5 pt-6 pb-1" : "px-3 pt-10 pb-2.5", playing ? "opacity-0 group-hover/player:opacity-100 group-focus-within/player:opacity-100" : "opacity-100")}>
          <button type="button" data-testid={`${testIdPrefix}-play`} aria-label={playing ? `Pause ${title}` : `Play ${title}`} onClick={toggle} className={BTN}>
            {playing ? <Pause aria-hidden className={cn(icon, "fill-current")} /> : <Play aria-hidden className={cn(icon, "fill-current")} />}
          </button>
          {!compact && <span data-testid={`${testIdPrefix}-time`} className="shrink-0 px-1 text-xs font-medium tabular-nums text-white/85">{formatTime(time)} / {duration ? formatTime(duration) : "–"}</span>}
          <input type="range" data-testid={`${testIdPrefix}-seek`} aria-label={`Seek ${title}`} aria-valuetext={`${formatTime(time)} of ${duration ? formatTime(duration) : "unknown"}`} min={0} max={duration || 0} step={0.01} value={Math.min(time, duration || 0)} disabled={!duration} onChange={(e) => seek(Number(e.target.value), false)} className="mx-1 h-1 min-w-0 flex-1 cursor-pointer accent-white disabled:cursor-default" />
          <button type="button" data-testid={`${testIdPrefix}-loop`} aria-label="Loop" aria-pressed={loop} disabled={!setLoop} onClick={() => setLoop?.(!loop)} className={cn(BTN, loop ? "text-white" : "text-white/45")}><Repeat aria-hidden className={icon} /></button>
          <button type="button" data-testid={`${testIdPrefix}-mute`} aria-label="Muted" aria-pressed={muted} disabled={!setMuted} onClick={() => setMuted?.(!muted)} className={BTN}>{muted ? <VolumeX aria-hidden className={icon} /> : <Volume2 aria-hidden className={icon} />}</button>
          {!compact && <button type="button" data-testid={`${testIdPrefix}-fullscreen`} aria-label="Full screen" onClick={fullscreen} className={BTN}><Maximize aria-hidden className={icon} /></button>}
        </div>
      </div>
      {chapters.length > 0 && !compact && <ChapterList chapters={chapters} activeIndex={active} testIdPrefix={`${testIdPrefix}-chapter`} onPick={(c) => { if (c.startS != null) seek(c.startS, true); }} />}
    </div>
  );
}
