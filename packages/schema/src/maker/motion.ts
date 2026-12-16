import { z } from "zod";
import { nodeId } from "./shared";

/**
 * Motion graphic (wave 3, make-types spec section 4). Owner: integrator (W3-0); M1 may empty MOTION_MAKER_PENDING.
 * A node in a frame may carry `anim`: steps on transform and opacity only. `poseAt` is the one place that turns steps
 * into a pose at time t: the canvas player (a linear Motion clock) and the scriptless export page both call it, so
 * preview and render cannot drift. Pure and dependency-free (its own cubic-bezier solver), like `clipLayout`.
 * Imports only `shared.ts`: `nodes.ts` imports this one.
 */

export const MOTION_LIMITS = {
  /** Longest motion frame, seconds. */
  maxDurationS: 15,
  minDurationS: 0.5,
  fps: [24, 30] as const,
  /** Steps one node may carry. */
  maxSteps: 24,
} as const;

/** What a motion frame plays when its keys are unset. */
export const MOTION_DEFAULTS = { durationS: 5, fps: 30 } as const;

export const ANIM_PROPS = ["x", "y", "scale", "rotate", "opacity"] as const;
export const AnimPropSchema = z.enum(ANIM_PROPS);
export type AnimProp = z.infer<typeof AnimPropSchema>;

/** Named cubic-bezier quads [x1, y1, x2, y2]. easeOutExpo is the repo's ease-out-expo (docs/design/DESIGN.md). */
export const EASES = {
  linear: [0, 0, 1, 1],
  easeIn: [0.42, 0, 1, 1],
  easeOut: [0, 0, 0.58, 1],
  easeInOut: [0.42, 0, 0.58, 1],
  backOut: [0.34, 1.56, 0.64, 1],
  easeOutExpo: [0.16, 1, 0.3, 1],
  popOut: [0.34, 1.25, 0.64, 1],
} as const satisfies Record<string, readonly [number, number, number, number]>;
export type EaseName = keyof typeof EASES;
export const EaseSchema = z.enum(Object.keys(EASES) as [EaseName, ...EaseName[]]);

/** Allowed value range per prop: x, y in frame px offset; scale 0..8; rotate degrees; opacity 0..1. */
const PROP_RANGE: Record<AnimProp, readonly [number, number]> = {
  x: [-8192, 8192],
  y: [-8192, 8192],
  scale: [0, 8],
  rotate: [-3600, 3600],
  opacity: [0, 1],
};

/** A strict subset of the library MotionSpec timeline step; `target` is the node itself, so it is dropped. */
export const AnimStepSchema = z
  .strictObject({
    prop: AnimPropSchema,
    /** Start, seconds. */
    t: z.number().min(0).max(MOTION_LIMITS.maxDurationS),
    dur: z.number().min(0.05).max(MOTION_LIMITS.maxDurationS),
    from: z.number().min(-8192).max(8192),
    to: z.number().min(-8192).max(8192),
    ease: EaseSchema,
  })
  .superRefine((s, ctx) => {
    const [lo, hi] = PROP_RANGE[s.prop];
    for (const k of ["from", "to"] as const) {
      if (s[k] < lo || s[k] > hi) ctx.addIssue({ code: "custom", path: [k], message: `${s.prop} must be between ${lo} and ${hi}` });
    }
  });
export type AnimStep = z.infer<typeof AnimStepSchema>;

/** The flat child key `anim` (Yjs; the array is replaced whole). */
export const NodeAnimSchema = z.array(AnimStepSchema).max(MOTION_LIMITS.maxSteps);
export type NodeAnim = z.infer<typeof NodeAnimSchema>;

export const MotionFpsSchema = z.union([z.literal(24), z.literal(30)]);
const durationRange = `durationS must be between ${MOTION_LIMITS.minDurationS} and ${MOTION_LIMITS.maxDurationS} seconds`;
export const MotionDurationSchema = z.number().min(MOTION_LIMITS.minDurationS, durationRange).max(MOTION_LIMITS.maxDurationS, durationRange);

