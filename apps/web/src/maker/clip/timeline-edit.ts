import { CLIP_LIMITS, CLIP_MIN_SEGMENT_S, clipLayout, type ClipOverlay, type ClipSegment, type ClipTimeline, type FrameNode, type LayerNode } from "@stash/schema";

export type Edit = { timeline: ClipTimeline } | { refused: string };
export interface NewSegment { itemId: string; part?: string | null; kind?: "image" | "video" | null; inS?: number; durationS?: number }
export const DEFAULT_IMAGE_S = 2;
export const DEFAULT_VIDEO_S = 3;
export const CLIP_BACKGROUND = "#0e0e0e";

const round = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
const sumS = (segs: readonly ClipSegment[]) => segs.reduce((s, x) => s + x.durationS, 0);
const roomS = (usedS: number) => Math.floor((CLIP_LIMITS.maxDurationS - usedS) * 100 + 1e-6) / 100;

export function nextId(prefix: string, taken: readonly { id: string }[]): string {
  const used = new Set(taken.map((x) => x.id));
  for (let i = 1; ; i++) if (!used.has(`${prefix}${i}`)) return `${prefix}${i}`;
}

function finish(t: ClipTimeline, prefer?: string): ClipTimeline {
  let segments = t.segments.map((s, i) => (i === 0 && s.transition !== "cut" ? { ...s, transition: "cut" as const } : s));
  const can = (s: ClipSegment) => s.durationS - 0.01 >= CLIP_MIN_SEGMENT_S;
  for (let n = 0; n < 3 && sumS(segments) > CLIP_LIMITS.maxDurationS; n++) {
    let i = segments.findIndex((s) => s.id === prefer && can(s));
    if (i < 0) i = segments.findLastIndex(can);
    if (i < 0) break;
    segments = segments.map((s, k) => (k === i ? { ...s, durationS: round(s.durationS - 0.01) } : s));
  }
  const totalS = clipLayout({ segments }).totalS;
  const end = round(totalS);
  const inside = Math.max(totalS, end) + 1e-6;
  return { ...t, segments, overlays: t.overlays.flatMap((o) => (o.endS <= inside ? [o] : o.startS < totalS - 0.05 ? [{ ...o, endS: end }] : [])) };
}

export function newTimeline(frame: Pick<FrameNode, "width" | "height" | "background">, segs: readonly NewSegment[]): Edit {
  const k = Math.min(1, 3840 / Math.max(frame.width, frame.height));
  return appendSegments({ width: Math.min(3840, even(frame.width * k)), height: Math.min(3840, even(frame.height * k)), fps: 30, background: frame.background ?? CLIP_BACKGROUND, segments: [], overlays: [] }, segs, { allowEmptyBase: true });
}

export const segmentsFromLayers = (layers: readonly LayerNode[]): NewSegment[] =>
  layers.map((l) => {
    const video = l.mediaKind === "video";
    const inS = video ? (l.trimIn ?? 0) : 0;
    const trimmed = video && l.trimOut != null && l.trimOut > inS ? l.trimOut - inS : null;
    return { itemId: l.itemId, part: l.part, kind: l.mediaKind, inS, durationS: trimmed ?? (video ? DEFAULT_VIDEO_S : DEFAULT_IMAGE_S) };
  });

export function appendSegments(t: ClipTimeline, add: readonly NewSegment[], opts: { allowEmptyBase?: boolean } = {}): Edit {
  if (!add.length) return { refused: "Nothing to add." };
  const room = CLIP_LIMITS.maxClips - t.segments.length;
  if (room <= 0) return { refused: `A clip holds at most ${CLIP_LIMITS.maxClips} segments.` };
  const segs = [...t.segments];
  for (const a of add.slice(0, room)) {
    const left = roomS(sumS(segs));
    if (left < CLIP_MIN_SEGMENT_S) break;
    const want = a.durationS ?? (a.kind === "video" ? DEFAULT_VIDEO_S : DEFAULT_IMAGE_S);
    segs.push({ id: nextId("s", segs), itemId: a.itemId, part: a.part ?? null, inS: Math.max(0, a.inS ?? 0), durationS: round(clamp(want, CLIP_MIN_SEGMENT_S, Math.min(left, CLIP_LIMITS.maxDurationS))), fit: "cover", transition: segs.length ? "fade" : "cut", muted: true });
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
    if (patch.inS !== undefined) next.inS = round(clamp(patch.inS, 0, 36_000));
    return next;
  });
  return finish({ ...t, segments }, id);
}

