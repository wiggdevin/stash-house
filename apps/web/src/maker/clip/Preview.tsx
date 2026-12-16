"use client";
import { ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
/**
 * Clip preview (Maker-E): draws the timeline at `time` the way the render will (fit, crossfade, text overlays), from
 * the resolved local sources. Text is sized in container units so it scales with the preview like the MP4.
 */
import { CAPTION_FALLBACK, CAPTION_LINE_HEIGHT, CAPTION_WEIGHT, CAPTION_WIDTH, captionAlign, captionFontFile, captionPadding, captionShadow } from "@stash/maker";
import { clipSourceKey, mediaUrl, type ClipOverlay, type ClipSegment, type ClipSource, type ClipTimeline } from "@stash/schema";
import { useQuery } from "@tanstack/react-query";
import { ImageOff } from "lucide-react";
import { useEffect, useRef } from "react";
import { api, keys } from "@/library/api-client";
import { fontFaceRules, fontFamilyFor } from "../node-css";
import { clockAt, overlaysAt } from "./timeline-edit";

function Media({ seg, src, sourceS, playing, volume = 1, testId }: { seg: ClipSegment; src: ClipSource | undefined; sourceS: number; playing: boolean; volume?: number; testId: string }) {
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
    // src: a source that resolves after the first render (the first autosave) mounts the video late; seek it then too.
  }, [sourceS, playing, src?.url]);
  if (!src)
    return (
      <div data-testid={testId} className="absolute inset-0 grid place-items-center text-xs text-gray-500">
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
      />
    );
  // eslint-disable-next-line @next/next/no-img-element
  return <ScopedImg data-testid={testId} src={src.url} alt="" className={`absolute inset-0 size-full ${fit}`} />;
}

function Caption({ overlay, timeline }: { overlay: ClipOverlay; timeline: ClipTimeline }) {
  const id = overlay.fontItemId;
  const font = useQuery({ queryKey: keys.item(id ?? ""), queryFn: ({ signal }) => api.item(id!, signal), enabled: !!id });
  const file = font.data?.kind === "font-family" ? captionFontFile(font.data.payload.files) : undefined;
  const family = file && id ? fontFamilyFor(`clip-caption-${id}`) : null;
  const css = family && file && id ? fontFaceRules([{ itemId: id, family, url: mediaUrl(file.media), weight: String(CAPTION_WEIGHT), style: "normal" }]) : null;
  const px = (value: number) => `${(value / timeline.width) * 100}cqw`;
  return (
    <div className="pointer-events-none absolute inset-0 flex flex-col items-center" style={{ justifyContent: captionAlign(overlay.position), padding: px(captionPadding(timeline)) }}>
      {css ? <style>{css}</style> : null}
      <p className="m-0 whitespace-pre-wrap text-center [overflow-wrap:anywhere]" data-testid={`clip-preview-text-${overlay.id}`}
        style={{ maxWidth: CAPTION_WIDTH, color: overlay.color, fontFamily: family ? `"${family}", ${CAPTION_FALLBACK}` : CAPTION_FALLBACK, fontSize: px(overlay.fontSize), fontWeight: CAPTION_WEIGHT, lineHeight: CAPTION_LINE_HEIGHT, textShadow: captionShadow(px) }}>
        {overlay.text}
      </p>
    </div>
  );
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
        {under ? <Media key={`u-${under.id}`} seg={under} src={sources[clipSourceKey(under)]} sourceS={at.under!.sourceS} playing={playing} volume={1 - at.mix} testId="clip-preview-under" /> : null}
        <div className="absolute inset-0" style={{ backgroundColor: t.background, opacity: at.mix }}>
          <Media key={`m-${at.segment.id}`} seg={at.segment} src={sources[clipSourceKey(at.segment)]} sourceS={at.sourceS} playing={playing} volume={at.mix} testId="clip-preview-media" />
        </div>
        {overlaysAt(t, time).map((o) => <Caption key={o.id} overlay={o} timeline={t} />)}
      </div>
    </div>
  );
}
