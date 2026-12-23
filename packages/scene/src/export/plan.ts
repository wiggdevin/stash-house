// Turns a baked scene into the data-only input of the fixed Blender script. Pure: no files, no processes.
// Blender axes are Z up with the viewer at -Y; the card frame is Y up with the viewer at +Z. C maps card to Blender.
import { bakeIn, clipSamplesOf, context, jointGlobals, jumpsIn, profileOf, skeletonOf, timelineOf, type Baked, type Edge } from "../evaluate.ts";
import { checkMotion, checkProfile } from "../assets.ts";
import { bindSpread, inspectForExport, posedPoints, scaleFloor, type JointSizes, type Renamer, type ScaleFloor } from "../glb/index.ts";
import { hashJson, sha256 } from "../hash.ts";
import { assertSnapshot } from "../snapshot.ts";
import { dist, mfromPose, mfromTRS, minvert, mmul, type Mat4 } from "../math.ts";
import { globals, hasSize, jointMatrices } from "../rig.ts";
import { FPS, frameOfInstant, sameInstant, sampleTimes } from "../timeline.ts";
import type { AssetProfile, Id, Pose, Quat, Snapshot, Vec3 } from "../types.ts";

export const EXPORT_DATA_VERSION = 1;
/** Scale used for a member that is not shown. Never zero and never hidden: both break the target player. */
export const HIDDEN_SCALE = 0.001;
/**
 * The smallest joint scale a package can animate. OpenUSD cannot split a transform whose scales multiply to under
 * 1e-10, and one such joint makes Blender's exporter drop the whole skeleton's motion.
 */
export const MIN_JOINT_SCALE = 5e-4;
/**
 * A joint may be kept at MIN_JOINT_SCALE only if no drawn point can move further than this part of the model's height:
 * 0.08 mm on an 80 mm figure. A whole figure that grows from nothing about its feet keeps its root at the floor, and
 * its bound adds up every bone from the feet to the top of the head (more than the height), so half of this is too
 * little for the commonest size clip there is.
 */
export const FLOOR_REACH_OF_HEIGHT = 1e-3;

/** Largest data file the Blender script reads (MAX_DATA_BYTES in export_stage.py; a test keeps the two equal). */
export const MAX_DATA_BYTES = 96 * 1024 * 1024;
/**
 * Most joint-frames (one figure joint at one frame) one export carries, checked before any motion is built. A moving
 * joint takes up to about 170 bytes a frame in the data file, more only when positions are far out of scale, so this is
 * an estimate that stops hopeless shows early (five figures of 70 joints for 60 s is 504,350). MAX_DATA_BYTES is checked
 * on its own, on the data file's exact size.
 */
export const MAX_JOINT_FRAMES = 520_000;
/** Most bytes of model files one export copies, counted once per member (each member gets its own renamed copy). */
export const MAX_MODEL_BYTES = 256 * 1024 * 1024;
/** A limit an option may lower but never raise; an option that is missing or not a number leaves it as it is. */
export const lowerLimit = (v: number | undefined, max: number): number => (typeof v === "number" && v < max ? v : max);

/** Card (Y up, viewer at +Z) to Blender (Z up, viewer at -Y): (x, y, z) -> (x, -z, y). Column-major. */
const C: readonly number[] = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1];
const C_INV: readonly number[] = minvert(C)!;
const toB = (v: Vec3): Vec3 => [v[0], -v[2], v[1]];
/** Quaternion xyzw in card axes -> wxyz in Blender axes. */
const quatToB = (q: Quat): [number, number, number, number] => [q[3], q[0], -q[2], q[1]];
const conj = (m: readonly number[]): number[] => mmul(C, mmul(m, C_INV));
/** Column-major to row-major (mathutils.Matrix takes rows), rounded to keep the file small; `exact` keeps every digit. */
const rows = (m: readonly number[], exact = false): number[] => {
  const r: number[] = [];
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) r.push(exact ? m[j * 4 + i]! || 0 : round(m[j * 4 + i]!));
  return r;
};
const round = (x: number): number => Math.round(x * 1e9) / 1e9 || 0;

