// What a written package must read back as. The export reopens its own USDZ with OpenUSD (readback_usd.py) and
// compares what a player would read with the bake the package was made from; any difference refuses the export.
// Pure: the readback arrives as data and is checked here.
import { z } from "zod";
import { context, jumpsIn, memberIn, profileOf, skeletonOf, jointGlobals, type Baked } from "../evaluate.ts";
import { jointMatrices } from "../rig.ts";
import { posedBounds, posedMesh } from "../glb/index.ts";
import { add, dist, lerp, M_IDENTITY, mdecompose, mfromTRS, minvert, mmul, poseApply, qangle, qaxis, qconj, qmul, qrot, scale, slerp, type Mat4 } from "../math.ts";
import type { Quat, Snapshot, Vec3 } from "../types.ts";
import { HIDDEN_SCALE, MAX_HOLDS, MIN_JOINT_SCALE, READBACK_TOLERANCE, samplesFor, type ExportPlan } from "./plan.ts";
import { LIMITS } from "../schema.ts";
import { FPS, TICK_RATE } from "../timeline.ts";

/**
 * Every frame is read back: the longest show the stage allows (LIMITS.totalSeconds at FPS, plus the exact end) has
 * this many. Measured on Blender 5 with the largest motion a package may carry (six figures of 60 joints for 60 s,
 * 518,760 joint-frames): reading all 1441 frames took about 6 s against 2 s for 240, wrote 82 MB (limit 256 MB) and
 * was checked in 1 s, inside an export of 170 s; joint names at their 128-character limit would make it about 130 MB.
 * So nothing is picked and no move can fall between read frames.
 */
export const READBACK_MAX_FRAMES = LIMITS.totalSeconds * FPS + 1 + 2 * MAX_HOLDS;

export { READBACK_TOLERANCE };
/**
 * Time codes (frames, fractional where the package has a sample between frames). frames: transforms are read at these
 * (every sample the package has). between: the members' roots alone are read at these (halfway between samples, where a
 * player joins two of them). shapeFrames: the drawn (skinned) shape is measured at these. sized: the members whose
 * joints change size, read back with each joint's whole move (turn, size and shear).
 */
export type ReadbackQuery = { frames: number[]; between?: number[]; shapeFrames: number[]; members: Record<string, string[]>; sized?: string[] };

const Vec3S = z.tuple([z.number(), z.number(), z.number()]);
const BoxS = z.object({ min: Vec3S, max: Vec3S }).strict();
const JointS = z.union([
  z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]),
  z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]),
]);
const Placed = { pos: Vec3S, rot: z.tuple([z.number(), z.number(), z.number(), z.number()]), scale: Vec3S, hidden: z.number().int().nonnegative() };
const FrameS = z.object({ ...Placed, joints: z.record(z.string(), JointS) }).strict();
const Count = z.number().int().nonnegative();
const MemberHead = {
  meshes: Count,
  faces: Count,
  boundMeshes: Count,
  memberId: z.string().nullable(),
  text: z.string().nullable(),
  flips: Count,
  eulers: Count,
  /** Time samples the package has at no time code of the plan: there it moves where nothing is read back. */
  offCodes: Count.optional(),
};
const MemberS = z.object({
  ...MemberHead,
  shapes: z.record(z.string(), BoxS.nullable()),
  /** Per shape frame, every distinct drawn corner. */
  points: z.record(z.string(), z.array(Vec3S)),
  frames: z.record(z.string(), FrameS),
  between: z.record(z.string(), FrameS),
}).strict();
const MetaS = z.object({
  upAxis: z.string(), metersPerUnit: z.number(), timeCodesPerSecond: z.number(), startTimeCode: z.number(), endTimeCode: z.number(), defaultPrim: z.string().nullable(),
  revision: z.string().nullable(), roots: z.array(z.string()), meshesOutside: Count,
}).strict();
const ReadbackS = z.object({ meta: MetaS, members: z.record(z.string(), MemberS) }).strict();

/**
 * One reopened package: stage metadata (with the revision written on the show, every member root actually under it
 * and meshes outside them), and per member its geometry, its marks, its drawn shape at a few frames (skinned as a
 * player deforms it) and its sampled transforms (USD units, Y up; joints as world position plus turn from rest).
 */
export type Readback = z.infer<typeof ReadbackS>;

/**
 * The reader's own result: the same as Readback, its numbers in one block of 32-bit floats (`data`) instead of lists,
 * so the largest show the stage allows reads back in a bounded size (see readback_usd.py for the layout).
 */
const PackedMemberS = z.object({
  ...MemberHead,
  shapes: z.array(BoxS.nullable()),
  packed: z.object({ width: z.union([z.literal(7), z.literal(16)]), joints: z.array(z.string()), frames: Count, between: Count, points: z.array(z.tuple([Count, Count])) }).strict(),
}).strict();
const PackedS = z.object({ meta: MetaS, members: z.record(z.string(), PackedMemberS), floats: Count }).strict();
export type PackedReadback = z.infer<typeof PackedS> & { data: Float32Array };
const isPacked = (raw: unknown): raw is { data: Float32Array } => !!raw && typeof raw === "object" && "data" in raw && raw.data instanceof Float32Array;

/** One time code of a member as read back: root place, turn, scale and undrawn meshes, and each joint's numbers. */
type Rec = { pos: ArrayLike<number>; rot: ArrayLike<number>; scale: ArrayLike<number>; hidden: number; joint(name: string): ArrayLike<number> | undefined };
/** One member as read back, whichever form it came in. Per-time answers are by their place in the query. */
type MemberView = {
  meshes: number; faces: number; boundMeshes: number; memberId: string | null; text: string | null; flips: number; eulers: number; offCodes: number;
  shape(i: number): Box | null | undefined;
  /** Distinct drawn corners at shape frame i, x y z each. */
  points(i: number): ArrayLike<number> | undefined;
  frame(i: number): Rec | undefined;
  between(i: number): Rec | undefined;
};
type View = { meta: Readback["meta"]; members: Record<string, MemberView> };

