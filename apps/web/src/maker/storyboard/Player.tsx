"use client";
/**
 * Storyboard player and scrub bar (S1). One Motion animation is the playhead: `animate(0, totalS, { duration: totalS,
 * ease: "linear", autoplay: false, onUpdate })`. Play calls `play()`, the scrub sets `controls.time`. The shot at a time
 * comes from the board layout (clipLayout over the shot keys), so the scrub segments, the player and the animatic agree.
 * Canvas nodes never move during playback; the canvas only highlights the current shot (the overlay).
 */
import type { NativeNode } from "@stash/schema";
import { animate, type AnimationPlaybackControls } from "motion/react";
import { Pause, Play } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { cn } from "@/lib/cn";
import { focusRing } from "../clip/ui";
import { shotAt, type Shot, type ShotTime } from "./model";
import { ShotPicture } from "./ShotPicture";

export interface Playhead {
  time: number;
  playing: boolean;
  play: () => void;
  pause: () => void;
  seek: (t: number) => void;
}

/** The board's playhead. A new length (a shot got longer) keeps the time where it was. */
export function usePlayhead(totalS: number, onEnd?: () => void): Playhead {
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const controls = useRef<AnimationPlaybackControls | null>(null);
  const timeRef = useRef(0);
  const endRef = useRef(onEnd);
  endRef.current = onEnd;
  useEffect(() => {
    if (totalS <= 0) return;
    const c = animate(0, totalS, {
      duration: totalS,
      ease: "linear",
      autoplay: false,
      onUpdate: (v) => {
        timeRef.current = v;
        setTime(v);
      },
      onComplete: () => {
        setPlaying(false);
        endRef.current?.();
      },
    });
    c.time = Math.min(timeRef.current, totalS);
    controls.current = c;
    setPlaying(false);
    return () => {
      c.stop();
      controls.current = null;
    };
  }, [totalS]);
  return {
    time,
    playing,
    play: () => {
      const c = controls.current;
      if (!c) return;
      // At the end, Play starts over.
      if (timeRef.current >= totalS - 1e-3) c.time = 0;
      c.play();
      setPlaying(true);
    },
    pause: () => {
      controls.current?.pause();
      setPlaying(false);
    },
    seek: (t) => {
      const c = controls.current;
      const v = Math.max(0, Math.min(totalS, t));
      timeRef.current = v;
      setTime(v);
      if (c) c.time = v;
    },
  };
}

const clock = (s: number) => {
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
};

/** The current shot drawn the way the export draws it; a fade crossfades from the shot before. */
export function PlayerView({
  shots,
  kids,
  layout,
  time,
  width,
  playhead,
}: {
  shots: readonly Shot[];
  kids: ReadonlyMap<string, NativeNode[]>;
  layout: { segments: ShotTime[]; totalS: number };
  time: number;
  width: number;
  playhead: Playhead;
}) {
  const at = shotAt(layout, time);
  const shot = shots[at.index];
  const prev = at.fadeIn < 1 ? shots[at.index - 1] : undefined;
  const first = shots[0]?.frame;
  const aspect = first ? first.height / first.width : 9 / 16;
  // Tall boards (vertical shots) cap the player's height so the strip stays in view.
  const height = Math.min(Math.round(width * aspect), 240);
  return (
    <div className="relative overflow-hidden rounded-[14px] bg-black" style={{ width, height }} data-testid="sb-player" data-shot={at.index + 1}>
      {prev ? <ShotPicture testId="sb-player-prev" frame={prev.frame} kids={kids.get(prev.id) ?? []} width={width} height={height} className="absolute inset-0" style={{ position: "absolute", background: "transparent" }} /> : null}
      {shot ? (
        <ShotPicture
          testId="sb-player-shot"
          frame={shot.frame}
          kids={kids.get(shot.id) ?? []}
          width={width}
          height={height}
          className="absolute inset-0"
          style={{ position: "absolute", opacity: at.fadeIn, background: "transparent" }}
        />
      ) : null}
      <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-gradient-to-t from-black/70 to-transparent px-2 pt-6 pb-2">
        <button
          type="button"
          data-testid="sb-play"
          aria-label={playhead.playing ? "Pause" : "Play the board"}
          onClick={playhead.playing ? playhead.pause : playhead.play}
          className={cn("grid size-8 place-items-center rounded-full bg-white/15 text-[#fdfdfd] backdrop-blur-md transition-colors duration-150 hover:bg-white/25 max-sm:size-11", focusRing)}
        >
          {playhead.playing ? <Pause className="size-4" aria-hidden /> : <Play className="size-4" aria-hidden />}
        </button>
        <span className="text-[11px] text-white/80 tabular-nums" data-testid="sb-clock">
          {/* While playing the clock names the playing shot in amber, apart from the edited shot (3z WARN 9). */}
          {shot ? playhead.playing ? <span className="font-medium text-amber-300">{`Playing shot ${at.index + 1} · `}</span> : `Shot ${at.index + 1} · ` : ""}
          {clock(time)} / {clock(layout.totalS)}
        </span>
      </div>
    </div>
  );
}

/**
 * Each shot's segment is as wide as its share of the board, so pacing reads at a glance. Press or drag anywhere to
 * scrub; the playhead is a 1.5px `#fdfdfd` line (the clip timeline's).
 */
export function ScrubBar({ shots, layout, time, current, onSeek }: { shots: readonly Shot[]; layout: { segments: ShotTime[]; totalS: number }; time: number; current: string | null; onSeek: (t: number) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const total = Math.max(layout.totalS, 1e-6);
  const seekAt = (clientX: number) => {
    const r = bar.current?.getBoundingClientRect();
    if (r) onSeek(((clientX - r.left) / r.width) * layout.totalS);
  };
  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    seekAt(e.clientX);
  };
  return (
    <div
      ref={bar}
      role="slider"
      tabIndex={0}
      aria-label="Board time"
      aria-valuemin={0}
      aria-valuemax={Math.round(layout.totalS * 10) / 10}
      aria-valuenow={Math.round(time * 10) / 10}
      aria-valuetext={`${time.toFixed(1)} of ${layout.totalS.toFixed(1)} seconds`}
      data-testid="sb-scrub"
      onPointerDown={down}
      onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && seekAt(e.clientX)}
      onKeyDown={(e) => {
        const d = e.key === "ArrowLeft" ? -0.5 : e.key === "ArrowRight" ? 0.5 : 0;
        if (d) {
          e.preventDefault();
          onSeek(time + d);
        }
      }}
      className={cn("relative h-7 cursor-pointer touch-none rounded-[8px] max-sm:h-11", focusRing)}
    >
      {layout.segments.map((s, i) => (
        <div
          key={s.id}
          data-testid={`sb-seg-${i + 1}`}
          className={cn("absolute top-1 bottom-1 rounded-[6px] transition-colors duration-100", shots[i]?.id === current ? "bg-white/30" : "bg-white/[0.09]")}
          style={{ left: `calc(${(s.startS / total) * 100}% + 1px)`, width: `calc(${((s.endS - s.startS) / total) * 100}% - 2px)` }}
        >
          <span className="absolute top-1/2 left-1.5 -translate-y-1/2 text-[10px] text-white/70 tabular-nums">{i + 1}</span>
        </div>
      ))}
      <div aria-hidden className="pointer-events-none absolute top-0 bottom-0 w-[1.5px] bg-[#fdfdfd]" style={{ left: `${(time / total) * 100}%` }} data-testid="sb-playhead" />
    </div>
  );
}
