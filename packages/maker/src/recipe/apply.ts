import { CLIP_LIMITS, CLIP_MIN_SEGMENT_S, ClipTimelineSchema, clipLayout, type ClipTimeline, type RecipeOp } from "@stash/schema";

export class RecipeError extends Error {}

const round = (n: number) => Math.round(n * 100) / 100;
const sumOf = (segments: readonly { durationS: number }[]) => segments.reduce((a, x) => a + x.durationS, 0);

function fitTotal(t: ClipTimeline, target: number): ClipTimeline {
  const now = clipLayout(t).totalS;
  if (now <= 0) return t;
  const scaled = (k: number) => t.segments.map((s) => ({ ...s, durationS: Math.max(CLIP_MIN_SEGMENT_S, round(s.durationS * k)) }));
  const fits = (segments: ClipTimeline["segments"]) => sumOf(segments) <= CLIP_LIMITS.maxDurationS + 1e-9 && clipLayout({ segments }).totalS <= target + 0.005;
  let lo = 0, hi = Math.max(1, target / now);
  for (let i = 0; i < 40 && fits(scaled(hi)); i++) hi *= 2;
  for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; if (fits(scaled(mid))) lo = mid; else hi = mid; }
  const segments = scaled(lo);
  const order = segments.map((s, i) => [s.durationS, i] as const).sort((a, b) => b[0] - a[0]).map(([, i]) => i);
  for (let pass = 0, grew = true; pass < 10 && grew; pass++) {
    grew = false;
    for (const i of order) {
      const s = segments[i]!;
      if (s.durationS + 0.01 > CLIP_LIMITS.maxDurationS) continue;
      segments[i] = { ...s, durationS: round(s.durationS + 0.01) };
      if (fits(segments)) grew = true; else segments[i] = s;
    }
  }
  const total = clipLayout({ segments }).totalS, r = total / now;
  const overlays = t.overlays.map((o) => {
    const startS = Math.min(round(o.startS * r), Math.max(0, total - 0.1));
    return { ...o, startS, endS: Math.max(startS + 0.1, Math.min(round(o.endS * r), total)) };
  });
  return { ...t, segments, overlays };
}

function applyOne(t: ClipTimeline, op: RecipeOp): ClipTimeline {
  switch (op.op) {
    case "set_duration": return { ...t, segments: t.segments.map((s) => ({ ...s, durationS: op.seconds })) };
    case "fit_total": return fitTotal(t, op.seconds);
    case "set_transition": return { ...t, segments: t.segments.map((s, i) => ({ ...s, transition: i === 0 ? "cut" : op.transition })) };
    case "set_fit": return { ...t, segments: t.segments.map((s) => ({ ...s, fit: op.fit })) };
    case "set_fps": return { ...t, fps: op.fps };
    case "set_muted": return { ...t, segments: t.segments.map((s) => ({ ...s, muted: op.muted })) };
    case "set_background": return { ...t, background: op.hex };
    case "add_caption": {
      if (t.overlays.length >= CLIP_LIMITS.maxOverlays) throw new RecipeError(`this recipe adds a caption, but the clip already has the most captions (${CLIP_LIMITS.maxOverlays})`);
      let id = "rc1";
      for (let i = 1; t.overlays.some((o) => o.id === id); i++) id = `rc${i + 1}`;
      return { ...t, overlays: [...t.overlays, { id, text: op.text, startS: 0, endS: round(clipLayout(t).totalS), fontItemId: null, fontSize: Math.max(16, Math.round(Math.min(t.width, t.height) * 0.06)), color: "#fdfdfd", position: op.position }] };
    }
  }
}

export function applyRecipeOps(t: ClipTimeline, ops: readonly RecipeOp[]): ClipTimeline {
  let out = ops.reduce(applyOne, t);
  const MAX = CLIP_LIMITS.maxDurationS - 0.01;
  for (let pass = 0; pass < 6; pass++) {
    const sum = sumOf(out.segments);
    if (sum <= CLIP_LIMITS.maxDurationS) break;
    const fixed = out.segments.filter((s) => s.durationS <= CLIP_MIN_SEGMENT_S).length * CLIP_MIN_SEGMENT_S;
    const k = Math.max(0, MAX - fixed) / Math.max(1e-6, sum - fixed);
    out = { ...out, segments: out.segments.map((s) => ({ ...s, durationS: Math.max(CLIP_MIN_SEGMENT_S, Math.floor(s.durationS * k * 100) / 100) })) };
  }
  const total = clipLayout(out).totalS;
  out = { ...out, overlays: out.overlays.filter((o) => o.startS < total - 0.05).map((o) => ({ ...o, endS: Math.min(o.endS, round(total)) })).filter((o) => o.endS > o.startS) };
  const parsed = ClipTimelineSchema.safeParse(out);
  if (!parsed.success) throw new RecipeError(`this recipe cannot fit the clip: ${parsed.error.issues[0]?.message ?? "invalid timeline"}`);
  return parsed.data;
}