const recOf = (f: Readback["members"][string]["frames"][string] | undefined): Rec | undefined => f && { pos: f.pos, rot: f.rot, scale: f.scale, hidden: f.hidden, joint: (n) => f.joints[n] };
function plainView(r: Readback, q: ReadbackQuery): View {
  const members: View["members"] = {};
  for (const [key, m] of Object.entries(r.members)) {
    const flat = q.shapeFrames.map((f) => { const ps = m.points[String(f)]; return ps && Float64Array.from(ps.flat()); });
    members[key] = {
      ...m, offCodes: m.offCodes ?? 0,
      shape: (i) => m.shapes[String(q.shapeFrames[i])],
      points: (i) => flat[i],
      frame: (i) => recOf(m.frames[String(q.frames[i])]),
      between: (i) => recOf(m.between[String(q.between?.[i])]),
    };
  }
  return { meta: r.meta, members };
}
function packedView(raw: unknown, q: ReadbackQuery): { ok: true; view: View } | { ok: false; message: string } {
  const { data, ...rest } = raw as { data: Float32Array };
  const r = PackedS.safeParse(rest);
  if (!r.success) return { ok: false, message: `the readback is malformed: ${r.error.issues[0]!.path.join(".")} ${r.error.issues[0]!.message}` };
  if (r.data.floats !== data.length) return { ok: false, message: `the readback is malformed: it says ${r.data.floats} numbers and has ${data.length}` };
  for (let i = 0; i < data.length; i++) {
    if (!Number.isFinite(data[i]!)) return { ok: false, message: `the readback is malformed: non-finite number at data[${i}]` };
  }
  const members: View["members"] = {};
  const sized = new Set(q.sized ?? []);
  for (const [key, m] of Object.entries(r.data.members)) {
    const p = m.packed, names = q.members[key] ?? [];
    // The reader answers the query asked, in its order: anything else is not this package's read-back.
    if (p.joints.length !== names.length || p.joints.some((n, i) => n !== names[i])) return { ok: false, message: `the readback is malformed: member ${key} answers other joints than were asked` };
    if (p.width !== (sized.has(key) ? 16 : 7)) return { ok: false, message: `the readback is malformed: member ${key} answers ${p.width} numbers a joint` };
    if (m.shapes.length !== q.shapeFrames.length || p.points.length !== q.shapeFrames.length) return { ok: false, message: `the readback is malformed: member ${key} answers ${m.shapes.length} shapes for ${q.shapeFrames.length} asked` };
    const len = 11 + names.length * p.width, nb = q.between?.length ?? 0;
    if (p.frames + q.frames.length * len > data.length || p.between + nb * len > data.length || p.points.some(([o, n]) => o + 3 * n > data.length)) return { ok: false, message: `the readback is malformed: member ${key} points past its numbers` };
    const index = new Map(names.map((n, j) => [n, j]));
    const at = (start: number, count: number) => (i: number): Rec | undefined => {
      if (!(i >= 0 && i < count)) return undefined;
      const b = start + i * len;
      return {
        pos: data.subarray(b, b + 3), rot: data.subarray(b + 3, b + 7), scale: data.subarray(b + 7, b + 10), hidden: data[b + 10]!,
        joint: (n) => { const j = index.get(n); return j === undefined ? undefined : data.subarray(b + 11 + j * p.width, b + 11 + (j + 1) * p.width); },
      };
    };
    members[key] = {
      meshes: m.meshes, faces: m.faces, boundMeshes: m.boundMeshes, memberId: m.memberId, text: m.text, flips: m.flips, eulers: m.eulers, offCodes: m.offCodes ?? 0,
      shape: (i) => m.shapes[i],
      points: (i) => { const x = p.points[i]; return x && data.subarray(x[0], x[0] + 3 * x[1]); },
      frame: at(p.frames, q.frames.length),
      between: at(p.between, nb),
    };
  }
  return { ok: true, view: { meta: r.data.meta, members } };
}
function viewOf(raw: unknown, q: ReadbackQuery): { ok: true; view: View } | { ok: false; message: string } {
  if (isPacked(raw)) return packedView(raw, q);
  const p = parseReadback(raw);
  return p.ok ? { ok: true, view: plainView(p.readback, q) } : p;
}

/** The reader's packed result as a plain Readback, for callers that look at it (it is checked packed). */
export function unpackReadback(raw: unknown, q: ReadbackQuery): { ok: true; readback: Readback } | { ok: false; message: string } {
  if (!isPacked(raw)) return parseReadback(raw);
  const v = packedView(raw, q);
  if (!v.ok) return v;
  const list = (a: ArrayLike<number>) => Array.from(a, Number);
  const frame = (r: Rec, names: readonly string[]) => ({ pos: list(r.pos), rot: list(r.rot), scale: list(r.scale), hidden: r.hidden, joints: Object.fromEntries(names.map((n) => [n, list(r.joint(n)!)])) });
  const members: Record<string, unknown> = {};
  for (const [key, m] of Object.entries(v.view.members)) {
    const names = q.members[key] ?? [];
    members[key] = {
      meshes: m.meshes, faces: m.faces, boundMeshes: m.boundMeshes, memberId: m.memberId, text: m.text, flips: m.flips, eulers: m.eulers, offCodes: m.offCodes,
      shapes: Object.fromEntries(q.shapeFrames.map((f, i) => [String(f), m.shape(i) ?? null])),
      points: Object.fromEntries(q.shapeFrames.map((f, i) => { const ps = m.points(i) ?? []; return [String(f), Array.from({ length: ps.length / 3 }, (_, k) => [ps[3 * k]!, ps[3 * k + 1]!, ps[3 * k + 2]!])]; })),
      frames: Object.fromEntries(q.frames.map((c, i) => [String(c), frame(m.frame(i)!, names)])),
      between: Object.fromEntries((q.between ?? []).map((c, i) => [String(c), frame(m.between(i)!, names)])),
    };
  }
  return parseReadback({ meta: v.view.meta, members });
}

/**
 * The reader answers each per-time question as a list in the query's order. Keyed here by the query's own time codes,
 * as JavaScript writes them, so an answer is matched to its question by position and never by how Python writes the
 * number. A list of the wrong length is malformed. (A packed result is answered by position already.)
 */
export function keyedReadback(raw: unknown, q: ReadbackQuery): unknown {
  if (isPacked(raw)) return raw;
  if (!raw || typeof raw !== "object" || !("members" in raw) || !raw.members || typeof raw.members !== "object") return raw;
  const lists: [string, readonly number[]][] = [["shapes", q.shapeFrames], ["points", q.shapeFrames], ["frames", q.frames], ["between", q.between ?? []]];
  const members: Record<string, unknown> = {};
  for (const [key, m] of Object.entries(raw.members as Record<string, unknown>)) {
    if (!m || typeof m !== "object") { members[key] = m; continue; }
    const out: Record<string, unknown> = { ...m };
    for (const [field, codes] of lists) {
      const v = (m as Record<string, unknown>)[field];
      if (!Array.isArray(v)) continue;
      if (v.length !== codes.length) return { malformed: `member ${key} answers ${v.length} ${field} for ${codes.length} asked` };
      out[field] = Object.fromEntries(codes.map((c, i) => [String(c), v[i]]));
    }
    members[key] = out;
  }
  return { ...raw, members };
}

export function parseReadback(raw: unknown): { ok: true; readback: Readback } | { ok: false; message: string } {
  if (raw && typeof raw === "object" && "malformed" in raw && typeof raw.malformed === "string") return { ok: false, message: `the readback is malformed: ${raw.malformed}` };
  const r = ReadbackS.safeParse(raw);
  if (!r.success) return { ok: false, message: `the readback is malformed: ${r.error.issues[0]!.path.join(".")} ${r.error.issues[0]!.message}` };
  return { ok: true, readback: r.data };
}

