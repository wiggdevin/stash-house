"use client";
/** Preview clock: play/pause/seek over [0, totalS] with requestAnimationFrame; stops at the end; no motion when paused. */
import { useCallback, useEffect, useRef, useState } from "react";

export function usePlayback(totalS: number) {
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const last = useRef<number | null>(null);
  const timeRef = useRef(0);
  timeRef.current = time;
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = (now: number) => {
      const dt = last.current == null ? 0 : (now - last.current) / 1000;
      last.current = now;
      const n = Math.min(totalS, timeRef.current + dt);
      timeRef.current = n;
      setTime(n);
      if (n >= totalS) setPlaying(false);
      else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      last.current = null;
    };
  }, [playing, totalS]);
  // Keep the playhead inside a clip that got shorter.
  useEffect(() => setTime((t) => Math.min(t, totalS)), [totalS]);
  const toggle = useCallback(() => {
    setPlaying((p) => {
      if (!p) setTime((t) => (t >= totalS - 0.05 ? 0 : t));
      return !p;
    });
  }, [totalS]);
  const seek = useCallback((s: number) => setTime(Math.min(totalS, Math.max(0, s))), [totalS]);
  return { time, playing, toggle, seek, pause: () => setPlaying(false) };
}
