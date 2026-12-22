// What a written package must read back as. The export reopens its own USDZ with OpenUSD (readback_usd.py) and
// compares what a player would read with the bake the package was made from; any difference refuses the export.
// Pure: the readback arrives as data and is checked here.
import { z } from "zod";
import { profileOf, skeletonOf, jointGlobals } from "../evaluate.ts";
import { jointMatrices } from "../rig.ts";
import { posedBounds } from "../glb/index.ts";
import { add, dist, M_IDENTITY, mdecompose, mfromTRS, minvert, mmul, poseApply, qangle, qaxis, qconj, qmul, scale, type Mat4 } from "../math.ts";
import type { Quat, Snapshot, Vec3 } from "../types.ts";
import { HIDDEN_SCALE, MIN_JOINT_SCALE, type ExportPlan } from "./plan.ts";
import { LIMITS } from "../schema.ts";
import { FPS } from "../timeline.ts";

/**
 * Every frame is read back: the longest show the stage allows (LIMITS.totalSeconds at FPS, plus the exact end) has
 * this many. Measured on Blender 5 with the largest motion a package may carry (six figures of 60 joints for 60 s,
 * 518,760 joint-frames): reading all 1441 frames took about 6 s against 2 s for 240, wrote 82 MB (limit 256 MB) and
 * was checked in 1 s, inside an export of 170 s; joint names at their 128-character limit would make it about 130 MB.
 * So nothing is picked and no move can fall between read frames.
 */
export const READBACK_MAX_FRAMES = LIMITS.totalSeconds * FPS + 1;

/**
 * How far a package may be from its bake. Measured on real Blender 5 packages: roots and joints within a few
 * micrometres, rotations within 0.003 degrees (float32 in USD), shapes within a micrometre. `ownAxisDeg`: each own
 * axis of a sized joint came back within 0.002 degrees across the test packages, and within 0.0001 on a real 77-joint
 * character; half-float sizes alone could lean an axis by at most about 1/2048 radian (0.03 degrees), and the
 * smallest turn a review found hidden by a flattened joint was 90.
 */
export const READBACK_TOLERANCE = { rootM: 1e-5, jointM: 1e-4, rotationDeg: 0.05, scale: 1e-3, boundsOfHeight: 1e-3, sizeRatio: 2e-3, ownAxisDeg: 0.25 } as const;
/** frames: transforms are read at these. shapeFrames: the drawn (skinned) shape is measured at these. */
/** sized: the members whose joints change size, read back with each joint's whole move (turn, size and shear). */
export type ReadbackQuery = { frames: number[]; shapeFrames: number[]; members: Record<string, string[]>; sized?: string[] };

const Vec3S = z.tuple([z.number(), z.number(), z.number()]);
const BoxS = z.object({ min: Vec3S, max: Vec3S }).strict();
const JointS = z.union([
  z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]),
  z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]),
]);
const FrameS = z.object({ pos: Vec3S, rot: z.tuple([z.number(), z.number(), z.number(), z.number()]), scale: z.number(), joints: z.record(z.string(), JointS) }).strict();
const MemberS = z.object({
  meshes: z.number().int().nonnegative(),
  faces: z.number().int().nonnegative(),
  boundMeshes: z.number().int().nonnegative(),
  memberId: z.string().nullable(),
  text: z.string().nullable(),
  shapes: z.record(z.string(), BoxS.nullable()),
  frames: z.record(z.string(), FrameS),
}).strict();
const ReadbackS = z.object({
  meta: z.object({
    upAxis: z.string(), metersPerUnit: z.number(), timeCodesPerSecond: z.number(), startTimeCode: z.number(), endTimeCode: z.number(), defaultPrim: z.string().nullable(),
    revision: z.string().nullable(), roots: z.array(z.string()), meshesOutside: z.number().int().nonnegative(),
  }).strict(),
  members: z.record(z.string(), MemberS),
}).strict();

/**
 * One reopened package: stage metadata (with the revision written on the show, every member root actually under it
 * and meshes outside them), and per member its geometry, its marks, its drawn shape at a few frames (skinned as a
 * player deforms it) and its sampled transforms (USD units, Y up; joints as world position plus turn from rest).
 */
export type Readback = z.infer<typeof ReadbackS>;