/** One sample a package carries: its time code, its tick, and where the plan has its values (baked, index k). */
type Sample = { code: number; tick: number; baked: Baked; k: number };
/** Every sample of a plan in time order (see ExportPlan.samples). */
export function samplesOf(plan: ExportPlan): Sample[] {
  return plan.samples.map((x, k) => ({ code: x.code, tick: x.tick, baked: plan.baked, k }));
}
/** The show time of a time code: between two samples, in proportion to their ticks. */
export function timeOfCode(plan: ExportPlan, code: number): number {
  const s = plan.samples;
  let lo = 0, hi = s.length - 1;
  if (code <= s[0]!.code) return s[0]!.tick / TICK_RATE;
  if (code >= s[hi]!.code) return s[hi]!.tick / TICK_RATE;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (s[m]!.code <= code) lo = m; else hi = m; }
  const a = s[lo]!, b = s[hi]!;
  return (a.tick + ((code - a.code) / (b.code - a.code)) * (b.tick - a.tick)) / TICK_RATE;
}
/** Whether the plan's samples are the ones its show has: the table worked out again from the snapshot. */
function sameSamples(input: Snapshot, plan: ExportPlan): boolean {
  const c = context(input), jumps = jumpsIn(c);
  if (!jumps) return false;
  const want = samplesFor(c.tl.totalTick, jumps);
  return want.length === plan.samples.length && want.every((x, i) => x.tick === plan.samples[i]!.tick && x.code === plan.samples[i]!.code) && plan.data.codes.length === want.length && want.every((x, i) => x.code === plan.data.codes[i]);
}

/**
 * What is read back for a plan: every sample of the package (whole frames and holds) with every exported joint,
 * each member's root halfway between every two neighbouring samples (but inside a hold, where it jumps), and the drawn
 * shape at the first, middle and last frame.
 */
