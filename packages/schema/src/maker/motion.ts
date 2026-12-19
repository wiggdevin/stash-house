import { z } from "zod";
import { nodeId } from "./shared";

export const MOTION_LIMITS = { maxDurationS: 15, minDurationS: 0.5, fps: [24, 30] as const, maxSteps: 24 } as const;
export const MOTION_DEFAULTS = { durationS: 5, fps: 30 } as const;

export const ANIM_PROPS = ["x", "y", "scale", "rotate", "opacity"] as const;
const AnimPropSchema = z.enum(ANIM_PROPS);
export type AnimProp = z.infer<typeof AnimPropSchema>;

export const EASES = {
  linear: [0, 0, 1, 1], easeIn: [0.42, 0, 1, 1], easeOut: [0, 0, 0.58, 1], easeInOut: [0.42, 0, 0.58, 1],
  backOut: [0.34, 1.56, 0.64, 1], easeOutExpo: [0.16, 1, 0.3, 1], popOut: [0.34, 1.25, 0.64, 1],
} as const satisfies Record<string, readonly [number, number, number, number]>;
export type EaseName = keyof typeof EASES;
const EaseSchema = z.enum(Object.keys(EASES) as [EaseName, ...EaseName[]]);

const PROP_RANGE: Record<AnimProp, readonly [number, number]> = { x: [-8192, 8192], y: [-8192, 8192], scale: [0, 8], rotate: [-3600, 3600], opacity: [0, 1] };

const AnimStepSchema = z.strictObject({
  prop: AnimPropSchema, t: z.number().min(0).max(MOTION_LIMITS.maxDurationS),
  dur: z.number().min(0.05).max(MOTION_LIMITS.maxDurationS),
  from: z.number().min(-8192).max(8192), to: z.number().min(-8192).max(8192), ease: EaseSchema,
}).superRefine((s, ctx) => {
  const [lo, hi] = PROP_RANGE[s.prop];
  for (const k of ["from", "to"] as const)
    if (s[k] < lo || s[k] > hi) ctx.addIssue({ code: "custom", path: [k], message: `${s.prop} must be between ${lo} and ${hi}` });
});
export type AnimStep = z.infer<typeof AnimStepSchema>;
export const NodeAnimSchema = z.array(AnimStepSchema).max(MOTION_LIMITS.maxSteps);
export type NodeAnim = z.infer<typeof NodeAnimSchema>;

export const MotionFpsSchema = z.union([z.literal(24), z.literal(30)]);
const durationRange = `durationS must be between ${MOTION_LIMITS.minDurationS} and ${MOTION_LIMITS.maxDurationS} seconds`;
export const MotionDurationSchema = z.number().min(MOTION_LIMITS.minDurationS, durationRange).max(MOTION_LIMITS.maxDurationS, durationRange);

export function cubicBezier(x1: number, y1: number, x2: number, y2: number, p: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sx = (u: number) => ((ax * u + bx) * u + cx) * u;
  const sy = (u: number) => ((ay * u + by) * u + cy) * u;
  const dx = (u: number) => (3 * ax * u + 2 * bx) * u + cx;
  let u = p;
  for (let i = 0; i < 8; i++) {
    const err = sx(u) - p;
    if (Math.abs(err) < 1e-7) return sy(u);
    const d = dx(u);
    if (Math.abs(d) < 1e-6) break;
    u -= err / d;
  }
  let lo = 0, hi = 1;
  u = p;
  for (let i = 0; i < 40; i++) {
    const x = sx(u);
    if (Math.abs(x - p) < 1e-7) break;
    if (x < p) lo = u; else hi = u;
    u = (lo + hi) / 2;
  }
  return sy(u);
}
export const ease = (name: EaseName, p: number): number => { const [x1, y1, x2, y2] = EASES[name]; return cubicBezier(x1, y1, x2, y2, p); };

export type Pose = Record<AnimProp, number>;
export const REST_POSE: Readonly<Pose> = { x: 0, y: 0, scale: 1, rotate: 0, opacity: 1 };

export function animSettleS(anims: readonly (readonly AnimStep[] | null | undefined)[]): number {
  let end = 0;
  for (const steps of anims) for (const s of steps ?? []) end = Math.max(end, s.t + s.dur);
  return end;
}