export function parseReadback(raw: unknown): { ok: true; readback: Readback } | { ok: false; message: string } {
  const r = ReadbackS.safeParse(raw);
  if (!r.success) return { ok: false, message: `the readback is malformed: ${r.error.issues[0]!.path.join(".")} ${r.error.issues[0]!.message}` };
  return { ok: true, readback: r.data };
}

/**
 * The frames and joints read back for a plan: every frame, every exported joint, and the drawn shape at the first,
 * middle and last frame.
 */
export function readbackQuery(plan: ExportPlan): ReadbackQuery {
  const n = plan.data.frames;
  const frames = Array.from({ length: n }, (_, i) => i);
  const members: Record<string, string[]> = {};
  for (const m of plan.data.members) members[m.key] = m.kind === "model" && m.joints ? [...m.joints.names] : [];
  const sized = plan.data.members.flatMap((m) => (m.kind === "model" && m.joints?.kept ? [m.key] : []));
  return { frames, shapeFrames: [...new Set([0, Math.floor((n - 1) / 2), n - 1])], members, ...(sized.length ? { sized } : {}) };
}

/** The stage exports in Blender axes and the target reads Y up: the member root carries this turn after its pose. */
const Z_UP_TO_Y_UP: Quat = qaxis([1, 0, 0], -Math.PI / 2);
const toB = (v: Vec3): Vec3 => [v[0], -v[2], v[1]];
type Box = { min: Vec3; max: Vec3 };
/** A model-space box placed in the member root's own frame (Blender axes): profile placement, fit scale, axes. */
const boxToRoot = (b: Box, shift: Vec3, s: number): Box => {
  const lo = toB(scale(add(b.min, shift), s)), hi = toB(scale(add(b.max, shift), s));
  return { min: [Math.min(lo[0], hi[0]), Math.min(lo[1], hi[1]), Math.min(lo[2], hi[2])], max: [Math.max(lo[0], hi[0]), Math.max(lo[1], hi[1]), Math.max(lo[2], hi[2])] };
};

type Expected = {
  key: string; id: string; kind: "model" | "text"; text: string | null;
  triangles: number | null; rigged: boolean;
  /** Drawn shape per shape frame in the member root's own frame (Blender axes), metres; null for lettering and for a model whose posed shape could not be worked out. */
  shapes: (Box | null)[];
  /** Size the shapes are compared against: rest height for models, letter height for text. */
  heightM: number;
  /**
   * Joints of a member that changes their size: `lin` is their whole move from rest (3x3, rows), not their turn, and
   * `own` the joint's own linear part (its parent joint's inverse times it, the nodes between folded in): its own axes
   * and sizes.
   * `turn` on the frame is the member's placement turn the moves are given in.
   */
  frames: { pos: Vec3; rot: Quat; place: Quat; shown: boolean; joints: Record<string, { pos: Vec3; turn: Quat; lin?: number[]; own?: Mat4 }> }[];
  /** For a member that changes joint sizes: each joint's parent and its bone at rest, to work a joint's own size out of the read-back moves. */
  sizedRig: { names: readonly string[]; parent: (number | null)[]; bone: Mat4[]; folds?: readonly number[] } | null;
};

/** Sizes kept where the exporter keeps them: the plan's floored joints of this member, no smaller than the floor on their own size. */
function keptFloor(plan: ExportPlan, key: string, names: readonly string[]): { min: number; joints: Set<number>; fold?: number[] } {
  const m = plan.data.members.find((x) => x.key === key);
  const floored = new Set(m && m.kind === "model" && m.joints ? Object.keys(m.joints.minScale) : []);
  return { min: MIN_JOINT_SCALE, joints: new Set(names.flatMap((n, j) => (floored.has(n) ? [j] : []))), fold: plan.sized?.[key]?.folds };
}
/** An affine matrix inverted, its columns' scales divided out first so a tiny scale is no failure; null when it has none. */
function affineInv(m: readonly number[]): Mat4 | null {
  const l = [0, 4, 8].map((i) => Math.hypot(m[i]!, m[i + 1]!, m[i + 2]!));
  if (!l.every((x) => x > 0 && Number.isFinite(x))) return null;
  const inv = minvert(m.map((x, i) => (i < 12 ? x / l[i >> 2]! : x)));
  return inv && inv.map((x, i) => (i % 4 < 3 ? x / l[i % 4]! : x));
}
/** The linear part of an affine matrix (its place dropped). */
const linear = (m: readonly number[]): Mat4 => [m[0]!, m[1]!, m[2]!, 0, m[4]!, m[5]!, m[6]!, 0, m[8]!, m[9]!, m[10]!, 0, 0, 0, 0, 1];
/**
 * Each joint's bone at rest as the package measures moves from it: Blender's armature object (the rig's enclosing
 * node, `enclosing`) times the bone's rest in it, which the importer keeps unscaled (the joint's rest turn and place).
 */
