// The pose a skeleton that is not a calibrated figure shows for its clip: the anchor's sideways move from rest is taken
// off every root joint, so the clip plays in place while the member's path carries it. Intake (is a clip still, does it
// loop), the snapshot schema (the same two questions for stored samples) and the evaluator all use this one rule.
import { normalizeJson } from "./hash.ts";
import { add, dist, qangle, qconj, qrot, scale, sub } from "./math.ts";
import { chainGlobals, globals, hasSize, jointMatrices, jointPositions, topoOrder, type Global } from "./rig.ts";
import { reached } from "./timeline.ts";
import type { ClipJoint, Joint, JointPose, Quat, Skeleton, Vec3 } from "./types.ts";

/**
 * A clip loops when its first and last poses agree this closely: a turn in degrees, a move as a share of the height,
 * and a joint's size on each axis as a share of the larger of the two.
 */
export const CLIP_LOOP_TOLERANCE = { rotationDeg: 1, offsetOfHeight: 0.01, sizeRatio: 0.01 };
/**
 * A clip is still when every turn stays within this many radians, every joint within this share of the height, and
 * every size within this share of its first sample (the share intake calls a change of size).
 */
export const CLIP_STILL_TOLERANCE = { rotationRad: 1e-6, offsetOfHeight: 1e-6, sizeRatio: 1e-4 };

export type SkeletonFrame = {
  joints: readonly Joint[];
  anchor: number;
  /** Parent-first order: the skin may list joints in any order. */
  order: readonly number[];
  /** Rest globals, model space. */
  rest: readonly Global[];
  /** Model to member turn: "sideways" is in member axes (member +Y is up). */
  toMember: Quat;
};

export function skeletonFrame(joints: readonly Joint[], anchor: number, toMember: Quat): SkeletonFrame | null {
  const order = topoOrder(joints.map((j) => j.parent));
  if (!order || anchor < 0 || anchor >= joints.length) return null;
  return { joints, anchor, order, rest: globals(joints, undefined, order), toMember };
}

/** The sideways part (member axes) of a model-space move, back in model space. */
function sideways(f: SkeletonFrame, d: Vec3): Vec3 {
  const m = qrot(f.toMember, d);
  return qrot(qconj(f.toMember), [m[0], 0, m[2]]);
}

/** Locals with the anchor's sideways move from rest taken off every root joint. */
export function inPlace(f: SkeletonFrame, locals: readonly JointPose[]): JointPose[] {
  const back = sideways(f, sub(jointPositions(f.joints, locals, f.order)[f.anchor]!, f.rest[f.anchor]!.pos));
  return locals.map((l, k) => (f.joints[k]!.parent !== null ? l : l.size ? { positionM: sub(l.positionM, back), rotation: l.rotation, size: l.size } : { positionM: sub(l.positionM, back), rotation: l.rotation }));
}

/** Rest locals with a clip's samples at frame `at`. */
export function clipLocals(f: SkeletonFrame, byName: ReadonlyMap<string, number>, joints: readonly ClipJoint[], at: number): JointPose[] {
  const locals: JointPose[] = f.joints.map((j) => j.restLocal);
  for (const cj of joints) {
    const k = byName.get(cj.joint);
    if (k === undefined) continue;
    const r = cj.rotation, t = cj.translation, s = cj.scale;
    const l: JointPose = {
      positionM: t ? [t[3 * at]!, t[3 * at + 1]!, t[3 * at + 2]!] : locals[k]!.positionM,
      rotation: r ? [r[4 * at]!, r[4 * at + 1]!, r[4 * at + 2]!, r[4 * at + 3]!] : locals[k]!.rotation,
    };
    if (s) l.size = [s[3 * at]!, s[3 * at + 1]!, s[3 * at + 2]!];
    locals[k] = l;
  }
  return locals;
}

