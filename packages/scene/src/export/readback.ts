// What a written package must read back as. The export reopens its own USDZ with OpenUSD (readback_usd.py) and
// compares what a player would read with the bake the package was made from; any difference refuses the export.
// Pure: the readback arrives as data and is checked here.
import { z } from "zod";
import { profileOf, skeletonOf, jointGlobals } from "../evaluate.ts";
import { posedBounds } from "../glb/index.ts";
import { add, dist, mfromTRS, poseApply, qangle, qaxis, qconj, qmul, scale } from "../math.ts";
import type { Quat, Snapshot, Vec3 } from "../types.ts";
import { HIDDEN_SCALE, MIN_JOINT_SCALE, type ExportPlan } from "./plan.ts";

/** Every frame is read back up to this many; longer shows are read back at this many evenly spread frames. */
export const READBACK_MAX_FRAMES = 240;

/**
 * How far a package may be from its bake. Measured on real Blender 5 packages: roots and joints within a few
 * micrometres, rotations within 0.003 degrees (float32 in USD), shapes within a micrometre.
 */
export const READBACK_TOLERANCE = { rootM: 1e-5, jointM: 1e-4, rotationDeg: 0.05, scale: 1e-3, boundsOfHeight: 1e-3 } as const;
/** frames: transforms are read at these. shapeFrames: the drawn (skinned) shape is measured at these. */
export type ReadbackQuery = { frames: number[]; shapeFrames: number[]; members: Record<string, string[]> };

const Vec3S = z.tuple([z.number(), z.number(), z.number()]);
const BoxS = z.object({ min: Vec3S, max: Vec3S }).strict();
const JointS = z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]);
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

/** On a long show, at most this many of the read-back frames are motion extremes; the rest are an even spread. */
export const READBACK_EXTREME_FRAMES = 60;

/**
 * The frames where the show moves most, coverage first: for every member's root and every joint's local turn and place
 * (a series), the frames of each component's lowest and highest value, scored by how far that is from the first frame
 * (turns in rough radians, places in metres). Picked in rounds until READBACK_EXTREME_FRAMES: each moving member's best
 * frame, then each moving series' best frame, then every other extreme (turns and places taken in turn), each round
 * by score. A move shorter than the spread's step lands on these, and a busy member cannot crowd out a quiet member's
 * only move. When more series move than the budget holds, the smallest moves fall back to the spread.
 */
function motionExtremes(plan: ExportPlan, n: number): number[] {
  type Pick = { score: number; frame: number };
  const best = (a: Pick, c: Pick) => c.score - a.score || a.frame - c.frame;
  const memberBest: Pick[] = [], seriesBest: Pick[] = [], turns: Pick[] = [], places: Pick[] = [];
  const series = (get: (k: number) => readonly number[], dims: number, unit: number, quat: boolean, mine: Pick[]) => {
    const v0 = get(0), own: Pick[] = [];
    for (let c = 0; c < dims; c++) {
      let lo = 0, hi = 0, loV = Infinity, hiV = -Infinity;
      for (let k = 0; k < n; k++) {
        const v = get(k);
        // Quaternions: the same turn in the hemisphere of the first frame.
        const x = quat && v[0]! * v0[0]! + v[1]! * v0[1]! + v[2]! * v0[2]! + v[3]! * v0[3]! < 0 ? -v[c]! : v[c]!;
        if (x < loV) { loV = x; lo = k; }
        if (x > hiV) { hiV = x; hi = k; }
      }
      for (const [k, x] of [[lo, loV], [hi, hiV]] as const) {
        const score = Math.abs(x - v0[c]!) * unit;
        if (score > 1e-9) own.push({ score, frame: k });
      }
    }
    if (!own.length) return;
    own.sort(best);
    seriesBest.push(own[0]!);
    mine.push(own[0]!);
    (quat ? turns : places).push(...own.slice(1));
  };
  for (const m of plan.data.members) {
    const b = plan.baked.members[m.id];
    if (!b) continue;
    const mine: Pick[] = [];
    series((k) => b.world[k]!.positionM, 3, 1, false, mine);
    series((k) => b.world[k]!.rotation, 3, 2, true, mine);
    if (m.kind === "model" && m.joints && b.jointLocal) {
      const L = b.jointLocal;
      for (let j = 0; j < m.joints.names.length; j++) {
        series((k) => L[k]![j]!.positionM, 3, b.scale, false, mine);
        series((k) => L[k]![j]!.rotation, 3, 2, true, mine);
      }
    }
    if (mine.length) memberBest.push(mine.sort(best)[0]!);
  }
  const out = new Set<number>();
  const take = (p: Pick | undefined) => { if (p && out.size < READBACK_EXTREME_FRAMES) out.add(p.frame); };
  memberBest.sort(best).forEach(take);
  seriesBest.sort(best).forEach(take);
  turns.sort(best);
  places.sort(best);
  for (let i = 0; out.size < READBACK_EXTREME_FRAMES && (i < turns.length || i < places.length); i++) { take(turns[i]); take(places[i]); }
  return [...out];
}

/**
 * The frames and joints read back for a plan: every frame, or for a longer show the frames where each member and joint
 * moves most (up to READBACK_EXTREME_FRAMES) plus an even spread with the first and last, READBACK_MAX_FRAMES in all;
 * every exported joint; and the drawn shape at the first, middle and last frame.
 */
