// Validation of asset profiles and clip samples before they enter a snapshot. Both come from GLB intake, but they
// reach the snapshot as data from outside (a store, a cache, a message), so every field the evaluator reads is
// checked here: a damaged entry becomes a plain refusal, never an exception later in evaluation. Accepted entries
// are normalised (every number on the 1e-9 grid, the grid the revision hashes) before they are checked, so the
// checks see the stored numbers, and frozen.
import { z } from "zod";
import { normalizeInput, normalizeJson } from "./hash.ts";
import { minvert } from "./math.ts";
import { MAX_JOINTS, skeletonAnchor, topoOrder } from "./rig.ts";
import { judgeSkeletonClip } from "./skeleton.ts";
import type { AssetMotion, AssetProfile, ClipSamples } from "./types.ts";

/** Clip samples are taken at this rate at intake; a clip of d seconds has exactly ceil(d × 24) + 1 samples. */
export const CLIP_FPS = 24;
export const clipFrameCount = (durationS: number): number => Math.ceil(durationS * CLIP_FPS - 1e-9) + 1;
/**
 * Upper bounds on what GLB intake can produce, so a profile or samples arriving from outside cost no more to check
 * than intake's own output. Intake reads files with its default limits and holds them to these.
 */
export const ASSET_CAPS = {
  /** Animations read from one file, so clips listed in a profile or samples. */
  clips: 256,
  /** A clip id: a name of up to 120 characters, or a shorter name with a " (n)" suffix. */
  clipIdChars: 120,
  /** Joint names are cut to 120 characters at intake. */
  jointNameChars: 120,
  /** One support point per eight compass directions, at most. */
  supportPoints: 8,
  triangles: 1_000_000,
  /** Joint samples kept across a file's clips (one joint at one frame counts one), so the frames of any one clip. */
  clipSamples: 150_000,
  /** Calibration keeps at most six reasons; one names up to every joint (256 × 120 characters). */
  reasons: 6,
  reasonChars: 32_768,
  notes: 8,
  noteChars: 200,
  schemeChars: 16,
  /** A refused clip's reason names at most one node (60 characters). */
  refusedReasonChars: 300,
} as const;

/** Intake stores normalised rotations; anything further from unit length was damaged on the way. */
const UNIT_TOLERANCE = 1e-6;