export type ExportMemberData =
  | {
      key: string; id: Id; name: string; kind: "model"; glb: string; fit: number[]; mover: number[][];
      /** The node's own scale for every node not scaled 1, by export node name: every skeleton is posed at its node rest. */
      nodeScales: Record<string, number[]>;
      /**
       * Present for skeletons that play clips (calibrated rigs, and any other skeleton the stage understands): joint
       * node names, rest heads in Blender import space, per-frame deltas. minScale:
       * the bones keyed at no less than this scale (joints that hide a part by shrinking it).
       * A skeleton whose clips change the size of its joints carries, instead of deltas, each joint's whole matrix
       * (`kept`: per frame, in import space, model units, sizes no smaller than the floor) and its matrix at rest
       * (`rest`, with its rest scale): a delta from a joint at a tiny rest scale cannot be carried in Blender's
       * single-precision matrices.
       */
      joints?: { names: string[]; restHeads: Vec3[]; delta?: number[][][]; kept?: number[][][]; rest?: number[][]; tolerance: number; minScale: Record<string, number> };
    }
  | { key: string; id: Id; name: string; kind: "text"; text: string; color: [number, number, number]; heightM: number; mover: number[][] };

/**
 * How far before a jump, in frames, the package holds the pose from before it. A player joins two samples by a line,
 * so a jump (a member shown or hidden, a cut, a STEP key) keeps its old value until just before its instant only if
 * that value is written there too: 1/1000 of a frame, about 42 µs, far below anything a screen can show, and under
 * half the INSTANT_S that separates two jumps or a jump from a whole frame.
 */
export const HOLD_FRAMES = 1e-3;
/** Most jumps one package holds: one a frame on average over the longest show. */
export const MAX_HOLDS = 60 * 24;

export type ExportData = {
  version: typeof EXPORT_DATA_VERSION;
  revision: string;
  fps: number;
  /** Samples per member: the whole frames (frame i is sample i), then two per hold. */
  frames: number;
  /**
   * Where the show jumps, as pairs of time codes (frames, fractional): just before the jump, and the jump; in order,
   * with no whole frame inside a pair; present only when the show jumps. Hold j is carried by samples
   * wholeFrames + 2j (the pose just before) and wholeFrames + 2j + 1 (the pose from the jump on), which the script
   * writes at those two codes.
   */
  holds?: [number, number][];
  maxTexturePx: number;
  members: ExportMemberData[];
};

export type ExportPlan = {
  data: ExportData;
  /** `data` as the JSON text the script reads, written once here and measured against MAX_DATA_BYTES. */
  dataJson: string;
  /** GLB files to place next to the data, by file name. */
  files: Record<string, Uint8Array>;
  /** Members left out of the package on purpose (nothing in them, or a flat picture), with a plain reason. */
  omitted: { id: Id; reason: string }[];
  /** Export key (USD prim name) of each exported member. */
  keys: Record<Id, string>;
  /**
   * For each member with a skeleton, by export key: the file's node indices the exporter keeps at MIN_JOINT_SCALE (the
   * shrunk joints of the animated armature only). The readback floors exactly these.
   */
  floored: Record<string, number[]>;
  /**
   * For each member whose joints change size, by export key: each rig joint's fold (the floor on a joint's size is
   * MIN_JOINT_SCALE times it, see SizeFloor) and the rig's armature in model space at rest (Blender's armature object,
   * which the bones' rest is measured in), and the nodes between joints Blender keys at the floor for good, which every
   * joint below them carries (see ScaleFloor.between). The readback expects exactly these.
   */
  sized?: Record<string, { folds: number[]; enclosing: number[]; between: { joint: number | null; rel: number[]; grow: number[]; below: number[] }[] }>;
  /** The whole frames: times[i] is time code i. */
  baked: Baked;
  /** The two sides of each jump (data.holds), in the order the data carries them: before, then from it on. */
  held?: { codes: [number, number][]; baked: Baked };
};