function boneRest(enclosing: readonly number[], rest: Mat4): Mat4 {
  const inside = mmul(affineInv(enclosing) ?? [...M_IDENTITY], rest), d = mdecompose(inside);
  return mmul(enclosing, mfromTRS(d.t, d.q, [1, 1, 1]));
}
/**
 * Each joint's whole matrix as Blender ends up with it: `kept` carried through every node between joints that Blender
 * keys at the floor for good (ScaleFloor.between). Blender works each bone's key out against its parent as the stage
 * places it, so a parent grown by the floor carries every bone below it with it: joint j ends at D K_j, where D is the
 * product, outermost first, of W G W^-1 for each floored node above it (W its place as the stage has it: its joint's
 * kept matrix times its rest in that joint's frame; G the floor's growth on its own axes).
 */
function carried(kept: readonly Mat4[], between: NonNullable<ExportPlan["sized"]>[string]["between"] | undefined): Mat4[] {
  if (!between?.length) return [...kept];
  const D: (Mat4 | null)[] = kept.map(() => null);
  for (const b of between) {
    const W = b.joint === null ? (b.rel as Mat4) : mmul(kept[b.joint]!, b.rel), inv = affineInv(W);
    if (!inv) continue;
    const M = mmul(W, mmul(mfromTRS([0, 0, 0], [0, 0, 0, 1], b.grow as unknown as Vec3), inv));
    for (const j of b.below) D[j] = D[j] ? mmul(D[j]!, M) : M;
  }
  return kept.map((k, j) => (D[j] ? mmul(D[j]!, k) : k));
}
/** A 3x3 given as rows, as a matrix. */
const fromRows3 = (r: readonly number[]): Mat4 => [r[0]!, r[3]!, r[6]!, 0, r[1]!, r[4]!, r[7]!, 0, r[2]!, r[5]!, r[8]!, 0, 0, 0, 0, 1];
/** Lengths of the three columns of an affine matrix: its sizes along its own axes. */
const columns = (m: readonly number[]): Vec3 => [0, 4, 8].map((i) => Math.hypot(m[i]!, m[i + 1]!, m[i + 2]!)) as unknown as Vec3;
/** Rows of a 3x3: m's linear part turned into the frame of q (q m q^-1). */
function turnedRows(q: Quat, m: Mat4): number[] {
  const r = mfromTRS([0, 0, 0], q), rt = mfromTRS([0, 0, 0], qconj(q)), t = mmul(r, mmul(m, rt));
  return [0, 1, 2].flatMap((i) => [0, 1, 2].map((c) => t[c * 4 + i]!));
}