const fin = z.number().finite();
const Vec3 = z.tuple([fin, fin, fin]);
const Quat = z.tuple([fin, fin, fin, fin]).refine((q) => Math.abs(Math.hypot(...q) - 1) < 1e-3, "rotation must be a unit quaternion");
const Pose = z.object({ positionM: Vec3, rotation: Quat }).strict();
const Index = z.number().int().min(0);
const Limb = z.object({ upper: Index, lower: Index, end: Index, bendHint: Vec3 }).strict();
const Joint = z.object({
  name: z.string().min(1).max(ASSET_CAPS.jointNameChars),
  parent: Index.nullable(),
  restLocal: Pose,
  scale: fin.positive(),
  inverseBind: z.array(fin).length(16),
}).strict();
const Rig = z.object({
  joints: z.array(Joint).min(1).max(MAX_JOINTS),
  pelvis: Index,
  arms: z.object({ left: Limb, right: Limb }).strict(),
  legs: z.object({ left: Limb, right: Limb }).strict(),
  handSockets: z.object({ left: Pose, right: Pose }).strict(),
  stride: fin.positive(),
  maxStride: fin.positive(),
  scheme: z.string().max(ASSET_CAPS.schemeChars),
  notes: z.array(z.string().max(ASSET_CAPS.noteChars)).max(ASSET_CAPS.notes),
}).strict().superRefine((r, ctx) => {
  const n = r.joints.length;
  if (!topoOrder(r.joints.map((j) => j.parent))) ctx.addIssue({ code: "custom", path: ["joints"], message: "the joint hierarchy loops or points at a joint that does not exist" });
  const limbs = [r.arms.left, r.arms.right, r.legs.left, r.legs.right];
  if (r.pelvis >= n || !limbs.every((l) => l.upper < n && l.lower < n && l.end < n)) ctx.addIssue({ code: "custom", message: "the skeleton's limbs point at joints that do not exist" });
  if (r.maxStride < r.stride) ctx.addIssue({ code: "custom", path: ["maxStride"], message: "the longest stride is shorter than the comfortable one" });
});
/** An understood skeleton: the same joint rules as a figure's, unique names, and the anchor intake derives. */
const Skeleton = z.object({ joints: z.array(Joint).min(1).max(MAX_JOINTS), anchor: Index, unweighted: z.array(Index).min(1).max(MAX_JOINTS).optional() }).strict().superRefine((k, ctx) => {
  const u = k.unweighted ?? [];
  if (!u.every((i, x) => i < k.joints.length && (x === 0 || i > u[x - 1]!))) ctx.addIssue({ code: "custom", path: ["unweighted"], message: "the unweighted joints are not distinct joints in ascending order" });
  else if (!topoOrder(k.joints.map((j) => j.parent))) ctx.addIssue({ code: "custom", path: ["joints"], message: "the joint hierarchy loops or points at a joint that does not exist" });
  else if (k.anchor !== skeletonAnchor(k.joints, u)) ctx.addIssue({ code: "custom", path: ["anchor"], message: "the anchor is not the joint the skeleton's shape gives" });
  // The same bind check intake makes: posing the mesh needs every joint's bind matrix to invert.
  k.joints.forEach((j, i) => { if (!minvert(j.inverseBind)) ctx.addIssue({ code: "custom", path: ["joints", i, "inverseBind"], message: `joint "${j.name}" has a broken bind matrix` }); });
  if (new Set(k.joints.map((j) => j.name)).size !== k.joints.length) ctx.addIssue({ code: "custom", path: ["joints"], message: "two joints share a name" });
});
const RigStatus = z.discriminatedUnion("status", [
  z.object({ status: z.literal("none") }).strict(),
  z.object({ status: z.literal("detected"), reasons: z.array(z.string().max(ASSET_CAPS.reasonChars)).max(ASSET_CAPS.reasons), jointCount: Index.max(MAX_JOINTS), skeleton: Skeleton.optional() }).strict()
    .refine((d) => !d.skeleton || d.skeleton.joints.length === d.jointCount, "the skeleton's joints do not match its joint count"),
  z.object({ status: z.literal("ready"), rig: Rig }).strict(),
]);
const Profile = z.object({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  modelToMember: Pose,
  nativeHeight: fin.positive(),
  bounds: z.object({ min: Vec3, max: Vec3 }).strict().refine((b) => b.min.every((v, i) => v <= b.max[i]!), "the bounds are inside out"),
  supportPoints: z.array(Vec3).max(ASSET_CAPS.supportPoints),
  up: Vec3.refine((v) => Math.hypot(...v) > 1e-9, "the up axis has no length").optional(),
  rig: RigStatus,
  clipIds: z.array(z.string().min(1).max(ASSET_CAPS.clipIdChars)).max(ASSET_CAPS.clips).refine((ids) => new Set(ids).size === ids.length, "a clip is listed twice"),
  refusedClips: z.array(z.object({ id: z.string().min(1).max(ASSET_CAPS.clipIdChars), reason: z.string().min(1).max(ASSET_CAPS.refusedReasonChars) }).strict()).min(1).max(ASSET_CAPS.clips).optional(),
  triangles: Index.max(ASSET_CAPS.triangles),
}).strict().superRefine((p, ctx) => {
  const playsClips = p.rig.status === "ready" || (p.rig.status === "detected" && !!p.rig.skeleton);
  if (p.clipIds.length && !playsClips) ctx.addIssue({ code: "custom", path: ["clipIds"], message: "clips are listed for a model with no skeleton that can play them" });
  if (p.rig.status === "detected" && p.rig.skeleton && !p.clipIds.length) ctx.addIssue({ code: "custom", path: ["rig", "skeleton"], message: "a skeleton is kept only for a model with a clip to play" });
  const ids = new Set(p.clipIds);
  for (const r of p.refusedClips ?? []) {
    if (ids.has(r.id)) { ctx.addIssue({ code: "custom", path: ["refusedClips"], message: `clip "${r.id}" is listed as playable and as refused` }); break; }
    ids.add(r.id);
  }
});