/**
 * Where a show time lands on the package's time line: frame i is time code i, and the last frame (the exact end, which
 * may fall short of a whole frame) is the last code; a time in the last part frame lands in proportion.
 */
export function timeCodeOf(times: readonly number[], t: number): number {
  const w = times.length;
  if (w < 2 || t <= times[w - 2]!) return t * FPS;
  const a = times[w - 2]!, b = times[w - 1]!;
  return w - 2 + (b > a ? (t - a) / (b - a) : 0);
}

/**
 * The jumps of a show as holds: their show times, and the time codes the package writes each one's two sides at (the
 * pose before HOLD_FRAMES earlier, and the jump). A jump is at its canonical instant (see instantOf), so one that is a
 * whole frame is held at that frame, as the evaluator applies it there, and one at the show's end at its last code.
 * One at the start needs none: nothing comes before it.
 */
function holdsOf(c: ReturnType<typeof context>, times: readonly number[]): { at: number[]; codes: [number, number][] } {
  const at: number[] = [], codes: [number, number][] = [];
  const last = times.length - 1, endS = times[last]!;
  for (const t of jumpsIn(c)) {
    const f = frameOfInstant(t);
    const code = sameInstant(t, endS) ? last : f !== null && f < last ? f : timeCodeOf(times, t);
    if (code <= 0) continue;
    // Distinct instants are more than INSTANT_S apart, so the hold never reaches back past the sample or hold before it.
    at.push(t); codes.push([code - HOLD_FRAMES, code]);
  }
  return { at, codes };
}

/** Two bakes of one context as one: the second's samples after the first's. */
function joined(a: Baked, b: Baked): Baked {
  const members: Record<Id, Baked["members"][Id]> = {};
  for (const [id, x] of Object.entries(a.members)) {
    const y = b.members[id]!;
    members[id] = { shown: [...x.shown, ...y.shown], world: [...x.world, ...y.world], scale: x.scale, heldBy: [...x.heldBy, ...y.heldBy], ...(x.jointLocal ? { jointLocal: [...x.jointLocal, ...(y.jointLocal ?? [])] } : {}) };
  }
  return { ...a, times: [...a.times, ...b.times], shotIds: [...a.shotIds, ...b.shotIds], members };
}

const srgbToLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
function hexColor(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [srgbToLinear(((n >> 16) & 255) / 255), srgbToLinear(((n >> 8) & 255) / 255), srgbToLinear((n & 255) / 255)];
}

function moverFrames(world: readonly Pose[], shown: readonly boolean[]): number[][] {
  return world.map((p, k) => [...toB(p.positionM), ...quatToB(p.rotation), shown[k] ? 1 : HIDDEN_SCALE].map(round));
}

/**
 * How far a package may be from its bake. Measured on real Blender 5 packages: roots and joints within a few
 * micrometres, rotations within 0.003 degrees (float32 in USD), shapes within a micrometre. `ownAxisDeg`: each own
 * axis of a sized joint came back within 0.002 degrees across the test packages, and within 0.0001 on a real 77-joint
 * character; half-float sizes alone could lean an axis by at most about 1/2048 radian (0.03 degrees), and the
 * smallest turn a review found hidden by a flattened joint was 90.
 */
export const READBACK_TOLERANCE = { rootM: 1e-5, jointM: 1e-4, rotationDeg: 0.05, scale: 1e-3, boundsOfHeight: 1e-3, sizeRatio: 2e-3, ownAxisDeg: 0.25 } as const;
export type PlanFailure = { ok: false; reason: "asset-mismatch" | "missing-model" | "missing-motion" | "empty" | "error"; message: string };
export type PlanResult = { ok: true; plan: ExportPlan } | PlanFailure;