export function poseAt(steps: readonly AnimStep[] | null | undefined, t: number): Pose {
  const pose: Pose = { ...REST_POSE };
  if (!steps?.length) return pose;
  for (const prop of ANIM_PROPS) {
    const mine = steps.filter((s) => s.prop === prop).sort((a, b) => a.t - b.t);
    if (!mine.length) continue;
    let cur: AnimStep | null = null;
    for (const s of mine) if (s.t <= t) cur = s;
    if (!cur) { pose[prop] = mine[0]!.from; continue; }
    const p = (t - cur.t) / cur.dur;
    pose[prop] = p >= 1 ? cur.to : cur.from + (cur.to - cur.from) * ease(cur.ease, Math.max(0, p));
  }
  return pose;
}

export const MOTION_PRESETS = ["fade-up", "slide-in-left", "scale-pop", "stagger-fade", "hold-then-cut"] as const;
export const MotionPresetSchema = z.enum(MOTION_PRESETS);
export type MotionPreset = z.infer<typeof MotionPresetSchema>;
export const MOTION_PRESET_LABEL: Record<MotionPreset, string> = {
  "fade-up": "Fade up", "slide-in-left": "Slide in left", "scale-pop": "Scale pop",
  "stagger-fade": "Stagger fade", "hold-then-cut": "Hold, then cut",
};

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const PRESET_DEFS: Record<MotionPreset, readonly [AnimProp, number, number, number, EaseName, number?][]> = {
  "fade-up": [["opacity", 0, 1, 0.6, "easeOutExpo"], ["y", 40, 0, 0.6, "easeOutExpo"]],
  "slide-in-left": [["opacity", 0, 1, 0.5, "easeOutExpo"], ["x", -120, 0, 0.65, "easeOut"]],
  "scale-pop": [["opacity", 0, 1, 0.35, "easeOutExpo"], ["scale", 0.6, 1, 0.45, "popOut"]],
  "stagger-fade": [["opacity", 0, 1, 0.5, "easeOutExpo"], ["y", 16, 0, 0.55, "easeOutExpo"]],
  "hold-then-cut": [["opacity", 0, 1, 0.05, "linear", 0.4], ["y", 24, 0, 0.55, "easeOutExpo", 0.4]],
};

export function presetSteps(preset: MotionPreset, opts: { index?: number; stagger?: number } = {}): AnimStep[] {
  const delay = round3((opts.index ?? 0) * (opts.stagger ?? (preset === "stagger-fade" ? 0.1 : 0)));
  return PRESET_DEFS[preset].map(([prop, from, to, dur, easeName, at = 0]) => ({ prop, t: round3(delay + at), dur, from, to, ease: easeName }));
}

export function planPreset(preset: MotionPreset, nodeIds: readonly string[], stagger?: number): { ok: true; plan: { nodeId: string; steps: AnimStep[] }[] } | { ok: false; error: string } {
  const plan = nodeIds.map((nodeId, index) => ({ nodeId, steps: presetSteps(preset, { index, stagger }) }));
  const bad = plan.findIndex((p) => !NodeAnimSchema.safeParse(p.steps).success);
  if (bad < 0) return { ok: true, plan };
  const last = nodeIds.length - 1;
  const fits = last > 0 ? Math.floor(((MOTION_LIMITS.maxDurationS - 1) / last) * 100) / 100 : 0;
  return { ok: false, error: `that stagger starts layer ${bad + 1} of ${nodeIds.length} after ${MOTION_LIMITS.maxDurationS} s; use a stagger of ${fits} s or less, or fewer layers` };
}

export const MOTION_MAKER_TOOL_INPUTS = {
  animate_nodes: z.strictObject({
    frameId: nodeId, durationS: MotionDurationSchema.optional(),
    set: z.array(z.strictObject({ nodeId, steps: NodeAnimSchema })).min(1).max(48).optional(),
    preset: MotionPresetSchema.optional(), nodeIds: z.array(nodeId).min(1).max(48).optional(),
    stagger: z.number().min(0).max(2).optional(),
  }).superRefine((v, ctx) => {
    const bySteps = v.set !== undefined;
    const byPreset = v.preset !== undefined || v.nodeIds !== undefined || v.stagger !== undefined;
    if (!bySteps && !byPreset && v.durationS !== undefined) return;
    if (bySteps === byPreset) ctx.addIssue({ code: "custom", message: "give durationS, set, or preset with nodeIds (never both set and preset)" });
    else if (byPreset && (!v.preset || !v.nodeIds)) ctx.addIssue({ code: "custom", message: "a preset needs nodeIds" });
  }),
  render_motion: z.strictObject({ frameId: nodeId }),
} as const;