/** Sample runs can be long: checked in one loop rather than one schema node per number. */
const Samples = z.custom<number[]>((a) => {
  if (!Array.isArray(a) || a.length > 4 * ASSET_CAPS.clipSamples) return false;
  // By index: every() skips holes, so a missing element would pass and evaluate to NaN.
  for (let i = 0; i < a.length; i++) { const x = a[i]; if (typeof x !== "number" || !Number.isFinite(x)) return false; }
  return true;
}, "samples must be a list of finite numbers");
const Steps = z.object({ at: Samples, values: Samples }).strict();
const ClipJoint = z.object({
  joint: z.string().max(ASSET_CAPS.jointNameChars), rotation: Samples.optional(), translation: Samples.optional(), scale: Samples.optional(),
  steps: z.object({ rotation: Steps.optional(), translation: Steps.optional(), scale: Steps.optional() }).strict().optional(),
}).strict();
const Clip = z.object({
  id: z.string().min(1).max(ASSET_CAPS.clipIdChars),
  fps: z.literal(CLIP_FPS),
  frames: z.number().int().min(2, "a clip needs at least two frames").max(ASSET_CAPS.clipSamples),
  durationS: fin.positive(),
  loops: z.boolean(),
  joints: z.array(ClipJoint).max(MAX_JOINTS),
}).strict();
const Motion = z.object({ digest: z.string(), clips: z.array(Clip).max(ASSET_CAPS.clips) }).strict().superRefine((m, ctx) => {
  // The same sum intake keeps under its budget: every clip's frames times the joints it moves, and every STEP key kept.
  const keys = (c: (typeof m.clips)[number]) => c.joints.reduce((n, j) => n + (j.steps?.rotation?.at.length ?? 0) + (j.steps?.translation?.at.length ?? 0) + (j.steps?.scale?.at.length ?? 0), 0);
  const total = m.clips.reduce((n, c) => n + c.frames * c.joints.length + keys(c), 0);
  if (total > ASSET_CAPS.clipSamples) ctx.addIssue({ code: "custom", path: ["clips"], message: `the clips hold ${total} joint samples, over the ${ASSET_CAPS.clipSamples} limit` });
});

const issues = (at: string, e: z.ZodError) => e.issues.slice(0, 6).map((i) => `${at}: ${i.path.length ? `${i.path.map(String).join(".")}: ` : ""}${i.message}`);

/** Entries this module produced: frozen, normalised and valid. Motion is valid only beside the profile it was checked with. */
const goodProfiles = new WeakSet<object>();
const goodMotion = new WeakMap<object, AssetProfile>();

export type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export function checkProfile(digest: string, input: unknown): Checked<AssetProfile> {
  if (typeof input === "object" && input !== null && goodProfiles.has(input) && (input as AssetProfile).digest === digest) return { ok: true, value: input as AssetProfile };
  const at = `asset ${digest.slice(0, 12)}`;
  const n = normalizeInput(input);
  if (!n.ok) return { ok: false, errors: [`${at}: the profile is not plain data`] };
  const r = Profile.safeParse(n.value);
  if (!r.success) return { ok: false, errors: issues(at, r.error) };
  if (r.data.digest !== digest) return { ok: false, errors: [`${at}: the profile belongs to another file (filed under the wrong digest)`] };
  const value = deepFreeze(normalizeJson(r.data)) as AssetProfile;
  goodProfiles.add(value);
  return { ok: true, value };
}

/** The joints a profile's clips drive: a calibrated figure's, or an understood skeleton's; null when clips cannot play. */
export function clipJoints(profile: AssetProfile): readonly import("./types.ts").Joint[] | null {
  return profile.rig.status === "ready" ? profile.rig.rig.joints : profile.rig.status === "detected" ? profile.rig.skeleton?.joints ?? null : null;
}