/** Do two sizes differ, on any axis, by more than this share of the larger? */
const sizesDiffer = (a: readonly number[], i: number, b: readonly number[], k: number, ratio: number): boolean => {
  for (let d = 0; d < 3; d++) {
    const x = a[3 * i + d]!, y = b[3 * k + d]!;
    if (Math.abs(x - y) > ratio * Math.max(Math.abs(x), Math.abs(y))) return true;
  }
  return false;
};

const namesOf = (f: SkeletonFrame) => new Map(f.joints.map((j, k) => [j.name, k]));

/**
 * Does the clip leave the skeleton in one pose throughout, as the stage shows it? With every turn fixed, a joint moves
 * by its own and its keyed ancestors' position changes, carried through each one's parent turn and scale at the first
 * sample: work in proportion to the samples, not to every joint at every frame.
 */
export function clipIsStill(f: SkeletonFrame, joints: readonly ClipJoint[], frames: number, height: number): boolean {
  for (const cj of joints) {
    const r = cj.rotation, sz = cj.scale;
    if (r) for (let k = 1; k < frames; k++) if (qangle([r[0]!, r[1]!, r[2]!, r[3]!], [r[4 * k]!, r[4 * k + 1]!, r[4 * k + 2]!, r[4 * k + 3]!]) > CLIP_STILL_TOLERANCE.rotationRad) return false;
    // A joint that grows or shrinks changes the pose, whatever it holds.
    if (sz) for (let k = 1; k < frames; k++) if (sizesDiffer(sz, 0, sz, k, CLIP_STILL_TOLERANCE.sizeRatio)) return false;
  }
  const byName = namesOf(f);
  const moved = new Map<number, readonly number[]>();
  for (const cj of joints) { const k = byName.get(cj.joint); if (k !== undefined && cj.translation) moved.set(k, cj.translation); }
  if (!moved.size) return true;
  const first = clipLocals(f, byName, joints, 0);
  const g = chainGlobals(f.joints, first, f.order);
  // With sizes (held, or the clip was not still above), a move is carried through the parent's whole matrix at the first sample.
  const m = hasSize(first) ? jointMatrices(f.joints, first, f.order) : null;
  /** The nearest joint at or above j whose position the clip keys, or -1. */
  const keyed = (j: number | null): number => { while (j !== null && !moved.has(j)) j = f.joints[j]!.parent; return j ?? -1; };
  const up = new Map([...moved.keys()].map((a) => [a, keyed(f.joints[a]!.parent)]));
  const order = f.order.filter((j) => moved.has(j));
  const tol = CLIP_STILL_TOLERANCE.offsetOfHeight * height;
  const free = f.joints.some((_, j) => keyed(j) < 0);
  const anchorKey = keyed(f.anchor);
  const shift = new Map<number, Vec3>();
  for (let k = 1; k < frames; k++) {
    for (const a of order) {
      const t = moved.get(a)!, p = f.joints[a]!.parent;
      const d: Vec3 = [t[3 * k]! - t[0]!, t[3 * k + 1]! - t[1]!, t[3 * k + 2]! - t[2]!];
      const pm = p === null || !m ? null : m[p]!;
      const own: Vec3 = p === null ? d : pm ? [pm[0]! * d[0] + pm[4]! * d[1] + pm[8]! * d[2], pm[1]! * d[0] + pm[5]! * d[1] + pm[9]! * d[2], pm[2]! * d[0] + pm[6]! * d[1] + pm[10]! * d[2]] : scale(qrot(g[p]!.rot, d), g[p]!.scale);
      const above = up.get(a)!;
      shift.set(a, above < 0 ? own : add(own, shift.get(above)!));
    }
    const side = sideways(f, anchorKey < 0 ? [0, 0, 0] : shift.get(anchorKey)!);
    if (free && Math.hypot(...side) > tol) return false;
    for (const a of order) if (dist(shift.get(a)!, side) > tol) return false;
  }
  return true;
}