export function readbackQuery(plan: ExportPlan): ReadbackQuery {
  const all = samplesOf(plan), n = Math.round(all[all.length - 1]!.code) + 1;
  const frames = all.map((x) => x.code);
  // Halfway between every two samples, but not inside a jump: there the two samples are one tick apart.
  const between: number[] = [];
  for (let i = 1; i < all.length; i++) if (all[i]!.tick - all[i - 1]!.tick > 1) between.push((all[i - 1]!.code + all[i]!.code) / 2);
  const members: Record<string, string[]> = {};
  for (const m of plan.data.members) members[m.key] = m.kind === "model" && m.joints ? [...m.joints.names] : [];
  const sized = plan.data.members.flatMap((m) => (m.kind === "model" && m.joints?.kept ? [m.key] : []));
  return { frames, between, shapeFrames: [...new Set([0, Math.floor((n - 1) / 2), n - 1])], members, ...(sized.length ? { sized } : {}) };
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
  /**
   * The root halfway between samples (ReadbackQuery.between): placed where a player joining its two neighbours puts it,
   * and shown as the stage shows it there (a member the stage shows or hides at once must not grow or shrink).
   */
  between: { pos: Vec3; rot: Quat; place: Quat; shown: boolean; joints: Record<string, { pos: Vec3; turn: Quat; lin?: number[]; own?: Mat4 }> }[];
  /** Per shape frame, every drawn corner as the model's own skinning places it (root frame, metres); null as for shapes. */
  points: (Vec3[] | null)[];
  /** Per shape frame, each place a corner of a triangle wider than the tolerance every way sits, once: what a package must draw. */
  solid: (Vec3[] | null)[];
  /** For a member that changes joint sizes: each joint's parent and its bone at rest, to work a joint's own size out of the read-back moves. */
  sizedRig: { names: readonly string[]; parent: (number | null)[]; bone: Mat4[]; folds?: readonly number[] } | null;
  /** Whether its joints are read back and checked (they move), and whether through their whole matrices (sized). */
  animated: boolean; sized: boolean;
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

function* expected(input: Snapshot, plan: ExportPlan, q: ReadbackQuery): Generator<Expected> {
  const all = samplesOf(plan), at = new Map(all.map((x) => [x.code, x]));
  const ctx = context(input);
  /** The samples either side of a time code. */
  const around = (code: number): [Sample, Sample, number] => {
    let lo = 0, hi = all.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (all[mid]!.code <= code) lo = mid; else hi = mid; }
    const a = all[lo]!, b = all[hi]!;
    return [a, b, b.code > a.code ? (code - a.code) / (b.code - a.code) : 0];
  };
  // A time code the package has no sample at (a query made for another plan) is held from the sample before it.
  const sampleAt = (code: number) => at.get(code) ?? around(code)[0];
  // Between two samples a player joins the two as the plan has them. That the samples are the show's own (each the
  // evaluator at its tick, every jump held) is checked on the table itself (see sameSamples).
  const nears = (q.between ?? []).map((code) => around(code));
  // One member at a time, so what is expected of a large show is never all held at once.
  for (const m of plan.data.members) yield (() => {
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
    let points: Expected["points"] = q.shapeFrames.map(() => null);
    let solid: Expected["solid"] = q.shapeFrames.map(() => null);
    if (prof && m.kind === "model") {
      const rest = boxToRoot(prof.bounds, [0, 0, 0], b.scale);
      const toRoot = (mesh: { points: Vec3[]; faces: [number, number, number][] } | null, shift: Vec3) => mesh && { points: mesh.points.map((p) => toB(scale(add(p, shift), b.scale))), faces: mesh.faces };
      // Floored where the exporter floors: the plan's own node set, on the animated armature only.
      const floored = plan.floored[m.key] ?? [];
      const posed = q.shapeFrames.map((code): { box: Box | null; points: { points: Vec3[]; faces: [number, number, number][] } | null } => {
        const s = sampleAt(code), x = s.baked.members[m.id]!, k = s.k;
        if (!animated) return { box: rest, points: toRoot(posedMesh(plan.files[m.glb]!, undefined), prof.modelToMember.positionM) };
        if (sized) {
          const pose = jointMatrices(rig!.joints, x.jointLocal![k]!), kept = carried(jointMatrices(rig!.joints, x.jointLocal![k]!, undefined, floor), plan.sized?.[m.key]?.between);
          const box = posedBounds(plan.files[m.glb]!, pose, MIN_JOINT_SCALE, {}, floored, kept);
          return { box: box && boxToRoot(box, prof.modelToMember.positionM, b.scale), points: toRoot(posedMesh(plan.files[m.glb]!, pose, MIN_JOINT_SCALE, {}, floored, kept), prof.modelToMember.positionM) };
        }
        // A rig moves: skin the file's meshes at the evaluator's joints for this frame.
        const g = jointGlobals(rig!, x.jointLocal![k]!).map((y) => mfromTRS(y.pos, y.rot, [y.scale, y.scale, y.scale]));
        const box = posedBounds(plan.files[m.glb]!, g, floored.length ? MIN_JOINT_SCALE : 0, {}, floored);
        return { box: box && boxToRoot(box, prof.modelToMember.positionM, b.scale), points: toRoot(posedMesh(plan.files[m.glb]!, g, floored.length ? MIN_JOINT_SCALE : 0, {}, floored), prof.modelToMember.positionM) };
      });
      shapes = posed.map((x) => x.box);
      points = posed.map((x) => x.points?.points ?? null);
      // Corners a package must draw: those of triangles wider than the tolerance every way. A thinner one (a face with
      // no area at the size of what it draws, a part shrunk to nothing) the importer may drop, and it draws nothing seen.
      const tol = READBACK_TOLERANCE.boundsOfHeight * Math.max(prof.bounds.max[1] - prof.bounds.min[1], 0) * b.scale;
      solid = posed.map((x) => x.points && distinctPlaces(x.points.faces.flatMap((f) => (wide(f.map((k) => x.points!.points[k]!) as [Vec3, Vec3, Vec3], tol) ? f.map((k) => x.points!.points[k]!) : []))));
    }
    const names = q.members[m.key] ?? [];
    const frames = q.frames.map((code) => {
      const s = sampleAt(code), x = s.baked.members[m.id]!, k = s.k;
      const world = x.world[k]!, joints: Expected["frames"][number]["joints"] = {};
      if (sized && m.kind === "model" && m.joints) {
        const kept = carried(jointMatrices(rig!.joints, x.jointLocal![k]!, undefined, floor), plan.sized?.[m.key]?.between);
        m.joints.names.forEach((n, j) => {
          if (!names.includes(n)) return;
          // The joint's whole move from its bone's rest at the member's current placement: W K B^-1 W^-1, where B is
          // the armature times the bone's unscaled rest in it (with no armature, the joint's rest turn).
          const lin = turnedRows(world.rotation, mmul(linear(kept[j]!), boneInv[j]!));
          const p = rig!.joints[j]!.parent, local = p === null ? linear(kept[j]!) : mmul(affineInv(linear(kept[p]!)) ?? [...M_IDENTITY], linear(kept[j]!));
          joints[n] = { pos: poseApply(world, scale(poseApply(prof!.modelToMember, [kept[j]![12]!, kept[j]![13]!, kept[j]![14]!]), b.scale)), turn: [0, 0, 0, 1], lin, own: local };
        });
      } else if (animated && m.kind === "model" && m.joints) {
        const g = jointGlobals(rig!, x.jointLocal![k]!);
        m.joints.names.forEach((n, j) => {
          if (!names.includes(n)) return;
          // The joint's world turn away from its rest at the member's current placement: W g g_rest^-1 W^-1.
          const turn = qmul(qmul(world.rotation, qmul(g[j]!.rot, qconj(restG[j]!.rot))), qconj(world.rotation));
          joints[n] = { pos: poseApply(world, scale(poseApply(prof!.modelToMember, g[j]!.pos), b.scale)), turn };
        });
      }
      return { pos: world.positionM, rot: qmul(world.rotation, Z_UP_TO_Y_UP), place: world.rotation, shown: x.shown[k]!, joints };
    });
    const between = (q.between ?? []).map((code, i) => {
      const [lo, hi, f] = nears[i]!, x = lo.baked.members[m.id]!, y = hi.baked.members[m.id]!, a = x.world[lo.k]!, c = y.world[hi.k]!;
      const world = { positionM: lerp(a.positionM, c.positionM, f), rotation: slerp(a.rotation, c.rotation, f) };
      const joints: Expected["between"][number]["joints"] = {};
      // Joints as a player poses them there: each joint's own move joined (place by a line, turn the short way, sizes
      // by a line), then carried down the rig.
      if (sized && m.kind === "model" && m.joints && x.jointLocal && y.jointLocal) {
        const K = joinedKept(rig!.joints.map((j) => j.parent), enclosing,
          carried(jointMatrices(rig!.joints, x.jointLocal[lo.k]!, undefined, floor), plan.sized?.[m.key]?.between),
          carried(jointMatrices(rig!.joints, y.jointLocal[hi.k]!, undefined, floor), plan.sized?.[m.key]?.between), f);
        m.joints.names.forEach((n, j) => {
          if (!names.includes(n)) return;
          const lin = turnedRows(world.rotation, mmul(linear(K[j]!), boneInv[j]!));
          const p = rig!.joints[j]!.parent, own = p === null ? linear(K[j]!) : mmul(affineInv(linear(K[p]!)) ?? [...M_IDENTITY], linear(K[j]!));
          joints[n] = { pos: poseApply(world, scale(poseApply(prof!.modelToMember, [K[j]![12]!, K[j]![13]!, K[j]![14]!]), b.scale)), turn: [0, 0, 0, 1], lin, own };
        });
      } else if (animated && m.kind === "model" && m.joints && x.jointLocal && y.jointLocal) {
        const l0 = x.jointLocal[lo.k]!, l1 = y.jointLocal[hi.k]!;
        const g = jointGlobals(rig!, l0.map((p, j) => ({ positionM: lerp(p.positionM, l1[j]!.positionM, f), rotation: slerp(p.rotation, l1[j]!.rotation, f) })));
        m.joints.names.forEach((n, j) => {
          if (!names.includes(n)) return;
          const turn = qmul(qmul(world.rotation, qmul(g[j]!.rot, qconj(restG[j]!.rot))), qconj(world.rotation));
          joints[n] = { pos: poseApply(world, scale(poseApply(prof!.modelToMember, g[j]!.pos), b.scale)), turn };
        });
      }
      // Shown as the stage shows it there: no jump falls strictly between two samples, so any tick inside them will do.
      return { pos: world.positionM, rot: qmul(world.rotation, Z_UP_TO_Y_UP), place: world.rotation, shown: memberIn(ctx, m.id, Math.floor((lo.tick + hi.tick) / 2) / TICK_RATE, "in").shown, joints };
    });
    const restH = prof ? Math.max(prof.bounds.max[1] - prof.bounds.min[1], 0) * b.scale : 0;
    const sizedRig = sized && m.kind === "model" ? { names: m.joints!.names, parent: rig!.joints.map((j) => j.parent), bone, folds: plan.sized?.[m.key]?.folds } : null;
    return { key: m.key, id: m.id, kind: m.kind, text: m.kind === "text" ? m.text : null, triangles: prof?.triangles ?? null, rigged: !!rig, shapes, heightM: m.kind === "text" ? m.heightM : restH, frames, between, points, solid, sizedRig, animated, sized };
  })();
}

/** A joint's sizes as a package keeps them: half floats. */
const halves = (s: Vec3): Vec3 => [Math.f16round(s[0]), Math.f16round(s[1]), Math.f16round(s[2])];

