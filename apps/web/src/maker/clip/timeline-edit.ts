/**
 * Pure clip timeline edits for the panel (Maker-E). Every edit returns a new timeline that still parses with
 * ClipTimelineSchema: durations are clamped so the clip stays within CLIP_LIMITS, overlays stay inside the clip, the
 * first segment is always a cut. Edits that cannot fit return `{refused}` with a reason the panel shows.
 */
import {
  CLIP_LIMITS,
  CLIP_MIN_SEGMENT_S,
  clipLayout,
  type ClipOverlay,
  type ClipSegment,
  type ClipTimeline,
  type FrameNode,
  type LayerNode,
} from "@stash/schema";

export type Edit = { timeline: ClipTimeline } | { refused: string };

export const DEFAULT_IMAGE_S = 2;
export const DEFAULT_VIDEO_S = 3;
export const OVERLAY_COLOR = "#fdfdfd";
export const CLIP_BACKGROUND = "#0e0e0e";

const round = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const CLIP_MAX_EDGE = 3840;
/** ClipSegmentSchema's bound on `inS` (10 h into a source); a larger typed value would fail the autosave. */
const MAX_IN_S = 36_000;
const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
const sumS = (segs: readonly ClipSegment[]) => segs.reduce((s, x) => s + x.durationS, 0);
/** Room left under the limit, rounded down to 0.01 s: a length clamped to it never rounds past it (audit 2026-12-15). */
const roomS = (usedS: number) => Math.floor((CLIP_LIMITS.maxDurationS - usedS) * 100 + 1e-6) / 100;

/** Next free id with this prefix (s1, s2 ... / o1, o2 ...). */
export function nextId(prefix: string, taken: readonly { id: string }[]): string {
  const used = new Set(taken.map((x) => x.id));
  for (let i = 1; ; i++) if (!used.has(`${prefix}${i}`)) return `${prefix}${i}`;
}

export interface NewSegment {
  itemId: string;
  part?: string | null;
  kind?: "image" | "video" | null;
  inS?: number;
  durationS?: number;
}

/** First segment is a cut; the rest keep their transition. */
const fixFirst = (segs: ClipSegment[]): ClipSegment[] => segs.map((s, i) => (i === 0 && s.transition !== "cut" ? { ...s, transition: "cut" } : s));

/**
 * Overlays clipped to the clip length. One that already ends inside the clip is kept as made, however close to the end
 * it starts (an agent caption may start in the last 50 ms); one the clip now cuts is dropped when under 50 ms would be
 * left of it (audit wave 3, 2026-12-15).
 */
function fitOverlays(overlays: readonly ClipOverlay[], totalS: number): ClipOverlay[] {
  const end = round(totalS);
  // "Inside" is checked against the exact length too: rounding a 2.004 s clip to 2.00 would cut a caption that ends at
  // 2.004 (review round 1). 1e-6 absorbs float error in the summed lengths.
  const inside = Math.max(totalS, end) + 1e-6;
  return overlays.flatMap((o) => (o.endS <= inside ? [o] : o.startS < totalS - 0.05 ? [{ ...o, endS: end }] : []));
}

/**
 * 0.01 s lengths can add up past the limit by float error (8.3 + 24.1 + 27.6 = 60.00000000000001), and the schema sums
 * them with no tolerance. While the sum, added in the schema's order, is over the limit, take 0.01 s off the `prefer`
 * segment, else off the last one that can lose it (audit 2026-12-15).
 */
function fitLimit(segs: ClipSegment[], prefer?: string): ClipSegment[] {
  let out = segs;
  const can = (s: ClipSegment) => s.durationS - 0.01 >= CLIP_MIN_SEGMENT_S;
  for (let n = 0; n < 3 && sumS(out) > CLIP_LIMITS.maxDurationS; n++) {
    let i = out.findIndex((s) => s.id === prefer && can(s));
    if (i < 0) i = out.findLastIndex(can);
    if (i < 0) break;
    out = out.map((s, k) => (k === i ? { ...s, durationS: round(s.durationS - 0.01) } : s));
  }
  return out;
}

function finish(t: ClipTimeline, prefer?: string): ClipTimeline {
  const segments = fitLimit(fixFirst(t.segments), prefer);
  return { ...t, segments, overlays: fitOverlays(t.overlays, clipLayout({ segments }).totalS) };
}