export const removeSegment = (t: ClipTimeline, id: string): Edit =>
  t.segments.length <= 1 ? { refused: "A clip needs at least one segment." } : { timeline: finish({ ...t, segments: t.segments.filter((s) => s.id !== id) }) };

export function duplicateSegment(t: ClipTimeline, id: string): Edit {
  const i = t.segments.findIndex((s) => s.id === id);
  const s = t.segments[i];
  if (!s) return { refused: "That segment is gone." };
  const r = appendSegments(t, [{ ...s, kind: null }]);
  if ("refused" in r) return r;
  const copy = r.timeline.segments.at(-1)!;
  const rest = r.timeline.segments.slice(0, -1);
  rest.splice(i + 1, 0, { ...copy, fit: s.fit, transition: s.transition, muted: s.muted });
  return { timeline: finish({ ...r.timeline, segments: rest }, copy.id) };
}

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
  const o: ClipOverlay = { id: nextId("o", t.overlays), text, startS, endS: round(Math.min(totalS, startS + 2)), fontItemId: null, fontSize: Math.max(16, Math.round(Math.min(t.width, t.height) * 0.06)), color: "#fdfdfd", position: "bottom" };
  return { timeline: finish({ ...t, overlays: [...t.overlays, o] }) };
}

export function updateOverlay(t: ClipTimeline, id: string, patch: Partial<Omit<ClipOverlay, "id">>): ClipTimeline {
  const totalS = clipLayout(t).totalS;
  return finish({ ...t, overlays: t.overlays.map((o) => {
    if (o.id !== id) return o;
    const n = { ...o, ...patch };
    n.startS = round(clamp(n.startS, 0, totalS - 0.1));
    n.endS = round(clamp(n.endS, n.startS + 0.1, totalS));
    n.fontSize = clamp(Math.round(n.fontSize), 8, 400);
    if (!n.text.trim()) n.text = o.text;
    return n;
  }) });
}

export const removeOverlay = (t: ClipTimeline, id: string): ClipTimeline => ({ ...t, overlays: t.overlays.filter((o) => o.id !== id) });
export const setClipSettings = (t: ClipTimeline, patch: Partial<Pick<ClipTimeline, "fps" | "background">>): ClipTimeline => ({ ...t, ...patch });

export function clockAt(t: ClipTimeline, timeS: number) {
  const { segments: times, totalS } = clipLayout(t);
  const at = clamp(timeS, 0, Math.max(0, totalS - 1e-6));
  let index = 0;
  for (let k = times.length - 1; k >= 0; k--) if (at >= times[k]!.startS) { index = k; break; }
  const seg = t.segments[index]!;
  const tm = times[index]!;
  const into = at - tm.startS;
  const fading = tm.fadeS > 0 && into < tm.fadeS;
  const prev = fading ? index - 1 : -1;
  return { index, segment: seg, sourceS: seg.inS + into, mix: fading ? into / tm.fadeS : 1, under: prev >= 0 ? { index: prev, sourceS: t.segments[prev]!.inS + (at - times[prev]!.startS) } : null };
}

export const overlaysAt = (t: ClipTimeline, timeS: number): ClipOverlay[] => t.overlays.filter((o) => timeS >= o.startS && timeS < o.endS);
export const totalSeconds = (t: ClipTimeline): number => clipLayout(t).totalS;
export const formatTime = (s: number): string => { const v = Math.max(0, s), m = Math.floor(v / 60), sec = v - m * 60; return `${m}:${sec < 10 ? "0" : ""}${sec.toFixed(1)}`; };