/** Clip-by-clip rules intake guarantees: channels on unique rig joints, exact frame counts, unit rotations, sizes never negative and only on a skeleton's own clip. */
function clipErrors(at: string, cs: ClipSamples, profile: AssetProfile): string[] {
  const where = `${at}: clip "${cs.id}"`;
  const joints = clipJoints(profile);
  if (!joints) return [`${where}: clips play only on a skeleton the stage understands`];
  const names = new Map<string, number>();
  for (const j of joints) names.set(j.name, (names.get(j.name) ?? 0) + 1);
  const e: string[] = [];
  if (cs.frames !== clipFrameCount(cs.durationS)) e.push(`${where}: ${cs.frames} samples do not match the frame count of a ${cs.durationS} s clip (${clipFrameCount(cs.durationS)})`);
  if (!cs.joints.length) e.push(`${where}: moves no joint`);
  const seen = new Set<string>();
  for (const j of cs.joints) {
    if (names.get(j.joint) !== 1) e.push(`${where}: "${j.joint}" is not a joint of the figure${names.has(j.joint) ? " (two joints share the name)" : ""}`);
    if (seen.has(j.joint)) e.push(`${where}: "${j.joint}" has two channels (listed twice)`);
    seen.add(j.joint);
    if (!j.rotation && !j.translation && !j.scale) e.push(`${where}: "${j.joint}" has no samples`);
    if (j.rotation && j.rotation.length !== 4 * cs.frames) e.push(`${where}: "${j.joint}" rotation samples do not match the frame count`);
    if (j.translation && j.translation.length !== 3 * cs.frames) e.push(`${where}: "${j.joint}" translation samples do not match the frame count`);
    if (j.scale) {
      // A calibrated figure plays its clips without scale keys; only a skeleton's own clip changes a joint's size.
      if (profile.rig.status === "ready") e.push(`${where}: "${j.joint}" has sizes, which a calibrated figure does not play`);
      else if (j.scale.length !== 3 * cs.frames) e.push(`${where}: "${j.joint}" size samples do not match the frame count`);
      // Judged on the stored numbers: a negative size mirrors the joint, which the stage does not play.
      else if (j.scale.some((x) => x < 0)) e.push(`${where}: "${j.joint}" has a negative size (a mirrored joint)`);
    }
    // A STEP channel's keys: beside its samples, increasing within the clip, one value per key in the samples' form.
    for (const path of ["rotation", "translation", "scale"] as const) {
      const st = j.steps?.[path];
      if (!st) continue;
      const n = path === "rotation" ? 4 : 3, at = st.at;
      if (!j[path]) e.push(`${where}: "${j.joint}" has ${path} keys but no ${path} samples`);
      else if (!at.length || st.values.length !== n * at.length) e.push(`${where}: "${j.joint}" ${path} keys do not match their values`);
      else if (at.some((x, k) => x < 0 || x > cs.durationS || (k > 0 && !(x > at[k - 1]!)))) e.push(`${where}: "${j.joint}" ${path} keys are not in order within the clip`);
      else if (path === "scale" && st.values.some((x) => x < 0)) e.push(`${where}: "${j.joint}" has a negative size (a mirrored joint)`);
      else if (path === "rotation" && at.some((_, k) => Math.abs(Math.hypot(st.values[4 * k]!, st.values[4 * k + 1]!, st.values[4 * k + 2]!, st.values[4 * k + 3]!) - 1) > UNIT_TOLERANCE)) e.push(`${where}: "${j.joint}" has a rotation key that is not a unit rotation`);
    }
    const r = j.rotation;
    if (r && r.length % 4 === 0) {
      for (let k = 0; k < r.length; k += 4) {
        if (Math.abs(Math.hypot(r[k]!, r[k + 1]!, r[k + 2]!, r[k + 3]!) - 1) > UNIT_TOLERANCE) { e.push(`${where}: "${j.joint}" sample ${k / 4} is not a unit rotation`); break; }
      }
    }
    if (e.length > 6) break;
  }
  // A skeleton that is not a figure plays only clips that move it, with a loop flag its samples support: the same
  // questions intake asks, on the pose the stage shows. Figures keep their own rules.
  const sk = profile.rig.status === "detected" ? profile.rig.skeleton : undefined;
  const judged = sk && !e.length ? judgeSkeletonClip(sk, profile.modelToMember.rotation, profile.nativeHeight, cs.joints, cs.frames) : null;
  if (judged) {
    if (judged.still) e.push(`${where} never changes the pose`);
    else if (judged.loops !== cs.loops) {
      e.push(cs.loops ? `${where} says it loops, but its first and last poses differ` : `${where} says it does not loop, but its first and last poses match`);
    }
  }
  return e;
}

/** Validate motion against its (already accepted) profile. Clips the profile does not list cannot play and are left out. */
export function checkMotion(digest: string, input: unknown, profile: AssetProfile): Checked<AssetMotion> {
  if (typeof input === "object" && input !== null && goodMotion.get(input) === profile) return { ok: true, value: input as AssetMotion };
  const at = `motion for asset ${digest.slice(0, 12)}`;
  const n = normalizeInput(input);
  if (!n.ok) return { ok: false, errors: [`${at}: the samples are not plain data`] };
  const r = Motion.safeParse(n.value);
  if (!r.success) return { ok: false, errors: issues(at, r.error) };
  if (r.data.digest !== digest) return { ok: false, errors: [`${at}: the samples belong to another file`] };
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const cs of r.data.clips) {
    if (ids.has(cs.id)) errors.push(`${at}: two clips are called "${cs.id}"`);
    ids.add(cs.id);
    if (profile.clipIds.includes(cs.id)) errors.push(...clipErrors(at, cs, profile));
  }
  if (errors.length) return { ok: false, errors: errors.slice(0, 12) };
  const value = deepFreeze(normalizeJson({ digest, clips: r.data.clips.filter((c) => profile.clipIds.includes(c.id)) })) as AssetMotion;
  goodMotion.set(value, profile);
  return { ok: true, value };
}

/** Freeze a value and everything reachable from it. Typed arrays cannot be frozen and are not used in snapshots. */
export function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}
