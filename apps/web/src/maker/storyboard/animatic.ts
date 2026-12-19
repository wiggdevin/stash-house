import { CLIP_LIMITS, ClipTimelineSchema, type ClipTimeline, type FrameNode } from "@stash/schema";
import { shotOf } from "./model";

export function animaticSize(width: number, height: number) {
  const s = Math.min(1, 3840 / Math.max(width, height));
  const even = (n: number) => Math.max(2, Math.floor((n * s) / 2) * 2);
  return { width: even(width), height: even(height) };
}

export function animaticTimeline(frames: readonly FrameNode[]): ClipTimeline {
  if (!frames.length) throw new Error("the storyboard has no shots");
  if (frames.length > CLIP_LIMITS.maxClips) throw new Error(`an animatic holds ${CLIP_LIMITS.maxClips} shots at most`);
  const first = frames[0]!, size = animaticSize(Math.round(first.width), Math.round(first.height));
  return ClipTimelineSchema.parse({
    ...size, fps: 30,
    background: /^#[0-9a-f]{6}$/i.test(String(first.background)) ? first.background : "#000000",
    segments: frames.map((f, i) => {
      const shot = shotOf(f, i);
      return {
        id: `shot-${i + 1}`, itemId: f.id, part: null, inS: 0, durationS: shot.durationS,
        fit: Math.abs(Math.log(f.width / f.height / (size.width / size.height))) <= 0.01 ? "cover" : "contain",
        transition: i === 0 ? "cut" : shot.transition, muted: true,
      };
    }),
    overlays: [],
  });
}
