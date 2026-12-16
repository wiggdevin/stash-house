"use client";
import { ScopedVideo } from "@/lib/auth/scoped-tags";
/**
 * Video player for video and motion items (owner: B). Savee plays video through media-chrome (WEB-CAPTURE
 * "Framework"); no screenshot of its player was captured, so this chrome is built from the DESIGN tokens: a
 * centred play button while paused, and a bottom bar (play, time, scrubber, loop, mute, fullscreen) on a dark
 * fade that hides while playing until the pointer or focus is on the player.
 * Plain `src` so the media route streams it with HTTP ranges. Never autoplays with sound (PRIOR-SAVEE 17:
 * muted loops only for backgrounds; everything else has a mute control).
 */
import { Maximize, Pause, Play, Repeat, Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Chapter } from "@stash/schema";
import { cn } from "@/lib/cn";
import { formatTime } from "./media";
import { ChapterList } from "./ui";

function safePlay(el: HTMLVideoElement | null) {
  if (!el) return;
  try {
    const p = el.play?.() as Promise<void> | undefined;
    if (p && typeof p.catch === "function") p.catch(() => undefined);
  } catch {
    // jsdom and blocked autoplay: ignore
  }
}

function safePause(el: HTMLVideoElement | null) {
  try {
    el?.pause?.();
  } catch {
    // jsdom: not implemented
  }
}

export interface PlayerProps {
  src: string;
  poster: string | null;
  title: string;
  chapters?: readonly Chapter[];
  loop: boolean;
  muted: boolean;
  onLoopChange?: (loop: boolean) => void;
  onMutedChange?: (muted: boolean) => void;
  trimIn?: number | null;
  trimOut?: number | null;
  /** Start playing (muted) on mount. Only for background loops. */
  autoPlay?: boolean;
  compact?: boolean;
  testIdPrefix?: string;
  className?: string;
  onTime?: (t: number) => void;
  /** Width / height when known: the frame then hugs the video instead of letterboxing it. */
  aspect?: number | null;
}

