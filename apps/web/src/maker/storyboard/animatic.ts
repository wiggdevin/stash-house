/**
 * Storyboard animatic timeline (S2, pure). One still per shot, in shot order, with the shot's length and its cut or
 * fade, as a clip timeline the existing ffmpeg graph renders. Each segment's `itemId` is the shot frame id.
 * Size: the first shot's, scaled down to fit 3840 and rounded down to even sides (ClipTimelineSchema).
 * Fit: a shot with the board's shape (within 1 %) covers the frame, so rounding an odd side down to even crops at most a
 * pixel or two instead of leaving a 1 px bar of background (`contain` pads it). A shot of another shape is letterboxed
 * on the board background.
 * The expected length is `clipLayout(timeline).totalS` (a fade overlaps two shots), the same as the player's.
 */
import { CLIP_LIMITS, ClipTimelineSchema, type ClipTimeline } from "@stash/schema";
import type { FrameNode } from "@stash/schema";
import { shotOf } from "./model";

export const ANIMATIC_FPS = 30;
const MAX_SIDE = 3840;

/** Even sides that keep the aspect, at most 3840 on the long side. */
export function animaticSize(width: number, height: number): { width: number; height: number } {
  const s = Math.min(1, MAX_SIDE / Math.max(width, height));
  const even = (n: number) => Math.max(2, Math.floor((n * s) / 2) * 2);
  return { width: even(width), height: even(height) };
}

const HEX6 = /^#[0-9a-f]{6}$/i;
/** Largest |ln(shot aspect / board aspect)| that still counts as the board's shape (about 1 %). */
const SAME_SHAPE = 0.01;

/** The animatic of the shots in page order. Throws a ZodError when it does not fit the clip limits. */
export function animaticTimeline(frames: readonly FrameNode[]): ClipTimeline {
  if (!frames.length) throw new Error("the storyboard has no shots");
  if (frames.length > CLIP_LIMITS.maxClips) throw new Error(`an animatic holds ${CLIP_LIMITS.maxClips} shots at most`);
  const first = frames[0]!;
  const size = animaticSize(Math.round(first.width), Math.round(first.height));
  return ClipTimelineSchema.parse({
    ...size,
    fps: ANIMATIC_FPS,
    background: HEX6.test(String(first.background)) ? first.background : "#000000",
    segments: frames.map((f, i) => {
      const shot = shotOf(f, i);
      return {
        id: `shot-${i + 1}`,
        itemId: f.id,
        part: null,
        inS: 0,
        durationS: shot.durationS,
        fit: Math.abs(Math.log(f.width / f.height / (size.width / size.height))) <= SAME_SHAPE ? "cover" : "contain",
        transition: i === 0 ? "cut" : shot.transition,
        muted: true,
      };
    }),
    overlays: [],
  });
}