export function overlayFontSize(t: Pick<ClipTimeline, "width" | "height">): number {
  return Math.max(16, Math.round(Math.min(t.width, t.height) * 0.06));
}

/** A first timeline for a frame: its size (even), 30 fps, its background, and these segments. */
export function newTimeline(frame: Pick<FrameNode, "width" | "height" | "background">, segs: readonly NewSegment[]): Edit {
  // A frame can be up to 8192 px; a clip's edge is at most 3840, so scale down keeping the shape (audit 2026-12-09 #145).
  const k = Math.min(1, CLIP_MAX_EDGE / Math.max(frame.width, frame.height));
  const base: ClipTimeline = { width: Math.min(CLIP_MAX_EDGE, even(frame.width * k)), height: Math.min(CLIP_MAX_EDGE, even(frame.height * k)), fps: 30, background: frame.background ?? CLIP_BACKGROUND, segments: [], overlays: [] };
  return appendSegments(base, segs, { allowEmptyBase: true });
}

/** Segments from the frame's library layers, back to front: video layers keep their trims. */
export function segmentsFromLayers(layers: readonly LayerNode[]): NewSegment[] {
  return layers.map((l) => {
    const video = l.mediaKind === "video";
    const inS = video ? (l.trimIn ?? 0) : 0;
    const trimmed = video && l.trimOut != null && l.trimOut > inS ? l.trimOut - inS : null;
    return { itemId: l.itemId, part: l.part, kind: l.mediaKind, inS, durationS: trimmed ?? (video ? DEFAULT_VIDEO_S : DEFAULT_IMAGE_S) };
  });
}

/** Append segments at the end; shortens the last ones to fit 60 s, and refuses when nothing fits. */
export function appendSegments(t: ClipTimeline, add: readonly NewSegment[], opts: { allowEmptyBase?: boolean } = {}): Edit {
  if (!add.length) return { refused: "Nothing to add." };
  const room = CLIP_LIMITS.maxClips - t.segments.length;
  if (room <= 0) return { refused: `A clip holds at most ${CLIP_LIMITS.maxClips} segments.` };
  const segs = [...t.segments];
  for (const a of add.slice(0, room)) {
    const left = roomS(sumS(segs));
    if (left < CLIP_MIN_SEGMENT_S) break;
    const want = a.durationS ?? (a.kind === "video" ? DEFAULT_VIDEO_S : DEFAULT_IMAGE_S);
    const durationS = round(clamp(want, CLIP_MIN_SEGMENT_S, Math.min(left, CLIP_LIMITS.maxDurationS)));
    segs.push({ id: nextId("s", segs), itemId: a.itemId, part: a.part ?? null, inS: Math.max(0, a.inS ?? 0), durationS, fit: "cover", transition: segs.length ? "fade" : "cut", muted: true });
  }
  if (segs.length === t.segments.length && !(opts.allowEmptyBase && segs.length)) return { refused: `The clip is already ${CLIP_LIMITS.maxDurationS} s long.` };
  return { timeline: finish({ ...t, segments: segs }, segs.at(-1)?.id) };
}

export function updateSegment(t: ClipTimeline, id: string, patch: Partial<Pick<ClipSegment, "durationS" | "inS" | "fit" | "transition" | "muted">>): ClipTimeline {
  const others = sumS(t.segments.filter((s) => s.id !== id));
  const segments = t.segments.map((s) => {
    if (s.id !== id) return s;
    const next = { ...s, ...patch };
    if (patch.durationS !== undefined) next.durationS = round(clamp(patch.durationS, CLIP_MIN_SEGMENT_S, roomS(others)));
    if (patch.inS !== undefined) next.inS = round(clamp(patch.inS, 0, MAX_IN_S));
    return next;
  });
  return finish({ ...t, segments }, id);
}

export function removeSegment(t: ClipTimeline, id: string): Edit {
  if (t.segments.length <= 1) return { refused: "A clip needs at least one segment." };
  return { timeline: finish({ ...t, segments: t.segments.filter((s) => s.id !== id) }) };
}

export function duplicateSegment(t: ClipTimeline, id: string): Edit {
  const i = t.segments.findIndex((s) => s.id === id);
  const s = t.segments[i];
  if (!s) return { refused: "That segment is gone." };
  const r = appendSegments(t, [{ ...s, kind: null }]);
  if ("refused" in r) return r;
  // appendSegments put it at the end; move it right after the original.
  const copy = r.timeline.segments.at(-1)!;
  const rest = r.timeline.segments.slice(0, -1);
  rest.splice(i + 1, 0, { ...copy, fit: s.fit, transition: s.transition, muted: s.muted });
  return { timeline: finish({ ...r.timeline, segments: rest }, copy.id) };
}