/**
 * Plan an export. `assets` maps an asset digest to its GLB bytes. Every model the scene uses must be there, and its
 * bytes must hash to the digest the scene asks for, which is also the digest its profile was made from, and reading
 * the file again must give the same profile (size, placement, bounds, support, skeleton, clips, triangles) and the
 * same clip samples the snapshot evaluates; otherwise nothing is exported. Only the calibrated up axis, which
 * intake never sets, is the owner's own. Each GLB is re-checked here and renamed for export. Empty members and pictures are left out
 * with a reason (the result says so); nothing is invented for them. A plan with no members at all is refused.
 */
export function planExport(input: Snapshot, assets: Readonly<Record<string, Uint8Array>>, opts: PlanOptions = {}): PlanResult {
  assertSnapshot(input);
  // A planning step that breaks is a refusal in words, never an exception out of the export.
  try {
    return planned(input, assets, opts);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: "error", message: `The stage could not be planned for export (${why.replace(/[.\s]+$/, "")}), so nothing was exported.` };
  }
}

type PlanOptions = { maxTexturePx?: number; maxModelBytes?: number; maxDataBytes?: number };

function planned(input: Snapshot, assets: Readonly<Record<string, Uint8Array>>, opts: PlanOptions): PlanResult {
  // The motion's size is known before any of it is built: every joint of every figure at every sample, the whole
  // frames and both sides of every jump (each jump is two more samples of the whole cast).
  const ctx = context(input);
  const times = sampleTimes(ctx.tl.totalS);
  const hold = holdsOf(ctx, times);
  if (hold.at.length > MAX_HOLDS) return { ok: false, reason: "error", message: `The show jumps (a cut, something shown or hidden, a stepped key) at ${hold.at.length} moments, more than the ${MAX_HOLDS} one AR file can hold. Use fewer cuts or stepped keys, or a shorter show.` };
  const frameCount = times.length, sampleCount = frameCount + 2 * hold.at.length;
  let joints = 0;
  for (const [id, m] of Object.entries(input.scene.members)) if (m.source.kind === "model") joints += skeletonOf(input, id)?.joints.length ?? 0;
  if (joints * sampleCount > MAX_JOINT_FRAMES) {
    const jumps = hold.at.length;
    return { ok: false, reason: "error", message: `The stage has too much motion for one AR file: ${joints} figure joints over ${frameCount} frames${jumps ? ` and both sides of ${jumps} jumps (${sampleCount} samples)` : ""} is more than the ${MAX_JOINT_FRAMES} joint-frames a package can carry. ${jumps * 2 > frameCount ? "Use fewer cuts, shows and hides or stepped keys, " : `Shorten the show to at most ${Math.max(1, Math.floor((MAX_JOINT_FRAMES / joints - 1 - 2 * jumps) / 24))} s, `}or use fewer figures or figures with fewer joints.` };
  }
  const maxModelBytes = lowerLimit(opts.maxModelBytes, MAX_MODEL_BYTES), maxDataBytes = lowerLimit(opts.maxDataBytes, MAX_DATA_BYTES);
  // Every clip move in a shot that plays must have samples that drive the member's skeleton. The evaluator keeps the
  // rest pose when they are missing (a preview can show that); a package would freeze the figure silently, so it stops.
  for (const tb of timelineOf(input).beats) {
    for (const [id, track] of Object.entries(tb.beat?.tracks ?? {})) {
      const m = input.scene.members[id];
      if (!m) continue;
      for (const mv of track.moves ?? []) {
        if (mv.kind !== "clip") continue;
        const cs = clipSamplesOf(input, id, mv.clipId), rig = skeletonOf(input, id);
        const drives = !!cs && !!rig && cs.frames > 0 && cs.joints.some((cj) => rig.joints.some((j) => j.name === cj.joint) && (cj.rotation?.length || cj.translation?.length || cj.scale?.length));
        if (!drives) return { ok: false, reason: "missing-motion", message: `${m.name} plays the clip "${mv.clipId}" in "${tb.title}", but its motion was not supplied or cannot drive the skeleton; check the model again before exporting.` };
      }
    }
  }
  const whole = bakeIn(ctx, times);
  const held = hold.at.length ? bakeIn(ctx, hold.at.flatMap((t) => [t, t]), hold.at.flatMap((): Edge[] => ["out", "in"])) : null;
  // Every sample the package carries: whole frames, then both sides of each hold.
  const baked = held ? joined(whole, held) : whole;
  const data: ExportData = { version: EXPORT_DATA_VERSION, revision: input.revision, fps: baked.fps, frames: baked.times.length, ...(held ? { holds: hold.codes } : {}), maxTexturePx: opts.maxTexturePx ?? 1024, members: [] };
  const files: Record<string, Uint8Array> = {};
  const omitted: ExportPlan["omitted"] = [];
  const keys: Record<Id, string> = {};
  const floored: Record<string, number[]> = {};
  const sizedKeys: NonNullable<ExportPlan["sized"]> = {};
  const ids = Object.keys(input.scene.members).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let failure: PlanFailure | null = null;
  // Work per file, done once however many members share it: the hash, the inspection (with its renamer) and the floor.
  const hashed = new Map<string, boolean>();
  const intake = new Map<string, { same: boolean | string; rename: Renamer | null }>();
  const floors = new Map<string, ScaleFloor | null>();
  let modelBytes = 0;
  /**
   * Does reading the bytes again give the profile and motion the snapshot evaluates? Once per digest. A file the
   * export's own limits refuse gives the reason instead (intake may have read it with larger limits).
   */
  const sameAsIntake = (digest: string, bytes: Uint8Array, prof: AssetProfile): { same: boolean | string; rename: Renamer | null } => {
    if (!intake.has(digest)) {
      const r = inspectForExport(bytes, {}, digest);
      let same: boolean | string = r.ok ? false : r.errors[0]!;
      if (r.ok) {
        const p = checkProfile(digest, r.profile);
        const { up: _a, ...fromFile } = p.ok ? p.value : ({} as AssetProfile);
        const { up: _b, ...given } = prof;
        same = p.ok && hashJson(fromFile) === hashJson(given);
        const motion = input.motion[digest];
        if (same && motion) {
          // Every clip that was supplied must be the file's own. Clips may be left out: one a shot plays is caught above.
          const mo = checkMotion(digest, r.motion, p.ok ? p.value : prof);
          const own = new Map(mo.ok ? mo.value.clips.map((c) => [c.id, hashJson(c)]) : []);
          same = mo.ok && motion.clips.every((c) => own.get(c.id) === hashJson(c));
        }
      }
      intake.set(digest, { same, rename: r.ok ? r.rename : null });
    }
    return intake.get(digest)!;
  };
  /**
   * How far each joint of a member's figure ever gets from its rest offset. A file's floor is measured once, with each
   * joint at the most any member sharing the file moves it: the floored joints do not depend on travel and what they
   * could move only grows with it, so a file that passes there passes for every member. Only when it does not is a
   * member measured with its own travel, which gives the same answers as measuring every member alone. Sizes a clip
   * gives the joints go the same way: measured at the widest any member reaches, a joint some member never scales below
   * the floor may be floored for it too, which leaves that member as it is.
   */
  const travelOf = (id: Id): number[] | null => {
    const rig = skeletonOf(input, id), b = baked.members[id];
    return rig && b?.jointLocal ? rig.joints.map((r, j) => b.jointLocal!.reduce((most, locals) => Math.max(most, dist(locals[j]!.positionM, r.restLocal.positionM)), 0)) : null;
  };
  /** The most and least each joint of a member's figure is scaled along any axis, when its clips change a size. */
  const sizesOf = (id: Id): JointSizes | undefined => {
    const rig = skeletonOf(input, id), b = baked.members[id];
    if (!rig || !b?.jointLocal || !b.jointLocal.some((locals) => hasSize(locals))) return undefined;
    return rig.joints.map((r, j) => {
      if (!b.jointLocal!.some((locals) => locals[j]!.size)) return null;
      let most = r.scale, least = r.scale;
      for (const locals of b.jointLocal!) for (const x of locals[j]!.size ?? [r.scale]) { most = Math.max(most, x); least = Math.min(least, x); }
      return { most, least };
    });
  };
  const travels = new Map<Id, number[]>();
  const widest = new Map<string, number[]>();
  const sized = new Map<Id, JointSizes>();
  const widestSizes = new Map<string, JointSizes>();
  for (const id of ids) {
    const m = input.scene.members[id]!;
    if (m.source.kind !== "model") continue;
    const t = travelOf(id);
    if (!t) continue;
    travels.set(id, t);
    const w = widest.get(m.source.asset.digest);
    widest.set(m.source.asset.digest, w && w.length === t.length ? w.map((x, j) => Math.max(x, t[j]!)) : w ?? t);
    const z = sizesOf(id);
    if (!z) continue;
    sized.set(id, z);
    const wz = widestSizes.get(m.source.asset.digest);
    widestSizes.set(m.source.asset.digest, wz && wz.length === z.length ? wz.map((a, j) => {
      const c = z[j];
      return a && c ? { most: Math.max(a.most, c.most), least: Math.min(a.least, c.least) } : a ?? c ?? null;
    }) : wz ?? z);
  }
  const floorFits = (f: ScaleFloor | null, height: number) => !!f && (!f.nodes.length || f.reach <= FLOOR_REACH_OF_HEIGHT * height);
  const floorOf = (digest: string, bytes: Uint8Array, id: Id, height: number): ScaleFloor | null => {
    if (!floors.has(digest)) floors.set(digest, scaleFloor(bytes, MIN_JOINT_SCALE, widest.get(digest)!, {}, widestSizes.get(digest)));
    const shared = floors.get(digest)!;
    return floorFits(shared, height) ? shared : scaleFloor(bytes, MIN_JOINT_SCALE, travels.get(id)!, {}, sized.get(id));
  };
  const spreads = new Map<string, number | null>(), restOff = new Map<string, number>();
  /**
   * The most a model's drawn points are off its own skinning in the exporter's (see bindSpread), in model units, over
   * these joint poses (its rest when there are none). A vertex whose joints agree at their bones is never off; where
   * they disagree, a joint carries the disagreement no further than its own size, so frames are compared one by one
   * only when that bound is beyond `tol`. Zero when the file cannot be read here (the read-back still compares).
   */
  const skinOff = (digest: string, bytes: Uint8Array, poses: Mat4[][] | null, tol: number): number => {
    if (!spreads.has(digest)) spreads.set(digest, bindSpread(bytes));
    const spread = spreads.get(digest);
    if (!spread) return 0;
    const size = (x: Mat4) => Math.max(Math.hypot(x[0]!, x[1]!, x[2]!), Math.hypot(x[4]!, x[5]!, x[6]!), Math.hypot(x[8]!, x[9]!, x[10]!));
    // A running maximum: a show's poses are every joint at every frame, far more numbers than one call can take.
    if (poses && spread * poses.reduce((most, p) => p.reduce((m, x) => Math.max(m, size(x)), most), 0) <= tol) return 0;
    const at = (pose: Mat4[] | undefined) => {
      const want = posedPoints(bytes, pose), got = posedPoints(bytes, pose, 0, {}, undefined, undefined, true);
      if (!want || !got || want.length !== got.length) return 0;
      return want.reduce((most, x, k) => Math.max(most, dist(x, got[k]!)), 0);
    };
    if (!poses) {
      if (!restOff.has(digest)) restOff.set(digest, at(undefined));
      return restOff.get(digest)!;
    }
    let most = 0;
    for (const p of poses) if ((most = Math.max(most, at(p))) > tol) break;
    return most;
  };
  const fail = (reason: PlanFailure["reason"], message: string) => { failure ??= { ok: false, reason, message }; };
  ids.forEach((id, i) => {
    if (failure) return;
    const m = input.scene.members[id]!, b = baked.members[id]!, key = `member_${i}`;
    const mover = moverFrames(b.world, b.shown);
    if (m.source.kind === "empty") return void omitted.push({ id, reason: `${m.name} has nothing in it yet` });
    if (m.source.kind === "picture") return void omitted.push({ id, reason: `${m.name} is a picture; pictures are not in the 3D package yet` });
    if (m.source.kind === "text") {
      keys[id] = key;
      data.members.push({ key, id, name: m.name, kind: "text", text: m.source.text, color: hexColor(m.source.color), heightM: m.heightM, mover });
      return;
    }
    const want = m.source.asset.digest;
    const prof = profileOf(input, id), bytes = Object.prototype.hasOwnProperty.call(assets, want) ? assets[want] : undefined;
    if (!prof || !bytes) return fail("missing-model", `The model for ${m.name} is missing, so the stage cannot be exported.`);
    if (!hashed.has(want)) hashed.set(want, sha256(bytes) === want);
    if (prof.digest !== want || !hashed.get(want)) return fail("asset-mismatch", `The file given for ${m.name} is not the model the stage uses; export stopped.`);
    const { same, rename } = sameAsIntake(want, bytes, prof);
    if (typeof same === "string") return fail("asset-mismatch", `The export cannot read the model for ${m.name} (${same}); it may have been checked with larger limits than the export reads models with. Reduce the model and check it again before exporting.`);
    if (!same) return fail("asset-mismatch", `The checked description of ${m.name} (its size, shape, skeleton or clips) does not match its file; check the model again before exporting.`);
    // Counted on the files as given: the copies' names carry the member's number, so their sizes depend on its place.
    modelBytes += bytes.length;
    if (modelBytes > maxModelBytes) return fail("error", `The models add up to more than the ${Math.floor(maxModelBytes / 1048576)} MB one AR file can hold (each figure on the stage is a copy of its model). Use fewer or smaller models.`);
    const rw = rename!(key);
    if (!rw.ok) return fail("error", `The model for ${m.name} cannot be used: ${rw.errors[0]}`);
    const file = `${key}.glb`;
    files[file] = rw.glb.bytes;
    // import space = C * model space; member space = s * modelToMember * model space.
    const fit = conj(mmul(mfromTRS([0, 0, 0], [0, 0, 0, 1], [b.scale, b.scale, b.scale]), mfromPose(prof.modelToMember)));
    const out: ExportMemberData = { key, id, name: m.name, kind: "model", glb: file, fit: rows(fit), mover, nodeScales: Object.fromEntries(Object.entries(rw.glb.nodeScales).map(([n, v]) => [n, v.map(round)])) };
    const rig = skeletonOf(input, id);
    // Points that blend joints bound apart: the exporter's importer bakes them to its bones once (see bindSpread).
    const tol = READBACK_TOLERANCE.boundsOfHeight * prof.nativeHeight;
    const off = skinOff(want, rw.glb.bytes, rig && b.jointLocal ? (sized.has(id) ? b.jointLocal.map((l) => jointMatrices(rig.joints, l)) : b.jointLocal.map((l) => jointGlobals(rig, l).map((g) => mfromTRS(g.pos, g.rot, [g.scale, g.scale, g.scale])))) : null, tol);
    if (off > tol) return fail("error", `${m.name} has points that blend joints bound in different poses or at different sizes, and the exporter binds every joint at its rest pose without its size, so its shape would be up to ${(off * b.scale * 1000).toFixed(2)} mm off where the model puts it. Bind the model at its rest pose and apply its joints' scale, then check it again before exporting.`);
    if (rig && b.jointLocal) {
      if (rw.glb.jointNodes.length !== rig.joints.length) return fail("asset-mismatch", `The skeleton of ${m.name} does not match its checked profile; export stopped.`);
      // A joint's scale never changes, so it cancels out of every delta; left out, a joint shrunk to nothing still inverts.
      const rest = globals(rig.joints).map((g) => mfromTRS(g.pos, g.rot, [1, 1, 1]));
      const restInv = rest.map((r) => minvert(r)!);
      // Every joint must keep a scale Blender can write (even a standing figure's pose is not its rest), which is right
      // only for a joint that hides its part.
      const small = floorOf(want, bytes, id, prof.nativeHeight);
      if (!floorFits(small, prof.nativeHeight)) return fail("error", `${m.name} has a visible part on a joint scaled to almost nothing, and an AR file cannot carry that joint's motion. Apply the joint's scale in the model and check it again before exporting.`);
      floored[key] = small!.armature;
      const minScale = Object.fromEntries(small!.nodes.map((n) => [rw.glb.nodeNames[n]!, MIN_JOINT_SCALE]));
      const restHeads = rest.map((r) => toB([r[12]!, r[13]!, r[14]!]).map(round) as unknown as Vec3);
      if (sized.has(id)) {
        // Sizes: each joint's whole matrix, kept no smaller than the floor where the exporter floors it.
        if (rig.joints.some((j) => !(j.scale > 0))) return fail("error", `${m.name} changes the size of its joints, and one of them has no size at rest, which an AR file cannot carry. Give every joint a size in the model and check it again before exporting.`);
        const flooredNames = new Set(small!.armature.map((n) => rw.glb.nodeNames[n]!));
        const floor = { min: MIN_JOINT_SCALE, joints: new Set(rw.glb.jointNodes.flatMap((n, j) => (flooredNames.has(n) ? [j] : []))), fold: small!.folds };
        sizedKeys[key] = { folds: [...small!.folds], enclosing: [...small!.enclosing], between: small!.between.map((x) => ({ joint: x.joint, rel: [...x.rel], grow: [...x.grow], below: [...x.below] })) };
        out.joints = {
          minScale, names: rw.glb.jointNodes, restHeads,
          kept: b.jointLocal.map((locals) => jointMatrices(rig.joints, locals, undefined, floor).map((k) => rows(conj(k)))),
          // At full precision: a joint at a tiny rest scale keeps its axes only in digits rounding would drop.
          rest: jointMatrices(rig.joints).map((r) => rows(conj(r), true)),
          tolerance: 1e-4 * prof.nativeHeight,
        };
      } else {
        out.joints = {
          minScale, names: rw.glb.jointNodes, restHeads,
          delta: b.jointLocal.map((locals) => jointGlobals(rig, locals).map((g, j) => rows(conj(mmul(mfromTRS(g.pos, g.rot, [1, 1, 1]), restInv[j]!))))),
          tolerance: 1e-4 * prof.nativeHeight,
        };
      }
    }
    keys[id] = key;
    data.members.push(out);
  });
  if (failure) return failure;
  if (!data.members.length) return { ok: false, reason: "empty", message: "Nothing on the stage can go into the AR file yet." };
  const dataJson = JSON.stringify(data);
  // UTF-8 is at most three bytes per UTF-16 unit, so most data files are measured without encoding them.
  const dataBytes = dataJson.length * 3 <= maxDataBytes ? dataJson.length : new TextEncoder().encode(dataJson).length;
  if (dataBytes > maxDataBytes) return { ok: false, reason: "error", message: `The stage's motion takes ${Math.ceil(dataBytes / 1048576)} MB, more than the ${Math.floor(maxDataBytes / 1048576)} MB an AR file's data can hold. Shorten the show, or use fewer figures or figures with fewer joints.` };
  return { ok: true, plan: { data, dataJson, files, omitted, keys, floored, ...(Object.keys(sizedKeys).length ? { sized: sizedKeys } : {}), baked: whole, ...(held ? { held: { codes: hold.codes, baked: held } } : {}) } };
}