// ---------- easing ----------

/** y of a CSS cubic-bezier(x1, y1, x2, y2) at x = p (0..1). Newton steps, then bisection when the slope is flat. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number, p: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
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
  let lo = 0;
  let hi = 1;
  u = p;
  for (let i = 0; i < 40; i++) {
    const x = sx(u);
    if (Math.abs(x - p) < 1e-7) break;
    if (x < p) lo = u;
    else hi = u;
    u = (lo + hi) / 2;
  }
  return sy(u);
}

export const ease = (name: EaseName, p: number): number => {
  const [x1, y1, x2, y2] = EASES[name];
  return cubicBezier(x1, y1, x2, y2, p);
};

// ---------- pose ----------

export type Pose = Record<AnimProp, number>;
/** A node with no step for a prop stays here. Rest opacity is 1: the node keeps its own opacity inside the wrapper. */
export const REST_POSE: Readonly<Pose> = { x: 0, y: 0, scale: 1, rotate: 0, opacity: 1 };

/**
 * When every step of these layers has ended, seconds (0 with no step). A motion graphic's Made thumbnail is grabbed
 * here, so it shows the settled composition rather than a blank opening frame (3z BLOCK 1).
 */
export function animSettleS(anims: readonly (readonly AnimStep[] | null | undefined)[]): number {
  let end = 0;
  for (const steps of anims) for (const s of steps ?? []) end = Math.max(end, s.t + s.dur);
  return end;
}

/**
 * The pose at time t (seconds). Per prop: take the last step with `step.t <= t`; inside it mix from → to with the
 * eased progress, after it hold `to`. Before the first step, hold the first step's `from`. Props with no step stay at
 * rest. Opacity is not clamped here (an overshooting ease may pass 1); `poseCss` clamps it.
 */
export function poseAt(steps: readonly AnimStep[] | null | undefined, t: number): Pose {
  const pose: Pose = { ...REST_POSE };
  if (!steps?.length) return pose;
  for (const prop of ANIM_PROPS) {
    // Stable sort by start: two steps at the same t keep their stored order, and the later one wins.
    const mine = steps.filter((s) => s.prop === prop).sort((a, b) => a.t - b.t);
    if (!mine.length) continue;
    let cur = null as AnimStep | null;
    for (const s of mine) if (s.t <= t) cur = s;
    if (!cur) {
      pose[prop] = mine[0]!.from;
      continue;
    }
    const p = (t - cur.t) / cur.dur;
    pose[prop] = p >= 1 ? cur.to : cur.from + (cur.to - cur.from) * ease(cur.ease, Math.max(0, p));
  }
  return pose;
}

// ---------- presets ----------

export const MOTION_PRESETS = ["fade-up", "slide-in-left", "scale-pop", "stagger-fade", "hold-then-cut"] as const;
export const MotionPresetSchema = z.enum(MOTION_PRESETS);
export type MotionPreset = z.infer<typeof MotionPresetSchema>;

export const MOTION_PRESET_LABEL: Record<MotionPreset, string> = {
  "fade-up": "Fade up",
  "slide-in-left": "Slide in left",
  "scale-pop": "Scale pop",
  "stagger-fade": "Stagger fade",
  "hold-then-cut": "Hold, then cut",
};

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * The steps a preset writes for the node at `index` of the chosen nodes.
 * `stagger` (s) delays each later node; stagger-fade defaults to 0.1.
 */
