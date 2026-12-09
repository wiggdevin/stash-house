/** Apply planned recipe operations to a clip timeline. Pure; the result is re-validated by ClipTimelineSchema. */
import { CLIP_LIMITS, CLIP_MIN_SEGMENT_S, ClipTimelineSchema, clipLayout, type ClipTimeline, type RecipeOp } from "@stash/schema";

/** The recipe could not be applied without breaking a clip limit; the message says why. */
export class RecipeError extends Error {}

const round = (n: number) => Math.round(n * 100) / 100;

function fitTotal(t: ClipTimeline, target: number): ClipTimeline {
  const now = clipLayout(t).totalS;
  if (now <= 0) return t;
  const k = target / now;
  const segments = t.segments.map((s) => ({ ...s, durationS: Math.max(CLIP_MIN_SEGMENT_S, round(s.durationS * k)) }));
  const total = clipLayout({ segments }).totalS;
  const overlays = t.overlays.map((o) => {
    const startS = Math.min(round(o.startS * k), Math.max(0, total - 0.1));
    return { ...o, startS, endS: Math.max(startS + 0.1, Math.min(round(o.endS * k), total)) };
  });
  return { ...t, segments, overlays };
}

const nextId = (t: ClipTimeline) => {
  for (let i = 1; ; i++) if (!t.overlays.some((o) => o.id === `rc${i}`)) return `rc${i}`;
};

function applyOne(t: ClipTimeline, op: RecipeOp): ClipTimeline {
  switch (op.op) {
    case "set_duration":
      return { ...t, segments: t.segments.map((s) => ({ ...s, durationS: op.seconds })) };
    case "fit_total":
      return fitTotal(t, op.seconds);
    case "set_transition":
      return { ...t, segments: t.segments.map((s, i) => ({ ...s, transition: i === 0 ? "cut" : op.transition })) };
    case "set_fit":
      return { ...t, segments: t.segments.map((s) => ({ ...s, fit: op.fit })) };
    case "set_fps":
      return { ...t, fps: op.fps };
    case "set_muted":
      return { ...t, segments: t.segments.map((s) => ({ ...s, muted: op.muted })) };
    case "set_background":
      return { ...t, background: op.hex };
    case "add_caption": {
      if (t.overlays.length >= CLIP_LIMITS.maxOverlays) return t;
      const total = clipLayout(t).totalS;
      const fontSize = Math.max(16, Math.round(Math.min(t.width, t.height) * 0.06));
      return { ...t, overlays: [...t.overlays, { id: nextId(t), text: op.text, startS: 0, endS: round(total), fontItemId: null, fontSize, color: "#fdfdfd", position: op.position }] };
    }
  }
}

/** Ops apply in order; a total over the clip limit is scaled back to it, and overlays are kept inside the clip. */
export function applyRecipeOps(t: ClipTimeline, ops: readonly RecipeOp[]): ClipTimeline {
  let out = ops.reduce(applyOne, t);
  // Scale back only what can shrink: segments already at the minimum stay, so the rest take the whole cut (audit #95).
  const MAX = CLIP_LIMITS.maxDurationS - 0.01;
  for (let pass = 0; pass < 6; pass++) {
    const sum = out.segments.reduce((a, x) => a + x.durationS, 0);
    if (sum <= MAX) break;
    const fixed = out.segments.filter((s) => s.durationS <= CLIP_MIN_SEGMENT_S).length * CLIP_MIN_SEGMENT_S;
    const k = Math.max(0, MAX - fixed) / Math.max(1e-6, sum - fixed);
    out = { ...out, segments: out.segments.map((s) => ({ ...s, durationS: Math.max(CLIP_MIN_SEGMENT_S, Math.floor(s.durationS * k * 100) / 100) })) };
  }
  const total = clipLayout(out).totalS;
  out = {
    ...out,
    overlays: out.overlays
      .filter((o) => o.startS < total - 0.05)
      .map((o) => ({ ...o, endS: Math.min(o.endS, round(total)) }))
      .filter((o) => o.endS > o.startS),
  };
  const parsed = ClipTimelineSchema.safeParse(out);
  if (!parsed.success) {
    // e.g. many minimum-length segments still sum past the clip limit after scaling back (audit 2026-12-09 #95).
    throw new RecipeError(`this recipe cannot fit the clip: ${parsed.error.issues[0]?.message ?? "invalid timeline"}`);
  }
  return parsed.data;
}
