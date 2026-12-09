"use client";
import { ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
/**
 * Clip preview (Maker-E): draws the timeline at `time` the way the render will (fit, crossfade, text overlays), from
 * the resolved local sources. Text is sized in container units so it scales with the preview like the MP4.
 */
import { clipSourceKey, type ClipSegment, type ClipSource, type ClipTimeline } from "@stash/schema";
import { ImageOff } from "lucide-react";
import { useEffect, useRef } from "react";
import { clockAt, overlaysAt } from "./timeline-edit";

function Media({ seg, src, sourceS, playing, opacity, volume = 1, testId }: { seg: ClipSegment; src: ClipSource | undefined; sourceS: number; playing: boolean; opacity: number; volume?: number; testId: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const fit = seg.fit === "contain" ? "object-contain" : "object-cover";
  useEffect(() => {
    // The render crossfades the sound with the picture (acrossfade); the preview follows the same mix (audit #39).
    if (ref.current) ref.current.volume = Math.min(1, Math.max(0, volume));
  }, [volume]);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    // Seek when the clock and the element disagree (a jump, a new segment, or a pause).
    if (!playing || Math.abs(v.currentTime - sourceS) > 0.3) {
      try {
        v.currentTime = sourceS;
      } catch {
        /* not seekable yet */
      }
    }
    if (playing && v.paused) void v.play().catch(() => {});
    if (!playing && !v.paused) v.pause();
  }, [sourceS, playing]);
  if (!src)
    return (
      <div data-testid={testId} className="absolute inset-0 grid place-items-center text-xs text-gray-500" style={{ opacity }}>
        <span className="flex items-center gap-1.5">
          <ImageOff className="size-4" aria-hidden /> Source not available
        </span>
      </div>
    );
  if (src.kind === "video")
    return (
      <ScopedVideo
        ref={ref}
        data-testid={testId}
        src={src.url}
        poster={src.poster ?? undefined}
        muted={seg.muted}
        playsInline
        preload="auto"
        aria-hidden
        className={`absolute inset-0 size-full ${fit}`}
        style={{ opacity }}
      />
    );
  // eslint-disable-next-line @next/next/no-img-element
  return <ScopedImg data-testid={testId} src={src.url} alt="" className={`absolute inset-0 size-full ${fit}`} style={{ opacity }} />;
}

export function Preview({ timeline: t, sources, time, playing }: { timeline: ClipTimeline; sources: Record<string, ClipSource>; time: number; playing: boolean }) {
  const at = clockAt(t, time);
  const under = at.under ? t.segments[at.under.index]! : null;
  const portrait = t.height > t.width;
  return (
    <div className="flex justify-center rounded-[10px] bg-black/40 p-2">
      <div
        data-testid="clip-preview"
        role="img"
        aria-label={`Clip preview at ${time.toFixed(1)} seconds, segment ${at.index + 1} of ${t.segments.length}`}
        className="relative overflow-hidden rounded-md [container-type:inline-size]"
        style={{ aspectRatio: `${t.width} / ${t.height}`, background: t.background, width: portrait ? `${Math.round((t.width / t.height) * 100 * 0.62)}%` : "100%" }}
      >
        {under ? <Media key={`u-${under.id}`} seg={under} src={sources[clipSourceKey(under)]} sourceS={at.under!.sourceS} playing={playing} opacity={1} volume={1 - at.mix} testId="clip-preview-under" /> : null}
        <Media key={`m-${at.segment.id}`} seg={at.segment} src={sources[clipSourceKey(at.segment)]} sourceS={at.sourceS} playing={playing} opacity={at.mix} volume={at.mix} testId="clip-preview-media" />
        {overlaysAt(t, time).map((o) => (
          <div
            key={o.id}
            data-testid={`clip-preview-text-${o.id}`}
            className={`absolute inset-x-[6%] flex justify-center text-center leading-tight font-semibold break-words whitespace-pre-wrap ${
              o.position === "top" ? "top-[7%]" : o.position === "center" ? "top-1/2 -translate-y-1/2" : "bottom-[7%]"
            }`}
            style={{ color: o.color, fontSize: `${(o.fontSize / t.width) * 100}cqw`, textShadow: "0 0.04em 0.18em rgba(0,0,0,.55)" }}
          >
            {o.text}
          </div>
        ))}
      </div>
    </div>
  );
}