/**
 * Joint matrices as a player joins two samples of a skeleton: each joint's own move against its parent (the first
 * joint's against the armature, `enclosing`) taken apart into place, turn and sizes, joined by a line (the turn the
 * short way), put together again and carried down the rig. That is what OpenUSD does between two samples of a
 * skeleton's animation, which keeps exactly those three per joint. Its sizes are half floats: OpenUSD joins the two
 * half values and keeps the result as a half again, one more rounding than at a sample (up to 1 part in 2048 per joint,
 * carried down the rig), so the sizes here are joined the same way.
 */
function joinedKept(parent: readonly (number | null)[], enclosing: readonly number[], k0: readonly Mat4[], k1: readonly Mat4[], f: number): Mat4[] {
  const encInv = affineInv(enclosing) ?? [...M_IDENTITY];
  const own = (K: readonly Mat4[], j: number) => { const p = parent[j]!; return mmul((p === null ? encInv : affineInv(K[p]!)) ?? [...M_IDENTITY], K[j]!); };
  const out: (Mat4 | undefined)[] = parent.map(() => undefined);
  const at = (j: number): Mat4 => {
    const done = out[j];
    if (done) return done;
    const a = mdecompose(own(k0, j)), c = mdecompose(own(k1, j));
    const L = mfromTRS(lerp(a.t, c.t, f), slerp(a.q, c.q, f), halves(lerp(halves(a.s), halves(c.s), f)));
    const p = parent[j]!, m = mmul(p === null ? [...enclosing] : at(p), L);
    out[j] = m;
    return m;
  };
  return parent.map((_, j) => at(j));
}

/**
 * What a correct package reads back as for this plan (metres per unit 1), with lettering `textWidthM` wide (0 when not
 * given). For tests of the export flow.
 */