/** Move a segment one place earlier (-1) or later (+1). */
export function moveSegment(t: ClipTimeline, id: string, dir: -1 | 1): ClipTimeline {
  const i = t.segments.findIndex((s) => s.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= t.segments.length) return t;
  const segments = [...t.segments];
  [segments[i], segments[j]] = [segments[j]!, segments[i]!];
  return finish({ ...t, segments });
}

export function addOverlay(t: ClipTimeline, atS: number, text = "Your caption"): Edit {
  if (t.overlays.length >= CLIP_LIMITS.maxOverlays) return { refused: `A clip holds at most ${CLIP_LIMITS.maxOverlays} text overlays.` };
  const totalS = clipLayout(t).totalS;
  const startS = round(clamp(atS, 0, Math.max(0, totalS - 0.5)));
  const endS = round(Math.min(totalS, startS + 2));
  const o: ClipOverlay = { id: nextId("o", t.overlays), text, startS, endS, fontItemId: null, fontSize: overlayFontSize(t), color: OVERLAY_COLOR, position: "bottom" };
  return { timeline: finish({ ...t, overlays: [...t.overlays, o] }) };
}

export function updateOverlay(t: ClipTimeline, id: string, patch: Partial<Omit<ClipOverlay, "id">>): ClipTimeline {
  const totalS = clipLayout(t).totalS;
  const overlays = t.overlays.map((o) => {
    if (o.id !== id) return o;
    const n = { ...o, ...patch };
    n.startS = round(clamp(n.startS, 0, totalS - 0.1));
    n.endS = round(clamp(n.endS, n.startS + 0.1, totalS));
    n.fontSize = clamp(Math.round(n.fontSize), 8, 400);
    if (!n.text.trim()) n.text = o.text;
    return n;
  });
  return finish({ ...t, overlays });
}

export const removeOverlay = (t: ClipTimeline, id: string): ClipTimeline => ({ ...t, overlays: t.overlays.filter((o) => o.id !== id) });

export const setClipSettings = (t: ClipTimeline, patch: Partial<Pick<ClipTimeline, "fps" | "background">>): ClipTimeline => ({ ...t, ...patch });

// ---------- preview clock ----------

export interface ClockAt {
  /** Index of the segment on top at this time (the incoming one during a crossfade). */
  index: number;
  segment: ClipSegment;
  /** Seconds into that segment's source. */
  sourceS: number;
  /** 0..1 opacity of the incoming segment during a crossfade; 1 otherwise. */
  mix: number;
  /** The outgoing segment during a crossfade. */
  under: { index: number; sourceS: number } | null;
}

/** What the preview shows at `timeS` (clamped to the clip). */
export function clockAt(t: ClipTimeline, timeS: number): ClockAt {
  const { segments: times, totalS } = clipLayout(t);
  const at = clamp(timeS, 0, Math.max(0, totalS - 1e-6));
  // The latest segment that has started: during a crossfade that is the incoming one.
  let index = 0;
  for (let k = times.length - 1; k >= 0; k--)
    if (at >= times[k]!.startS) {
      index = k;
      break;
    }
  const seg = t.segments[index]!;
  const tm = times[index]!;
  const into = at - tm.startS;
  const fading = tm.fadeS > 0 && into < tm.fadeS;
  const prev = fading ? index - 1 : -1;
  return {
    index,
    segment: seg,
    sourceS: seg.inS + into,
    mix: fading ? into / tm.fadeS : 1,
    under: prev >= 0 ? { index: prev, sourceS: t.segments[prev]!.inS + (at - times[prev]!.startS) } : null,
  };
}

export const overlaysAt = (t: ClipTimeline, timeS: number): ClipOverlay[] => t.overlays.filter((o) => timeS >= o.startS && timeS < o.endS);

export const totalSeconds = (t: ClipTimeline): number => clipLayout(t).totalS;

/** 0:04.5 style. */
export function formatTime(s: number): string {
  const v = Math.max(0, s);
  const m = Math.floor(v / 60);
  const sec = v - m * 60;
  return `${m}:${sec < 10 ? "0" : ""}${sec.toFixed(1)}`;
}