export function readbackQuery(plan: ExportPlan): ReadbackQuery {
  const n = plan.data.frames;
  let frames: number[];
  if (n <= READBACK_MAX_FRAMES) frames = Array.from({ length: n }, (_, i) => i);
  else {
    // The densest even spread that still fits beside the extremes (they often fall on spread frames).
    const extremes = motionExtremes(plan, n);
    const spread = (k: number) => Array.from({ length: k }, (_, i) => Math.round((i * (n - 1)) / (k - 1)));
    let picked = new Set(extremes);
    for (let k = READBACK_MAX_FRAMES; k >= READBACK_MAX_FRAMES - extremes.length; k--) {
      const all = new Set([...spread(k), ...extremes]);
      if (all.size <= READBACK_MAX_FRAMES) { picked = all; break; }
    }
    frames = [...picked].sort((a, b) => a - b);
  }
  const members: Record<string, string[]> = {};
  for (const m of plan.data.members) members[m.key] = m.kind === "model" && m.joints ? [...m.joints.names] : [];
  return { frames, shapeFrames: [...new Set([0, Math.floor((n - 1) / 2), n - 1])], members };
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
  frames: { pos: Vec3; rot: Quat; shown: boolean; joints: Record<string, { pos: Vec3; turn: Quat }> }[];
};

function expected(input: Snapshot, plan: ExportPlan, q: ReadbackQuery): Expected[] {
  return plan.data.members.map((m) => {
    const b = plan.baked.members[m.id]!;
    const prof = m.kind === "model" ? profileOf(input, m.id) : null;
    const rig = m.kind === "model" && m.joints ? skeletonOf(input, m.id) : null;
    const animated = !!(rig && prof && b.jointLocal && m.kind === "model" && m.joints);
    const restG = rig ? jointGlobals(rig, rig.joints.map((j) => j.restLocal)) : [];
    let shapes: Expected["shapes"] = q.shapeFrames.map(() => null);
    if (prof) {
      const rest = boxToRoot(prof.bounds, [0, 0, 0], b.scale);
      shapes = q.shapeFrames.map((k) => {
        if (!animated || m.kind !== "model") return rest;
        // A rig moves: skin the file's meshes at the evaluator's joints for this frame.
        const g = jointGlobals(rig!, b.jointLocal![k]!);
        // Floored where the exporter floors: the plan's own node set, on the animated armature only.
        const floored = plan.floored[m.key] ?? [];
        const posed = posedBounds(plan.files[m.glb]!, g.map((x) => mfromTRS(x.pos, x.rot, [x.scale, x.scale, x.scale])), floored.length ? MIN_JOINT_SCALE : 0, {}, floored);
        return posed ? boxToRoot(posed, prof.modelToMember.positionM, b.scale) : null;
      });
    }
    const names = q.members[m.key] ?? [];
    const frames = q.frames.map((k) => {
      const world = b.world[k]!, joints: Expected["frames"][number]["joints"] = {};
      if (animated && m.kind === "model" && m.joints) {
        const g = jointGlobals(rig!, b.jointLocal![k]!);
        m.joints.names.forEach((n, j) => {
          if (!names.includes(n)) return;
          // The joint's world turn away from its rest at the member's current placement: W g g_rest^-1 W^-1.
          const turn = qmul(qmul(world.rotation, qmul(g[j]!.rot, qconj(restG[j]!.rot))), qconj(world.rotation));
          joints[n] = { pos: poseApply(world, scale(poseApply(prof!.modelToMember, g[j]!.pos), b.scale)), turn };
        });
      }
      return { pos: world.positionM, rot: qmul(world.rotation, Z_UP_TO_Y_UP), shown: b.shown[k]!, joints };
    });
    const restH = prof ? Math.max(prof.bounds.max[1] - prof.bounds.min[1], 0) * b.scale : 0;
    return { key: m.key, id: m.id, kind: m.kind, text: m.kind === "text" ? m.text : null, triangles: prof?.triangles ?? null, rigged: !!rig, shapes, heightM: m.kind === "text" ? m.heightM : restH, frames };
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
        joints: Object.fromEntries(Object.entries(f.joints).map(([n, j]) => [n, [...j.pos, ...j.turn]])),
      }])),
    } as Readback["members"][string];
  }
  return {
    meta: { upAxis: "Y", metersPerUnit: 1, timeCodesPerSecond: plan.data.fps, startTimeCode: 0, endTimeCode: plan.data.frames - 1, defaultPrim: "/root", revision: plan.data.revision, roots: plan.data.members.map((m) => m.key), meshesOutside: 0 },
    members,
  };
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
    let rootErr = 0, rotErr = 0, jointErr = 0, turnErr = 0, scaleBad = 0, missing = 0;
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
        turnErr = Math.max(turnErr, (qangle([j[3], j[4], j[5], j[6]], p.turn) * 180) / Math.PI);
      }
    });
    if (missing) out.push(`${missing} frames or joints of ${name(e.id)} are missing from the readback`);
    if (scaleBad) out.push(`${name(e.id)} is shown or hidden at the wrong time on ${scaleBad} frames`);
    if (rootErr > T.rootM) out.push(`${name(e.id)} is ${(rootErr * 1000).toFixed(3)} mm from where the stage puts it`);
    if (rotErr > T.rotationDeg) out.push(`${name(e.id)} is turned ${rotErr.toFixed(2)} degrees from how the stage turns it`);
    if (jointErr > T.jointM) out.push(`a joint of ${name(e.id)} is ${(jointErr * 1000).toFixed(3)} mm from where the stage puts it`);
    if (turnErr > T.rotationDeg) out.push(`a joint of ${name(e.id)} is turned ${turnErr.toFixed(2)} degrees from how the stage turns it`);
  }
  for (const key of Object.keys(members)) if (!planned.has(key)) out.push(`the readback has a member the plan does not: ${key}`);
  return out;
}