function expected(input: Snapshot, plan: ExportPlan, q: ReadbackQuery): Expected[] {
  return plan.data.members.map((m) => {
    const b = plan.baked.members[m.id]!;
    const prof = m.kind === "model" ? profileOf(input, m.id) : null;
    const rig = m.kind === "model" && m.joints ? skeletonOf(input, m.id) : null;
    const animated = !!(rig && prof && b.jointLocal && m.kind === "model" && m.joints);
    // A member whose joints change size is posed through whole matrices: as the stage has it, and as the exporter keeps it.
    const sized = animated && m.kind === "model" && !!m.joints?.kept;
    const floor = sized && m.kind === "model" ? keptFloor(plan, m.key, m.joints!.names) : undefined;
    const restG = rig ? jointGlobals(rig, rig.joints.map((j) => j.restLocal)) : [];
    // The bone each sized joint's move is measured from, in model space: its rest inside the armature, with no scale.
    const enclosing = plan.sized?.[m.key]?.enclosing ?? [...M_IDENTITY];
    const bone = sized ? jointMatrices(rig!.joints).map((r) => boneRest(enclosing, r)) : [];
    const boneInv = bone.map((x) => affineInv(linear(x)) ?? [...M_IDENTITY]);
    let shapes: Expected["shapes"] = q.shapeFrames.map(() => null);
    if (prof) {
      const rest = boxToRoot(prof.bounds, [0, 0, 0], b.scale);
      shapes = q.shapeFrames.map((k) => {
        if (!animated || m.kind !== "model") return rest;
        // Floored where the exporter floors: the plan's own node set, on the animated armature only.
        const floored = plan.floored[m.key] ?? [];
        if (sized) {
          const at = jointMatrices(rig!.joints, b.jointLocal![k]!), kept = carried(jointMatrices(rig!.joints, b.jointLocal![k]!, undefined, floor), plan.sized?.[m.key]?.between);
          const posed = posedBounds(plan.files[m.glb]!, at, MIN_JOINT_SCALE, {}, floored, kept);
          return posed ? boxToRoot(posed, prof.modelToMember.positionM, b.scale) : null;
        }
        // A rig moves: skin the file's meshes at the evaluator's joints for this frame.
        const g = jointGlobals(rig!, b.jointLocal![k]!);
        const posed = posedBounds(plan.files[m.glb]!, g.map((x) => mfromTRS(x.pos, x.rot, [x.scale, x.scale, x.scale])), floored.length ? MIN_JOINT_SCALE : 0, {}, floored);
        return posed ? boxToRoot(posed, prof.modelToMember.positionM, b.scale) : null;
      });
    }
    const names = q.members[m.key] ?? [];
    const frames = q.frames.map((k) => {
      const world = b.world[k]!, joints: Expected["frames"][number]["joints"] = {};
      if (sized && m.kind === "model" && m.joints) {
        const kept = carried(jointMatrices(rig!.joints, b.jointLocal![k]!, undefined, floor), plan.sized?.[m.key]?.between);
        m.joints.names.forEach((n, j) => {
          if (!names.includes(n)) return;
          // The joint's whole move from its bone's rest at the member's current placement: W K B^-1 W^-1, where B is
          // the armature times the bone's unscaled rest in it (with no armature, the joint's rest turn).
          const lin = turnedRows(world.rotation, mmul(linear(kept[j]!), boneInv[j]!));
          const p = rig!.joints[j]!.parent, local = p === null ? linear(kept[j]!) : mmul(affineInv(linear(kept[p]!)) ?? [...M_IDENTITY], linear(kept[j]!));
          joints[n] = { pos: poseApply(world, scale(poseApply(prof!.modelToMember, [kept[j]![12]!, kept[j]![13]!, kept[j]![14]!]), b.scale)), turn: [0, 0, 0, 1], lin, own: local };
        });
      } else if (animated && m.kind === "model" && m.joints) {
        const g = jointGlobals(rig!, b.jointLocal![k]!);
        m.joints.names.forEach((n, j) => {
          if (!names.includes(n)) return;
          // The joint's world turn away from its rest at the member's current placement: W g g_rest^-1 W^-1.
          const turn = qmul(qmul(world.rotation, qmul(g[j]!.rot, qconj(restG[j]!.rot))), qconj(world.rotation));
          joints[n] = { pos: poseApply(world, scale(poseApply(prof!.modelToMember, g[j]!.pos), b.scale)), turn };
        });
      }
      return { pos: world.positionM, rot: qmul(world.rotation, Z_UP_TO_Y_UP), place: world.rotation, shown: b.shown[k]!, joints };
    });
    const restH = prof ? Math.max(prof.bounds.max[1] - prof.bounds.min[1], 0) * b.scale : 0;
    const sizedRig = sized && m.kind === "model" ? { names: m.joints!.names, parent: rig!.joints.map((j) => j.parent), bone, folds: plan.sized?.[m.key]?.folds } : null;
    return { key: m.key, id: m.id, kind: m.kind, text: m.kind === "text" ? m.text : null, triangles: prof?.triangles ?? null, rigged: !!rig, shapes, heightM: m.kind === "text" ? m.heightM : restH, frames, sizedRig };
  });
}

/**
 * What a correct package reads back as for this plan (metres per unit 1), with lettering `textWidthM` wide (0 when not
 * given). For tests of the export flow.
 */
