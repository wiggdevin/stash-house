"use client";
import type { NativeNode } from "@stash/schema";
import { Pause, Play } from "lucide-react";
import { animate, type AnimationPlaybackControls } from "motion/react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { cn } from "@/lib/cn";
import { IconButton } from "@/ui";
import { focusRing } from "../clip/ui";
import { shotAt, type Shot, type ShotTime } from "./model";
import { ShotPicture } from "./ShotPicture";

interface Playhead { time: number; playing: boolean; play: () => void; pause: () => void; seek: (t: number) => void }
const clock = (s: number) => `${Math.floor(s / 60)}:${(s - Math.floor(s / 60) * 60).toFixed(1).padStart(4, "0")}`;

export function usePlayhead(totalS: number, onEnd?: () => void): Playhead {
  const [time, setTime] = useState(0), [playing, setPlaying] = useState(false), controls = useRef<AnimationPlaybackControls | null>(null), timeRef = useRef(0), endRef = useRef(onEnd);
  endRef.current = onEnd;
  useEffect(() => {
    if (totalS <= 0) return;
    const c = animate(0, totalS, { duration: totalS, ease: "linear", autoplay: false, onUpdate: (v) => { timeRef.current = v; setTime(v); }, onComplete: () => { setPlaying(false); endRef.current?.(); } });
    c.time = Math.min(timeRef.current, totalS); controls.current = c; setPlaying(false);
    return () => { c.stop(); controls.current = null; };
  }, [totalS]);
  return {
    time, playing,
    play: () => { const c = controls.current; if (!c) return; if (timeRef.current >= totalS - 1e-3) c.time = 0; c.play(); setPlaying(true); },
    pause: () => { controls.current?.pause(); setPlaying(false); },
    seek: (t) => { const v = Math.max(0, Math.min(totalS, t)); timeRef.current = v; setTime(v); if (controls.current) controls.current.time = v; },
  };
}

export function PlayerView({ shots, kids, layout, time, width, playhead }: { shots: readonly Shot[]; kids: ReadonlyMap<string, NativeNode[]>; layout: { segments: ShotTime[]; totalS: number }; time: number; width: number; playhead: Playhead }) {
  const at = shotAt(layout, time), shot = shots[at.index], prev = at.fadeIn < 1 ? shots[at.index - 1] : undefined;
  const first = shots[0]?.frame, height = Math.min(Math.round(width * (first ? first.height / first.width : 9 / 16)), 240);
  return (
    <div className="relative overflow-hidden rounded-row bg-page" style={{ width, height }} data-testid="sb-player" data-shot={at.index + 1}>
      {prev && <ShotPicture testId="sb-player-prev" frame={prev.frame} kids={kids.get(prev.id) ?? []} width={width} height={height} className="absolute inset-0" style={{ position: "absolute", background: "transparent" }} />}
      {shot && <ShotPicture testId="sb-player-shot" frame={shot.frame} kids={kids.get(shot.id) ?? []} width={width} height={height} className="absolute inset-0" style={{ position: "absolute", opacity: at.fadeIn, background: "transparent" }} />}
      <div className="inner-rim absolute bottom-2 left-2 flex items-center gap-1 rounded-control bg-surface pr-3">
        <IconButton data-testid="sb-play" icon={playhead.playing ? Pause : Play} label={playhead.playing ? "Pause" : "Play the board"} onClick={playhead.playing ? playhead.pause : playhead.play} />
        <span className="text-xs whitespace-nowrap text-gray-300 tabular-nums" data-testid="sb-clock">
          {shot ? playhead.playing ? <span className="font-medium text-white">{`Playing shot ${at.index + 1} · `}</span> : `Shot ${at.index + 1} · ` : ""}{clock(time)} / {clock(layout.totalS)}
        </span>
      </div>
    </div>
  );
}

export function ScrubBar({ shots, layout, time, current, onSeek }: { shots: readonly Shot[]; layout: { segments: ShotTime[]; totalS: number }; time: number; current: string | null; onSeek: (t: number) => void }) {
  const bar = useRef<HTMLDivElement>(null), total = Math.max(layout.totalS, 1e-6);
  const seekAt = (cx: number) => { const r = bar.current?.getBoundingClientRect(); if (r) onSeek(((cx - r.left) / r.width) * layout.totalS); };
  const down = (e: ReactPointerEvent<HTMLDivElement>) => { if (e.button === 0) { e.currentTarget.setPointerCapture(e.pointerId); seekAt(e.clientX); } };
  return (
    <div
      ref={bar} role="slider" tabIndex={0} data-testid="sb-scrub"
      aria-label="Board time" aria-valuemin={0} aria-valuemax={Math.round(layout.totalS * 10) / 10} aria-valuenow={Math.round(time * 10) / 10} aria-valuetext={`${time.toFixed(1)} of ${layout.totalS.toFixed(1)} seconds`}
      onPointerDown={down} onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && seekAt(e.clientX)}
      onKeyDown={(e) => { const d = e.key === "ArrowLeft" ? -0.5 : e.key === "ArrowRight" ? 0.5 : 0; if (d) { e.preventDefault(); onSeek(time + d); } }}
      className={cn("relative h-7 cursor-pointer touch-none rounded-row max-sm:h-11 pointer-coarse:h-11", focusRing)}
    >
      {layout.segments.map((s, i) => {
        const on = shots[i]?.id === current;
        return (
          <div
            key={s.id} data-testid={`sb-seg-${i + 1}`}
            className={cn("@container absolute top-1 bottom-1 rounded-media transition-colors duration-100", on ? "bg-white/30" : "bg-white/10")}
            style={{ left: `calc(${(s.startS / total) * 100}% + 1px)`, width: `calc(${((s.endS - s.startS) / total) * 100}% - 2px)` }}
          >
            {/* A segment too narrow for its number shows none; the slider still names the time. */}
            <span className={cn("absolute top-1/2 left-1.5 hidden -translate-y-1/2 text-xs tabular-nums", i < 9 ? "@min-[18px]:block" : "@min-[28px]:block", on ? "text-white" : "text-gray-300")}>{i + 1}</span>
          </div>
        );
      })}
      <div aria-hidden className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-white" style={{ left: `${(time / total) * 100}%` }} data-testid="sb-playhead" />
    </div>
  );
}