export function Player({
  src,
  poster,
  title,
  chapters = [],
  loop,
  muted,
  onLoopChange,
  onMutedChange,
  trimIn,
  trimOut,
  autoPlay = false,
  compact = false,
  testIdPrefix = "player",
  className,
  onTime,
  aspect,
}: PlayerProps) {
  const ref = useRef<HTMLVideoElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    if (ref.current) ref.current.muted = muted;
  }, [muted]);

  const onTimeUpdate = () => {
    const el = ref.current;
    if (!el) return;
    const t = el.currentTime;
    setTime(t);
    onTime?.(t);
    if (trimOut != null && t >= trimOut) {
      if (loop) el.currentTime = trimIn ?? 0;
      else el.pause();
    }
    let idx: number | null = null;
    chapters.forEach((c, i) => {
      if (c.startS != null && c.startS <= t) idx = i;
    });
    if (idx !== active) setActive(idx);
  };

  const seek = (s: number, play: boolean) => {
    const el = ref.current;
    if (!el) return;
    try {
      el.currentTime = s;
    } catch {
      // not seekable yet
    }
    setTime(s);
    if (play) safePlay(el);
  };

  const trimmed = !!trimIn || trimOut != null;

  /** Back to the start of the trimmed range (0 with no trim-in). */
  const rewind = (el: HTMLVideoElement) => {
    try {
      el.currentTime = trimIn ?? 0;
    } catch {
      // not seekable yet
    }
  };

  const toggle = () => {
    const el = ref.current;
    if (!el) return;
    if (el.paused || el.ended) {
      // Stopped at trim-out or at the end: play the trimmed range again, not the tail past trim-out.
      if (el.ended || (trimOut != null && el.currentTime >= trimOut)) rewind(el);
      safePlay(el);
    } else safePause(el);
  };

  const fullscreen = () => {
    const el = frame.current;
    try {
      if (typeof document !== "undefined" && document.fullscreenElement) void document.exitFullscreen?.();
      else void el?.requestFullscreen?.()?.catch?.(() => undefined);
    } catch {
      // jsdom and browsers without the Fullscreen API
    }
  };

  const fit = aspect && Number.isFinite(aspect) && aspect > 0 && !compact;
  const btn = "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-white/85 transition-colors duration-over hover:bg-white/10 hover:text-white disabled:opacity-40";
  const icon = compact ? "size-3.5" : "size-4";

  return (
    <div data-testid={`${testIdPrefix}`} className={cn("space-y-3", className)}>
      <div
        ref={frame}
        data-testid={`${testIdPrefix}-frame`}
        data-playing={playing ? "true" : "false"}
        className={cn("group/player relative overflow-hidden rounded-grid bg-black", fit && "mx-auto max-w-full")}
        style={fit ? { aspectRatio: aspect!, width: `min(100%, calc(70vh * ${aspect}))` } : undefined}
      >
        <ScopedVideo
          ref={ref}
          data-testid={`${testIdPrefix}-video`}
          src={src}
          poster={poster ?? undefined}
          loop={loop && !trimmed}
          muted={muted}
          autoPlay={autoPlay && muted}
          playsInline
          preload="metadata"
          aria-label={title}
          onClick={toggle}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => {
            const el = ref.current;
            // The native loop is off for a trimmed clip (it would restart at 0), so loop it here.
            if (loop && trimmed && el) {
              rewind(el);
              safePlay(el);
            } else setPlaying(false);
          }}
          onLoadedMetadata={() => {
            const el = ref.current;
            if (el && Number.isFinite(el.duration)) setDuration(el.duration);
            if (trimIn && el) seek(trimIn, false); // restore the trim point; never start playback here
          }}
          onDurationChange={() => {
            const d = ref.current?.duration;
            if (d != null && Number.isFinite(d)) setDuration(d);
          }}
          onTimeUpdate={onTimeUpdate}
          className={cn("block w-full bg-black object-contain", fit ? "h-full" : "max-h-[70vh]")}
        />
        {!playing ? (
          <button
            type="button"
            data-testid={`${testIdPrefix}-play-overlay`}
            aria-label={`Play ${title}`}
            onClick={toggle}
            className="absolute inset-0 m-auto flex size-14 items-center justify-center rounded-full border-[1.5px] border-white/15 bg-black/40 text-white backdrop-blur-md transition-transform duration-over hover:scale-105"
          >
            <Play aria-hidden className="ml-0.5 size-6 fill-current" />
          </button>
        ) : null}
        <div
          data-testid={`${testIdPrefix}-bar`}
          className={cn(
            "absolute inset-x-0 bottom-0 flex items-center gap-1 bg-gradient-to-t from-black/70 to-transparent text-white transition-opacity duration-over-long",
            compact ? "px-1.5 pt-6 pb-1" : "px-3 pt-10 pb-2.5",
            playing ? "opacity-0 group-hover/player:opacity-100 group-focus-within/player:opacity-100" : "opacity-100",
          )}
        >
          <button
            type="button"
            data-testid={`${testIdPrefix}-play`}
            aria-label={playing ? `Pause ${title}` : `Play ${title}`}
            onClick={toggle}
            className={btn}
          >
            {playing ? <Pause aria-hidden className={cn(icon, "fill-current")} /> : <Play aria-hidden className={cn(icon, "fill-current")} />}
          </button>
          {!compact ? (
            <span data-testid={`${testIdPrefix}-time`} className="shrink-0 px-1 text-xs font-medium tabular-nums text-white/85">
              {formatTime(time)} / {duration ? formatTime(duration) : "–"}
            </span>
          ) : null}
          <input
            type="range"
            data-testid={`${testIdPrefix}-seek`}
            aria-label={`Seek ${title}`}
            aria-valuetext={`${formatTime(time)} of ${duration ? formatTime(duration) : "unknown"}`}
            min={0}
            max={duration || 0}
            step={0.01}
            value={Math.min(time, duration || 0)}
            disabled={!duration}
            onChange={(e) => seek(Number(e.target.value), false)}
            className="mx-1 h-1 min-w-0 flex-1 cursor-pointer accent-white disabled:cursor-default"
          />
          <button
            type="button"
            data-testid={`${testIdPrefix}-loop`}
            aria-label="Loop"
            aria-pressed={loop}
            disabled={!onLoopChange}
            onClick={() => onLoopChange?.(!loop)}
            className={cn(btn, loop ? "text-white" : "text-white/45")}
          >
            <Repeat aria-hidden className={icon} />
          </button>
          <button
            type="button"
            data-testid={`${testIdPrefix}-mute`}
            aria-label="Muted"
            aria-pressed={muted}
            disabled={!onMutedChange}
            onClick={() => onMutedChange?.(!muted)}
            className={btn}
          >
            {muted ? <VolumeX aria-hidden className={icon} /> : <Volume2 aria-hidden className={icon} />}
          </button>
          {!compact ? (
            <button type="button" data-testid={`${testIdPrefix}-fullscreen`} aria-label="Full screen" onClick={fullscreen} className={btn}>
              <Maximize aria-hidden className={icon} />
            </button>
          ) : null}
        </div>
      </div>
      {chapters.length > 0 && !compact ? (
        <ChapterList
          chapters={chapters}
          activeIndex={active}
          testIdPrefix={`${testIdPrefix}-chapter`}
          onPick={(c) => {
            if (c.startS != null) seek(c.startS, true);
          }}
        />
      ) : null}
    </div>
  );
}

/** Toggle with aria-pressed, in the keyboard-chip style. Read-only when onChange is missing. */
export function ToggleChip({ testId, label, pressed, onChange }: { testId: string; label: string; pressed: boolean; onChange?: (next: boolean) => void }) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-pressed={pressed}
      aria-label={label}
      disabled={!onChange}
      onClick={() => onChange?.(!pressed)}
      className={cn(
        "inline-flex h-7 items-center rounded-md border px-2.5 text-[12px] font-medium transition-colors duration-over disabled:opacity-60",
        pressed ? "border-gray-400 bg-gray-700 text-white" : "border-gray-700 bg-gray-800 text-gray-300 hover:text-white",
      )}
    >
      {label}
    </button>
  );
}