export function expectedReadback(input: Snapshot, plan: ExportPlan, q: ReadbackQuery = readbackQuery(plan), textWidthM: Readonly<Record<string, number>> = {}): Readback {
  const members: Readback["members"] = {};
  for (const e of expected(input, plan, q)) {
    const w = textWidthM[e.id] ?? 0;
    members[e.key] = {
      meshes: 1, faces: e.triangles ?? 1, boundMeshes: e.rigged ? 1 : 0, memberId: e.id, text: e.text,
      shapes: Object.fromEntries(e.shapes.map((sh, i) => {
        const box = sh ?? { min: [0, 0, 0] as Vec3, max: [w, 0, e.heightM] as Vec3 };
        return [String(q.shapeFrames[i]), { min: [...box.min], max: [...box.max] }];
      })),
      frames: Object.fromEntries(e.frames.map((f, i) => [String(q.frames[i]), {
        pos: [...f.pos], rot: [...f.rot], scale: f.shown ? 1 : HIDDEN_SCALE,
        joints: Object.fromEntries(Object.entries(f.joints).map(([n, j]) => [n, [...j.pos, ...j.turn, ...(j.lin ?? [])]])),
      }])),
    } as Readback["members"][string];
  }
  return {
    meta: { upAxis: "Y", metersPerUnit: 1, timeCodesPerSecond: plan.data.fps, startTimeCode: 0, endTimeCode: plan.data.frames - 1, defaultPrim: "/root", revision: plan.data.revision, roots: plan.data.members.map((m) => m.key), meshesOutside: 0 },
    members,
  };
}

/**
 * The worst any joint's own size, along any of its axes, is off in one read-back frame, relative to that size. The
 * whole-move check compares against a joint's largest size, so a thin axis (a joint flattened to 1/1000 along one axis)
 * could be wrong by half and pass it; this one cannot. A joint's model-space matrix is worked back from its read-back
 * move (un-turned from the member's placement, times its bone at rest), and its own size is the column lengths of its
 * parent's inverse times it. Sizes reach the package as half floats (about 1 part in 2048, down to 2^-24 of the
 * joint's fold), well inside READBACK_TOLERANCE.sizeRatio.
 */
function ownSizeOff(rig: NonNullable<Expected["sizedRig"]>, f: Expected["frames"][number], got: Readback["members"][string]["frames"][string]["joints"]): { size: number; axisDeg: number; collapsed: number } {
  const K = rig.names.map((n, j) => {
    const g = got[n];
    if (!g || g.length !== 16) return null;
    const q = f.place, r = mfromTRS([0, 0, 0], qconj(q)), rt = mfromTRS([0, 0, 0], q);
    return mmul(mmul(r, mmul(fromRows3(g.slice(7)), rt)), rig.bone[j]!);
  });
  let size = 0, axisDeg = 0, collapsed = 0;
  rig.names.forEach((n, j) => {
    const want = f.joints[n]?.own, k = K[j], p = rig.parent[j]!;
    if (!want || !k) return;
    if (p !== null && !K[p]) return;
    // A parent the package shrinks to nothing leaves no own size to judge: that is a failure, not a pass.
    const up = p === null ? M_IDENTITY : affineInv(K[p]!);
    if (!up) { collapsed++; return; }
    const own = mmul(up, k), have = columns(own), need = columns(want), tiny = 2 ** -24 * (rig.folds?.[j] ?? 1);
    for (let c = 0; c < 3; c++) {
      size = Math.max(size, Math.abs(have[c]! - need[c]!) / Math.max(need[c]!, tiny));
      // The direction of each own axis too: a joint flattened along two axes hides a turn about the third in both its
      // whole move (against its large axis) and its axis lengths (a turn keeps them).
      if (!(have[c]! > 0) || !(need[c]! > tiny)) continue;
      const cos = [0, 1, 2].reduce((acc, r) => acc + (own[c * 4 + r]! / have[c]!) * (want[c * 4 + r]! / need[c]!), 0);
      axisDeg = Math.max(axisDeg, (Math.acos(Math.min(1, Math.max(-1, cos))) * 180) / Math.PI);
    }
  });
  return { size, axisDeg, collapsed };
}

const boxOff = (a: Box, b: Box): number => Math.max(...[0, 1, 2].flatMap((c) => [Math.abs(a.min[c]! - b.min[c]!), Math.abs(a.max[c]! - b.max[c]!)]));