export function presetSteps(preset: MotionPreset, opts: { index?: number; stagger?: number } = {}): AnimStep[] {
  const delay = round3((opts.index ?? 0) * (opts.stagger ?? (preset === "stagger-fade" ? 0.1 : 0)));
  const step = (prop: AnimProp, from: number, to: number, dur: number, easeName: EaseName, at = 0): AnimStep => ({ prop, t: round3(delay + at), dur, from, to, ease: easeName });
  switch (preset) {
    case "fade-up":
      return [step("opacity", 0, 1, 0.6, "easeOutExpo"), step("y", 40, 0, 0.6, "easeOutExpo")];
    case "slide-in-left":
      return [step("opacity", 0, 1, 0.5, "easeOutExpo"), step("x", -120, 0, 0.65, "easeOut")];
    case "scale-pop":
      return [step("opacity", 0, 1, 0.35, "easeOutExpo"), step("scale", 0.6, 1, 0.45, "popOut")];
    case "stagger-fade":
      return [step("opacity", 0, 1, 0.5, "easeOutExpo"), step("y", 16, 0, 0.55, "easeOutExpo")];
    case "hold-then-cut":
      // Hidden, then a hard cut in at 0.4 s with a short settle.
      return [step("opacity", 0, 1, 0.05, "linear", 0.4), step("y", 24, 0, 0.55, "easeOutExpo", 0.4)];
  }
}

/**
 * The steps a preset writes on each of `nodeIds`, every list checked against NodeAnimSchema before anything is written
 * (a Yjs transaction does not roll back on a throw). A stagger that starts a later node past the step cap is refused
 * with a message naming the longest stagger that fits.
 */
export function planPreset(preset: MotionPreset, nodeIds: readonly string[], stagger?: number): { ok: true; plan: { nodeId: string; steps: AnimStep[] }[] } | { ok: false; error: string } {
  const plan = nodeIds.map((nodeId, index) => ({ nodeId, steps: presetSteps(preset, { index, stagger }) }));
  const bad = plan.findIndex((p) => !NodeAnimSchema.safeParse(p.steps).success);
  if (bad < 0) return { ok: true, plan };
  const last = nodeIds.length - 1;
  const fits = last > 0 ? Math.floor(((MOTION_LIMITS.maxDurationS - 1) / last) * 100) / 100 : 0;
  return { ok: false, error: `that stagger starts layer ${bad + 1} of ${nodeIds.length} after ${MOTION_LIMITS.maxDurationS} s; use a stagger of ${fits} s or less, or fewer layers` };
}

// ---------- agent tools ----------


export const MOTION_MAKER_TOOL_INPUTS = {
  /**
   * Write animation steps on nodes of a motion frame: explicit steps per node (`set`), or a preset over `nodeIds`
   * with an optional stagger. An own or selected frame can also change length independently.
   */
  animate_nodes: z
    .strictObject({
      frameId: nodeId,
      durationS: MotionDurationSchema.optional(),
      set: z.array(z.strictObject({ nodeId, steps: NodeAnimSchema })).min(1).max(48).optional(),
      preset: MotionPresetSchema.optional(),
      nodeIds: z.array(nodeId).min(1).max(48).optional(),
      stagger: z.number().min(0).max(2).optional(),
    })
    .superRefine((v, ctx) => {
      const bySteps = v.set !== undefined;
      const byPreset = v.preset !== undefined || v.nodeIds !== undefined || v.stagger !== undefined;
      if (!bySteps && !byPreset && v.durationS !== undefined) return;
      if (bySteps === byPreset) ctx.addIssue({ code: "custom", message: "give durationS, set, or preset with nodeIds (never both set and preset)" });
      else if (byPreset && (!v.preset || !v.nodeIds)) ctx.addIssue({ code: "custom", message: "a preset needs nodeIds" });
    }),
  /** Render a motion frame to MP4 (headless frames into ffmpeg). Uses the renders cap. */
  render_motion: z.strictObject({ frameId: nodeId }),
} as const;

/** M1 emptied this: animate_nodes and render_motion work (packages/agent/src/maker/motion.ts). */
export const MOTION_MAKER_PENDING: readonly (keyof typeof MOTION_MAKER_TOOL_INPUTS)[] = [];