export function expectedReadback(input: Snapshot, plan: ExportPlan, q: ReadbackQuery = readbackQuery(plan), textWidthM: Readonly<Record<string, number>> = {}): Readback {
  const members: Readback["members"] = {};
  const joints = (js: Record<string, { pos: Vec3; turn: Quat; lin?: number[] }>) => Object.fromEntries(Object.entries(js).map(([n, j]) => [n, [...j.pos, ...j.turn, ...(j.lin ?? [])]]));
  for (const e of expected(input, plan, q)) {
    const w = textWidthM[e.id] ?? 0;
    members[e.key] = {
      meshes: 1, faces: e.triangles ?? 1, boundMeshes: e.rigged ? 1 : 0, memberId: e.id, text: e.text,
      shapes: Object.fromEntries(e.shapes.map((sh, i) => {
        const box = sh ?? { min: [0, 0, 0] as Vec3, max: [w, 0, e.heightM] as Vec3 };
        return [String(q.shapeFrames[i]), { min: [...box.min], max: [...box.max] }];
      })),
      points: Object.fromEntries(e.points.map((ps, i) => [String(q.shapeFrames[i]), distinctPlaces(ps ?? []).map((p) => [...p])])),
      frames: Object.fromEntries(e.frames.map((f, i) => [String(q.frames[i]), { pos: [...f.pos], rot: [...f.rot], scale: Array(3).fill(f.shown ? 1 : HIDDEN_SCALE), hidden: 0, joints: joints(f.joints) }])),
      between: Object.fromEntries(e.between.map((f, i) => [String(q.between![i]), { pos: [...f.pos], rot: [...f.rot], scale: Array(3).fill(f.shown ? 1 : HIDDEN_SCALE), hidden: 0, joints: joints(f.joints) }])),
      flips: 0, eulers: 0, offCodes: 0,
    } as unknown as Readback["members"][string];
  }
  return {
    meta: { upAxis: "Y", metersPerUnit: 1, timeCodesPerSecond: plan.data.fps, startTimeCode: 0, endTimeCode: plan.samples[plan.samples.length - 1]!.code, defaultPrim: "/root", revision: plan.data.revision, roots: plan.data.members.map((m) => m.key), meshesOutside: 0 },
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
function ownSizeOff(rig: NonNullable<Expected["sizedRig"]>, f: { place: Quat; joints: Record<string, { own?: Mat4 }> }, got: Rec): { size: number; axisDeg: number; collapsed: number } {
  const K = rig.names.map((n, j) => {
    const g = got.joint(n);
    if (!g || g.length !== 16) return null;
    const q = f.place, r = mfromTRS([0, 0, 0], qconj(q)), rt = mfromTRS([0, 0, 0], q);
    return mmul(mmul(r, mmul(fromRows3(Array.from({ length: 9 }, (_, i) => g[7 + i]!)), rt)), rig.bone[j]!);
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

/** Whether a triangle is wider than `tol` every way: each corner further than that from the line through the other two. */
function wide([a, b, c]: readonly [Vec3, Vec3, Vec3], tol: number): boolean {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = Math.hypot(ab[1]! * ac[2]! - ab[2]! * ac[1]!, ab[2]! * ac[0]! - ab[0]! * ac[2]!, ab[0]! * ac[1]! - ab[1]! * ac[0]!);
  return n / Math.max(dist(a, b), dist(b, c), dist(c, a), 1e-30) > tol;
}
/** Each place once, as the reader keeps them (to 1e-7 of a unit). */
function distinctPlaces(ps: readonly Vec3[]): Vec3[] {
  const seen = new Set<string>(), out: Vec3[] = [];
  for (const p of ps) { const k = p.map((x) => Math.round(x * 1e7)).join(","); if (!seen.has(k)) { seen.add(k); out.push(p); } }
  return out;
}
/**
 * Corners of `got` (x y z each) not within `tol` of any corner of `want`, and the farthest of them from its nearest
 * (counted exactly for the first few; the rest only as more than `tol`), with how many were compared. Corners are
 * matched by place, not by number: Blender splits and orders a model's vertices its own way. Every corner is compared,
 * however many: `want` is put in cells `tol` wide, sorted, and each corner looks in its own cell first, then in the 26
 * around it, so the work grows as n log n.
 */
export function strayPoints(got: ArrayLike<number>, want: ArrayLike<number>, tol: number): { stray: number; worst: number; compared: number } {
  const n = want.length / 3, m = got.length / 3;
  let stray = 0, worst = 0;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) { const v = Math.floor(want[3 * i + c]! / tol); lo[c] = Math.min(lo[c]!, v); hi[c] = Math.max(hi[c]!, v); }
  const span = [0, 1, 2].map((c) => (n ? hi[c]! - lo[c]! + 3 : 1));
  // A cell as one number: exact while the three spans multiply to under 2^53 (a model 10^5 cells wide every way).
  const exact = span[0]! * span[1]! * span[2]! < 2 ** 53;
  const key = (x: number, y: number, z: number) => ((x - lo[0]! + 1) * span[1]! + (y - lo[1]! + 1)) * span[2]! + (z - lo[2]! + 1);
  const keys = new Float64Array(n), order = new Uint32Array(n);
  for (let i = 0; i < n; i++) { keys[i] = key(Math.floor(want[3 * i]! / tol), Math.floor(want[3 * i + 1]! / tol), Math.floor(want[3 * i + 2]! / tol)); order[i] = i; }
  order.sort((a, b) => keys[a]! - keys[b]!);
  const sorted = Float64Array.from(order, (i) => keys[i]!);
  const first = (k: number) => { let a = 0, b = n; while (a < b) { const h = (a + b) >> 1; if (sorted[h]! < k) a = h + 1; else b = h; } return a; };
  const near = (x: number, y: number, z: number, cx: number, cy: number, cz: number) => {
    if (cx < lo[0]! - 1 || cx > hi[0]! + 1 || cy < lo[1]! - 1 || cy > hi[1]! + 1 || cz < lo[2]! - 1 || cz > hi[2]! + 1) return false;
    const k = key(cx, cy, cz);
    for (let a = first(k); a < n && sorted[a] === k; a++) {
      const w = 3 * order[a]!;
      if (Math.hypot(want[w]! - x, want[w + 1]! - y, want[w + 2]! - z) <= tol) return true;
    }
    return false;
  };
  for (let i = 0; i < m; i++) {
    const x = got[3 * i]!, y = got[3 * i + 1]!, z = got[3 * i + 2]!, cx = Math.floor(x / tol), cy = Math.floor(y / tol), cz = Math.floor(z / tol);
    let ok = false;
    if (n > 0 && !exact) for (let w = 0; w < n && !ok; w++) ok = Math.hypot(want[3 * w]! - x, want[3 * w + 1]! - y, want[3 * w + 2]! - z) <= tol;
    else if (n > 0) {
      ok = near(x, y, z, cx, cy, cz);
      for (let a = -1; a <= 1 && !ok; a++) for (let b = -1; b <= 1 && !ok; b++) for (let c = -1; c <= 1 && !ok; c++) if (a || b || c) ok = near(x, y, z, cx + a, cy + b, cz + c);
    }
    if (ok) continue;
    stray++;
    if (stray <= 16) { let d = Infinity; for (let w = 0; w < n; w++) d = Math.min(d, Math.hypot(want[3 * w]! - x, want[3 * w + 1]! - y, want[3 * w + 2]! - z)); worst = Math.max(worst, d); }
    else worst = Math.max(worst, tol);
  }
  return { stray, worst, compared: m };
}
const flat = (ps: readonly Vec3[]): Float64Array => { const a = new Float64Array(ps.length * 3); ps.forEach((p, i) => { a[3 * i] = p[0]; a[3 * i + 1] = p[1]; a[3 * i + 2] = p[2]; }); return a; };
/** The worst of a turn's three axes against another's, in degrees, and which axis it is: X, Y or Z of the package. */
function axesOff(a: Quat, b: Quat): { deg: number; axis: string } {
  let deg = 0, axis = "X";
  (["X", "Y", "Z"] as const).forEach((n, i) => {
    const e: Vec3 = [i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0], u = qrot(a, e), v = qrot(b, e);
    const d = (Math.acos(Math.min(1, Math.max(-1, u[0] * v[0] + u[1] * v[1] + u[2] * v[2]))) * 180) / Math.PI;
    if (d > deg) { deg = d; axis = n; }
  });
  return { deg, axis };
}

const boxOff = (a: Box, b: Box): number => Math.max(...[0, 1, 2].flatMap((c) => [Math.abs(a.min[c]! - b.min[c]!), Math.abs(a.max[c]! - b.max[c]!)]));

/** How much of a member the read-back compared: joint values at samples and between them, and drawn corners both ways. */
export type MemberChecked = {
  /** Joints compared at the package's samples, and halfway between them (one per joint per time). */
  jointSamples: number; jointBetweens: number;
  /** Drawn corners read back, each held to the model's own skinning; and corners the skinning draws, each looked for in the package. */
  pointsRead: number; pointsDrawn: number;
};
/** What a read-back compared, per member key and in all. Every count is what was owed: a shortfall refuses the package. */
export type ReadbackChecked = MemberChecked & { members: Record<string, MemberChecked> };

/**
 * Every way the reopened package differs from its bake, as plain sentences; empty when it matches. Checks the stage
 * metadata (Y up, metres, 24 fps, first and last time code), that it was written for this revision of the stage and
 * holds exactly the planned member roots (listed from the package) and no other meshes, that every member carries its
 * own id (and lettering) with its geometry (faces, skinned meshes bound to the skeleton), its drawn shape at the shape
 * frames (skinned as a player deforms it, against the evaluator's pose at the same frame; lettering by height and by
 * the width Blender set it at, `textWidthM`), every drawn corner both ways, and at every sample and halfway between
 * every two the root position, rotation and visibility scale and the world position and turn (or whole move) of every
 * exported joint.
 */
export function verifyReadback(input: Snapshot, plan: ExportPlan, q: ReadbackQuery, raw: unknown, opts: { textWidthM?: Readonly<Record<string, number>> } = {}): string[] {
  return checkReadback(input, plan, q, raw, opts).problems;
}

/** verifyReadback with what it compared (ReadbackChecked). A comparison owed and not made is itself a problem. */
export function checkReadback(input: Snapshot, plan: ExportPlan, q: ReadbackQuery, raw: unknown, opts: { textWidthM?: Readonly<Record<string, number>> } = {}): { problems: string[]; checked: ReadbackChecked } {
  const checked: ReadbackChecked = { jointSamples: 0, jointBetweens: 0, pointsRead: 0, pointsDrawn: 0, members: {} };
  const v = viewOf(raw, q);
  if (!v.ok) return { problems: [v.message], checked };
  const { meta, members } = v.view;
  const out: string[] = [];
  const T = READBACK_TOLERANCE;
  if (meta.upAxis !== "Y") out.push(`the package is ${meta.upAxis} up, not Y up`);
  if (meta.metersPerUnit !== 1) out.push(`the package uses ${meta.metersPerUnit} metres per unit, not 1`);
  if (meta.timeCodesPerSecond !== plan.data.fps) out.push(`the package runs at ${meta.timeCodesPerSecond} fps, not ${plan.data.fps}`);
  const lastCode = plan.samples[plan.samples.length - 1]!.code;
  if (!sameSamples(input, plan)) out.push("the package's samples are not the ones the stage's show has (its frames, its end and both sides of every jump)");
  if (meta.startTimeCode !== 0 || meta.endTimeCode !== lastCode) out.push(`the package runs from frame ${meta.startTimeCode} to ${meta.endTimeCode}, not 0 to ${lastCode}`);
  if (!meta.defaultPrim) out.push("the package has no default prim");
  if (meta.revision !== plan.data.revision) out.push(meta.revision === null ? "the package does not say which version of the stage it holds" : "the package holds a different version of the stage");
  const planned = new Set(plan.data.members.map((m) => m.key));
  const extra = meta.roots.filter((k) => !planned.has(k));
  if (extra.length) out.push(`the package has ${extra.length} member${extra.length > 1 ? "s" : ""} the stage does not`);
  if (new Set(meta.roots).size !== meta.roots.length) out.push("the package lists a member twice");
  if (meta.meshesOutside) out.push(`the package has ${meta.meshesOutside} mesh${meta.meshesOutside > 1 ? "es" : ""} outside every member`);
  const name = (id: string) => input.scene.members[id]?.name ?? id;
  const frameOf = (code: number) => (Number.isInteger(code) ? `frame ${code}` : `${(code / plan.data.fps).toFixed(3)} s`);
  for (const e of expected(input, plan, q)) {
    const got = members[e.key];
    if (!got || !meta.roots.includes(e.key)) { out.push(`${name(e.id)} is not in the package`); continue; }
    const made: MemberChecked = { jointSamples: 0, jointBetweens: 0, pointsRead: 0, pointsDrawn: 0 };
    checked.members[e.key] = made;
    if (got.memberId !== e.id) out.push(`the package holds something else where ${name(e.id)} should be`);
    if (e.text !== null && got.text !== e.text) out.push(`${name(e.id)} does not read "${e.text}" in the package`);
    if (got.meshes < 1 || got.faces < 1) out.push(`${name(e.id)} has no geometry in the package`);
    if (e.triangles !== null && got.faces !== e.triangles) out.push(`${name(e.id)} has ${got.faces} faces in the package, not its ${e.triangles} triangles`);
    if (e.rigged && got.boundMeshes < 1) out.push(`${name(e.id)} has no mesh bound to its skeleton`);
    if (got.offCodes) out.push(`${name(e.id)} has ${got.offCodes} time sample${got.offCodes > 1 ? "s" : ""} in the package at times the stage's show has no sample at, where it moves unchecked`);
    let shapeOff = 0, shapeAt = -1, shapeless = 0, unshaped = 0;
    const widthM = opts.textWidthM?.[e.id];
    e.shapes.forEach((want, i) => {
      const f = q.shapeFrames[i]!, sh = got.shape(i);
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
    // Every drawn corner the package reads back must be where the model's own skinning draws one, and every corner the
    // skinning draws must have one there: corners moved onto other corners leave the box and every read-back place
    // right and are found only this way round. Both ways, every corner, at every shape frame.
    if (e.kind === "model") {
      let stray = 0, worst = 0, strayAt = -1, lost = 0, lostWorst = 0, lostAt = -1, unmeasured = 0, owedRead = 0, owedDrawn = 0;
      const tol = T.boundsOfHeight * Math.max(e.heightM, 1e-9);
      e.points.forEach((want, i) => {
        const f = q.shapeFrames[i]!, ps = got.points(i);
        if (!want) return;
        const solid = e.solid[i] ?? [];
        owedDrawn += solid.length;
        if (!ps || (want.length > 0 && ps.length === 0)) { unmeasured++; return; }
        owedRead += ps.length / 3;
        const r = strayPoints(ps, flat(distinctPlaces(want)), tol);
        made.pointsRead += r.compared;
        if (r.stray > stray) { stray = r.stray; strayAt = f; }
        worst = Math.max(worst, r.worst);
        const back = strayPoints(flat(solid), ps, tol);
        made.pointsDrawn += back.compared;
        if (back.stray > lost) { lost = back.stray; lostAt = f; }
        lostWorst = Math.max(lostWorst, back.worst);
      });
      if (unmeasured) out.push(`the drawn points of ${name(e.id)} were not measured in the package at ${unmeasured} of the checked frames`);
      else if (made.pointsRead !== owedRead || made.pointsDrawn !== owedDrawn) out.push(`only ${made.pointsRead + made.pointsDrawn} of the ${owedRead + owedDrawn} drawn corners of ${name(e.id)} were compared`);
      if (stray) out.push(`${stray} drawn points of ${name(e.id)} are up to ${(worst * 1000).toFixed(2)} mm from where its own skinning puts them in the package at frame ${strayAt}`);
      if (lost) out.push(`${lost} corners its own skinning draws have no drawn point of ${name(e.id)} within ${(tol * 1000).toFixed(2)} mm in the package at frame ${lostAt} (up to ${(lostWorst * 1000).toFixed(2)} mm away)`);
    }
    if (got.eulers) out.push(`${name(e.id)} has ${got.eulers} turn${got.eulers > 1 ? "s" : ""} written as angles in the package, which a player turns the long way round past half a turn`);
    if (got.flips) out.push(`${name(e.id)} has ${got.flips} turn${got.flips > 1 ? "s" : ""} written on the far side of the one before in the package, which some players spin all the way round between frames`);
    let rootErr = 0, rotErr = 0, rotAxis = "X", jointErr = 0, turnErr = 0, sizeErr = 0, ownErr = 0, axisErr = 0, collapsed = 0, scaleBad = 0, uneven = 0, undrawn = 0, missing = 0;
    /** Whether a read-back scale (along each axis) is the stage's: 1 when shown, HIDDEN_SCALE when not. */
    const scaleOff = (sc: ArrayLike<number>, shown: boolean) => Array.from(sc).some((x) => Math.abs(x - (shown ? 1 : HIDDEN_SCALE)) > (shown ? T.scale : T.scale * HIDDEN_SCALE));
    const isUneven = (sc: ArrayLike<number>) => { const a = Array.from(sc); return Math.max(...a) - Math.min(...a) > T.scale * Math.max(...a); };
    const p3 = (a: ArrayLike<number>, o = 0): Vec3 => [a[o]!, a[o + 1]!, a[o + 2]!];
    const q4 = (a: ArrayLike<number>, o = 0): Quat => [a[o]!, a[o + 1]!, a[o + 2]!, a[o + 3]!];
    // The joints owed a comparison: every queried joint of a member whose joints move, wherever the stage shows it.
    const names = e.animated ? q.members[e.key] ?? [] : [];
    let owedSamples = 0, owedBetweens = 0;
    e.frames.forEach((f, i) => {
      const s = got.frame(i);
      if (!s) { missing++; return; }
      if (isUneven(s.scale)) uneven++;
      else if (scaleOff(s.scale, f.shown)) scaleBad++;
      if (!f.shown) return;
      owedSamples += names.length;
      if (s.hidden) undrawn++;
      rootErr = Math.max(rootErr, dist(p3(s.pos), f.pos));
      const r = (qangle(q4(s.rot), f.rot) * 180) / Math.PI;
      if (r > rotErr) { rotErr = r; rotAxis = axesOff(q4(s.rot), f.rot).axis; }
      for (const [n, p] of Object.entries(f.joints)) {
        const j = s.joint(n);
        if (!j) { missing++; continue; }
        jointErr = Math.max(jointErr, dist(p3(j), p.pos));
        if (p.lin) {
          // A joint that changes size: its turn, size and shear together, against the largest of them.
          if (j.length !== 16) { missing++; continue; }
          const most = Math.max(...p.lin.map(Math.abs), 1e-12);
          sizeErr = Math.max(sizeErr, Math.max(...p.lin.map((x, i) => Math.abs(j[7 + i]! - x))) / most);
        } else {
          if (j.length !== 7 && j.length !== 16) { missing++; continue; }
          turnErr = Math.max(turnErr, (qangle(q4(j, 3), p.turn) * 180) / Math.PI);
        }
        made.jointSamples++;
      }
      if (e.sizedRig) { const o = ownSizeOff(e.sizedRig, f, s); ownErr = Math.max(ownErr, o.size); axisErr = Math.max(axisErr, o.axisDeg); collapsed += o.collapsed; }
    });
    // Halfway between samples: where a player joins them, and whether the member grows or shrinks where the stage shows or hides it at once.
    let midRoot = 0, midRot = 0, midAxis = "X", midScale = 0, midUndrawn = 0, midAt = -1, midJoint = 0, midTurn = 0, midSize = 0, midJointAt = -1;
    e.between.forEach((f, i) => {
      const code = q.between![i]!, s = got.between(i);
      if (!s) { missing++; return; }
      if (isUneven(s.scale)) uneven++;
      else if (scaleOff(s.scale, f.shown)) { if (!midScale) midAt = code; midScale++; }
      if (!f.shown) return;
      owedBetweens += names.length;
      if (s.hidden) midUndrawn++;
      midRoot = Math.max(midRoot, dist(p3(s.pos), f.pos));
      const r = (qangle(q4(s.rot), f.rot) * 180) / Math.PI;
      if (r > midRot) { midRot = r; midAxis = axesOff(q4(s.rot), f.rot).axis; if (r > T.rotationDeg && midAt < 0) midAt = code; }
      for (const [n, p] of Object.entries(f.joints)) {
        const j = s.joint(n);
        if (!j || j.length !== (p.lin ? 16 : 7)) { missing++; continue; }
        const d = dist(p3(j), p.pos);
        let t = 0, z = 0;
        if (p.lin) { const most = Math.max(...p.lin.map(Math.abs), 1e-12); z = Math.max(...p.lin.map((x, k) => Math.abs(j[7 + k]! - x))) / most; }
        else t = (qangle(q4(j, 3), p.turn) * 180) / Math.PI;
        if ((d > T.jointM || t > T.rotationDeg || z > T.sizeRatio) && midJointAt < 0) midJointAt = code;
        midJoint = Math.max(midJoint, d); midTurn = Math.max(midTurn, t); midSize = Math.max(midSize, z);
        made.jointBetweens++;
      }
      if (e.sizedRig) { const o = ownSizeOff(e.sizedRig, f, s); ownErr = Math.max(ownErr, o.size); axisErr = Math.max(axisErr, o.axisDeg); collapsed += o.collapsed; }
    });
    if (missing) out.push(`${missing} frames or joints of ${name(e.id)} are missing from the readback`);
    // Every comparison owed was made: a joint left out of the expected values (or a check that did not run) refuses.
    else if (made.jointSamples !== owedSamples || made.jointBetweens !== owedBetweens) out.push(`only ${made.jointSamples} of ${owedSamples} joint values of ${name(e.id)} at the package's samples and ${made.jointBetweens} of ${owedBetweens} between them were compared`);
    if (scaleBad) out.push(`${name(e.id)} is shown or hidden at the wrong time on ${scaleBad} frames`);
    if (uneven) out.push(`${name(e.id)} is stretched more along one axis than another in the package on ${uneven} frames`);
    if (undrawn || midUndrawn) out.push(`${name(e.id)} has meshes a player would not draw (hidden, or not for rendering) on ${undrawn + midUndrawn} frames where the stage shows it`);
    if (midScale) out.push(`${name(e.id)} grows or shrinks between frames in the package where the stage shows or hides it at once (${midScale} times, first near ${frameOf(midAt)})`);
    if (midRoot > T.rootM) out.push(`${name(e.id)} is ${(midRoot * 1000).toFixed(3)} mm between frames from where its frames put it`);
    if (midRot > T.rotationDeg) out.push(`${name(e.id)} is turned ${midRot.toFixed(2)} degrees between frames from the turn its frames join to (its ${midAxis} axis points furthest off; first near ${frameOf(midAt)})`);
    if (midJoint > T.jointM) out.push(`a joint of ${name(e.id)} is ${(midJoint * 1000).toFixed(3)} mm between frames from where a player joining the stage's poses puts it (first near ${frameOf(midJointAt)})`);
    if (midTurn > T.rotationDeg) out.push(`a joint of ${name(e.id)} is turned ${midTurn.toFixed(2)} degrees between frames from the turn a player joining the stage's poses gives it (first near ${frameOf(midJointAt)})`);
    if (midSize > T.sizeRatio) out.push(`a joint of ${name(e.id)} is ${(midSize * 100).toFixed(2)}% off the size and turn a player joining the stage's poses gives it between frames (first near ${frameOf(midJointAt)})`);
    if (rootErr > T.rootM) out.push(`${name(e.id)} is ${(rootErr * 1000).toFixed(3)} mm from where the stage puts it`);
    if (rotErr > T.rotationDeg) out.push(`${name(e.id)} is turned ${rotErr.toFixed(2)} degrees from how the stage turns it (its ${rotAxis} axis points furthest off)`);
    if (jointErr > T.jointM) out.push(`a joint of ${name(e.id)} is ${(jointErr * 1000).toFixed(3)} mm from where the stage puts it`);
    if (turnErr > T.rotationDeg) out.push(`a joint of ${name(e.id)} is turned ${turnErr.toFixed(2)} degrees from how the stage turns it`);
    if (sizeErr > T.sizeRatio) out.push(`a joint of ${name(e.id)} is ${(sizeErr * 100).toFixed(2)}% off the size and turn the stage gives it`);
    if (ownErr > T.sizeRatio) out.push(`a joint of ${name(e.id)} is ${(ownErr * 100).toFixed(2)}% off its own size`);
    if (axisErr > T.ownAxisDeg) out.push(`a joint of ${name(e.id)} is turned ${axisErr.toFixed(2)} degrees off its own axes`);
    if (collapsed) out.push(`${collapsed} times a joint of ${name(e.id)} sits under a parent the package shrinks to nothing, so its own size cannot be checked`);
    for (const k of ["jointSamples", "jointBetweens", "pointsRead", "pointsDrawn"] as const) checked[k] += made[k];
  }
  for (const key of Object.keys(members)) if (!planned.has(key)) out.push(`the readback has a member the plan does not: ${key}`);
  return { problems: out, checked };
}