/**
 * Every way the reopened package differs from its bake, as plain sentences; empty when it matches. Checks the stage
 * metadata (Y up, metres, 24 fps, first and last time code), that it was written for this revision of the stage and
 * holds exactly the planned member roots (listed from the package) and no other meshes, that every member carries its
 * own id (and lettering) with its geometry (faces, skinned meshes bound to the skeleton), its drawn shape at the shape
 * frames (skinned as a player deforms it, against the evaluator's pose at the same frame; lettering by height and by
 * the width Blender set it at, `textWidthM`), and at every queried frame the root position, rotation and visibility
 * scale and the world position and turn of every exported joint.
 */
export function verifyReadback(input: Snapshot, plan: ExportPlan, q: ReadbackQuery, raw: unknown, opts: { textWidthM?: Readonly<Record<string, number>> } = {}): string[] {
  const parsed = parseReadback(raw);
  if (!parsed.ok) return [parsed.message];
  const { meta, members } = parsed.readback;
  const out: string[] = [];
  const T = READBACK_TOLERANCE;
  if (meta.upAxis !== "Y") out.push(`the package is ${meta.upAxis} up, not Y up`);
  if (meta.metersPerUnit !== 1) out.push(`the package uses ${meta.metersPerUnit} metres per unit, not 1`);
  if (meta.timeCodesPerSecond !== plan.data.fps) out.push(`the package runs at ${meta.timeCodesPerSecond} fps, not ${plan.data.fps}`);
  if (meta.startTimeCode !== 0 || meta.endTimeCode !== plan.data.frames - 1) out.push(`the package runs from frame ${meta.startTimeCode} to ${meta.endTimeCode}, not 0 to ${plan.data.frames - 1}`);
  if (!meta.defaultPrim) out.push("the package has no default prim");
  if (meta.revision !== plan.data.revision) out.push(meta.revision === null ? "the package does not say which version of the stage it holds" : "the package holds a different version of the stage");
  const planned = new Set(plan.data.members.map((m) => m.key));
  const extra = meta.roots.filter((k) => !planned.has(k));
  if (extra.length) out.push(`the package has ${extra.length} member${extra.length > 1 ? "s" : ""} the stage does not`);
  if (new Set(meta.roots).size !== meta.roots.length) out.push("the package lists a member twice");
  if (meta.meshesOutside) out.push(`the package has ${meta.meshesOutside} mesh${meta.meshesOutside > 1 ? "es" : ""} outside every member`);
  const name = (id: string) => input.scene.members[id]?.name ?? id;
  for (const e of expected(input, plan, q)) {
    const got = members[e.key];
    if (!got || !meta.roots.includes(e.key)) { out.push(`${name(e.id)} is not in the package`); continue; }
    if (got.memberId !== e.id) out.push(`the package holds something else where ${name(e.id)} should be`);
    if (e.text !== null && got.text !== e.text) out.push(`${name(e.id)} does not read "${e.text}" in the package`);
    if (got.meshes < 1 || got.faces < 1) out.push(`${name(e.id)} has no geometry in the package`);
    if (e.triangles !== null && got.faces !== e.triangles) out.push(`${name(e.id)} has ${got.faces} faces in the package, not its ${e.triangles} triangles`);
    if (e.rigged && got.boundMeshes < 1) out.push(`${name(e.id)} has no mesh bound to its skeleton`);
    let shapeOff = 0, shapeAt = -1, shapeless = 0, unshaped = 0;
    const widthM = opts.textWidthM?.[e.id];
    e.shapes.forEach((want, i) => {
      const f = q.shapeFrames[i]!, sh = got.shapes[String(f)];
      if (!sh) { shapeless++; return; }
      if (e.kind === "model") {
        // A model's shape that could not be worked out (its file refused when posed) is never let through.
        if (!want) { unshaped++; return; }
        const off = boxOff(sh, want);
        if (off > shapeOff) { shapeOff = off; shapeAt = f; }
        return;
      }
      const tall = sh.max[2] - sh.min[2], wide = sh.max[0] - sh.min[0];
      if (Math.abs(tall - e.heightM) > T.boundsOfHeight * e.heightM) out.push(`${name(e.id)} is ${(tall * 1000).toFixed(2)} mm tall in the package at frame ${f}, not ${(e.heightM * 1000).toFixed(2)} mm`);
      if (widthM !== undefined && Math.abs(wide - widthM) > T.boundsOfHeight * Math.max(widthM, e.heightM)) out.push(`${name(e.id)} is ${(wide * 1000).toFixed(2)} mm wide in the package at frame ${f}, not the ${(widthM * 1000).toFixed(2)} mm its lettering was set at`);
    });
    if (unshaped) out.push(`the drawn shape of ${name(e.id)} could not be worked out from its model at ${unshaped} of the checked frames`);
    if (shapeless) out.push(`${name(e.id)} has no measurable geometry at ${shapeless} of the checked frames`);
    if (shapeOff > T.boundsOfHeight * Math.max(e.heightM, 1e-9)) out.push(`${name(e.id)} is ${(shapeOff * 1000).toFixed(2)} mm off its authored size, pose and placement in the package at frame ${shapeAt}`);
    let rootErr = 0, rotErr = 0, jointErr = 0, turnErr = 0, sizeErr = 0, ownErr = 0, axisErr = 0, collapsed = 0, scaleBad = 0, missing = 0;
    e.frames.forEach((f, i) => {
      const s = got.frames[String(q.frames[i])];
      if (!s) { missing++; return; }
      if (Math.abs(s.scale - (f.shown ? 1 : HIDDEN_SCALE)) > (f.shown ? T.scale : T.scale * HIDDEN_SCALE)) scaleBad++;
      if (!f.shown) return;
      rootErr = Math.max(rootErr, dist(s.pos, f.pos));
      rotErr = Math.max(rotErr, (qangle(s.rot, f.rot) * 180) / Math.PI);
      for (const [n, p] of Object.entries(f.joints)) {
        const j = s.joints[n];
        if (!j) { missing++; continue; }
        jointErr = Math.max(jointErr, dist([j[0], j[1], j[2]], p.pos));
        if (p.lin) {
          // A joint that changes size: its turn, size and shear together, against the largest of them.
          if (j.length !== 16) { missing++; continue; }
          const most = Math.max(...p.lin.map(Math.abs), 1e-12);
          sizeErr = Math.max(sizeErr, Math.max(...p.lin.map((x, i) => Math.abs(j[7 + i]! - x))) / most);
          continue;
        }
        turnErr = Math.max(turnErr, (qangle([j[3], j[4], j[5], j[6]], p.turn) * 180) / Math.PI);
      }
      if (e.sizedRig) { const o = ownSizeOff(e.sizedRig, f, s.joints); ownErr = Math.max(ownErr, o.size); axisErr = Math.max(axisErr, o.axisDeg); collapsed += o.collapsed; }
    });
    if (missing) out.push(`${missing} frames or joints of ${name(e.id)} are missing from the readback`);
    if (scaleBad) out.push(`${name(e.id)} is shown or hidden at the wrong time on ${scaleBad} frames`);
    if (rootErr > T.rootM) out.push(`${name(e.id)} is ${(rootErr * 1000).toFixed(3)} mm from where the stage puts it`);
    if (rotErr > T.rotationDeg) out.push(`${name(e.id)} is turned ${rotErr.toFixed(2)} degrees from how the stage turns it`);
    if (jointErr > T.jointM) out.push(`a joint of ${name(e.id)} is ${(jointErr * 1000).toFixed(3)} mm from where the stage puts it`);
    if (turnErr > T.rotationDeg) out.push(`a joint of ${name(e.id)} is turned ${turnErr.toFixed(2)} degrees from how the stage turns it`);
    if (sizeErr > T.sizeRatio) out.push(`a joint of ${name(e.id)} is ${(sizeErr * 100).toFixed(2)}% off the size and turn the stage gives it`);
    if (ownErr > T.sizeRatio) out.push(`a joint of ${name(e.id)} is ${(ownErr * 100).toFixed(2)}% off its own size`);
    if (axisErr > T.ownAxisDeg) out.push(`a joint of ${name(e.id)} is turned ${axisErr.toFixed(2)} degrees off its own axes`);
    if (collapsed) out.push(`${collapsed} times a joint of ${name(e.id)} sits under a parent the package shrinks to nothing, so its own size cannot be checked`);
  }
  for (const key of Object.keys(members)) if (!planned.has(key)) out.push(`the readback has a member the plan does not: ${key}`);
  return out;
}