/** Do the first and last poses the stage shows match: every joint's place, turn and size, roots included? */
export function clipLoops(f: SkeletonFrame, joints: readonly ClipJoint[], frames: number, height: number): boolean {
  const byName = namesOf(f);
  const L = frames - 1;
  if (joints.some((cj) => cj.scale && sizesDiffer(cj.scale, 0, cj.scale, L, CLIP_LOOP_TOLERANCE.sizeRatio))) return false;
  const shown = (k: number) => {
    const locals = inPlace(f, clipLocals(f, byName, joints, k)), g = chainGlobals(f.joints, locals, f.order);
    // Turns are the joints' own (sizes do not turn them); places come from the sized matrices when there are sizes.
    return { g, pos: hasSize(locals) ? jointPositions(f.joints, locals, f.order) : g.map((x) => x.pos) };
  };
  const a = shown(0), b = shown(L);
  return a.g.every((x, j) => dist(a.pos[j]!, b.pos[j]!) <= CLIP_LOOP_TOLERANCE.offsetOfHeight * height
    && (qangle(x.rot, b.g[j]!.rot) * 180) / Math.PI <= CLIP_LOOP_TOLERANCE.rotationDeg);
}

/** Clip samples are this many a second (CLIP_FPS in assets.ts, which imports this file). */
const SAMPLE_FPS = 24;

/**
 * A clip's samples with one more pose after them at every STEP key's own time, for asking whether it ever moves: a
 * key that holds for less than a sample's interval (a pulse between two samples) shows on the stage, which plays
 * STEP keys at their own times, though no sample has it. At each added time a STEP channel has the key it has
 * reached there (see reached) and every other channel its sample at or before it.
 */
export function withStepPoses(joints: readonly ClipJoint[], frames: number): { joints: ClipJoint[]; frames: number } {
  const keyTimes = [...new Set(joints.flatMap((cj) => [cj.steps?.rotation, cj.steps?.translation, cj.steps?.scale].flatMap((st) => (st ? [...st.at] : []))))].sort((a, b) => a - b);
  if (!keyTimes.length) return { joints: [...joints], frames };
  const out = joints.map((cj) => {
    const next: { -readonly [K in keyof ClipJoint]: ClipJoint[K] } = { ...cj };
    for (const path of ["rotation", "translation", "scale"] as const) {
      const a = cj[path];
      if (!a) continue;
      const n = path === "rotation" ? 4 : 3, st = cj.steps?.[path], ext = [...a];
      for (const t of keyTimes) {
        if (st) {
          let k = 0;
          for (let i = 1; i < st.at.length; i++) if (reached(st.at[i]!, t, "in")) k = i;
          ext.push(...st.values.slice(n * k, n * k + n));
        } else {
          const f = Math.min(frames - 1, Math.max(0, Math.floor(t * SAMPLE_FPS + 1e-9)));
          ext.push(...a.slice(n * f, n * f + n));
        }
      }
      next[path] = ext;
    }
    return next as ClipJoint;
  });
  return { joints: out, frames: frames + keyTimes.length };
}

/**
 * Is a skeleton's clip still, and does it loop? Judged on the numbers the snapshot stores (every number on the 1e-9
 * grid), so intake and the stored-profile check give the same answer for the same clip: intake calls this with what
 * it read, the schema with what was stored, and rounding twice changes nothing. Null when the skeleton cannot be posed.
 */
export function judgeSkeletonClip(sk: Pick<Skeleton, "joints" | "anchor">, toMember: Quat, height: number, joints: readonly ClipJoint[], frames: number): { still: boolean; loops: boolean } | null {
  const g = normalizeJson({ joints: sk.joints, toMember, height, clip: joints });
  const f = skeletonFrame(g.joints, sk.anchor, g.toMember);
  if (!f) return null;
  // Still only if no STEP key moves it between samples either; the loop is judged on the first and last samples.
  const stepped = withStepPoses(g.clip, frames);
  return { still: clipIsStill(f, stepped.joints, stepped.frames, g.height), loops: clipLoops(f, g.clip, frames, g.height) };
}
