// What a written package must read back as. The export reopens its own USDZ with OpenUSD (readback_usd.py) and
// compares what a player would read with the bake the package was made from; any difference refuses the export.
// Pure: the readback arrives as data and is checked here.
import { z } from "zod";
import { profileOf, rigOf, jointGlobals } from "../evaluate.ts";
import { dist, poseApply, qangle, qaxis, qmul, scale } from "../math.ts";
import type { Quat, Snapshot, Vec3 } from "../types.ts";
import { HIDDEN_SCALE, type ExportPlan } from "./plan.ts";

/** Every frame is read back up to this many; longer shows are read back at this many evenly spread frames. */
export const READBACK_MAX_FRAMES = 240;

/**
 * How far a package may be from its bake. Measured on real Blender 5 packages: roots and joints within a few
 * micrometres, rotations within 0.003 degrees (float32 in USD), bounds within a micrometre.
 */
export const READBACK_TOLERANCE = { rootM: 1e-5, jointM: 1e-4, rotationDeg: 0.05, scale: 1e-3, boundsOfHeight: 1e-3 } as const;

export type ReadbackQuery = { frames: number[]; members: Record<string, string[]> };

const Vec3S = z.tuple([z.number(), z.number(), z.number()]);
const FrameS = z.object({ pos: Vec3S, rot: z.tuple([z.number(), z.number(), z.number(), z.number()]), scale: z.number(), joints: z.record(z.string(), Vec3S) }).strict();
const MemberS = z.object({
  meshes: z.number().int().nonnegative(),
  faces: z.number().int().nonnegative(),
  boundMeshes: z.number().int().nonnegative(),
  bounds: z.object({ min: Vec3S, max: Vec3S }).strict().nullable(),
  frames: z.record(z.string(), FrameS),
}).strict();
const ReadbackS = z.object({
  meta: z.object({ upAxis: z.string(), metersPerUnit: z.number(), timeCodesPerSecond: z.number(), startTimeCode: z.number(), endTimeCode: z.number(), defaultPrim: z.string().nullable() }).strict(),
  members: z.record(z.string(), MemberS),
}).strict();

/** One reopened package: stage metadata, and per member its geometry and sampled transforms (USD units, Y up). */
export type Readback = z.infer<typeof ReadbackS>;

export function parseReadback(raw: unknown): { ok: true; readback: Readback } | { ok: false; message: string } {
  const r = ReadbackS.safeParse(raw);
  if (!r.success) return { ok: false, message: `the readback is malformed: ${r.error.issues[0]!.path.join(".")} ${r.error.issues[0]!.message}` };
  return { ok: true, readback: r.data };
}

/** The frames and joints read back for a plan: every frame (or an even spread plus the last), every exported joint. */
export function readbackQuery(plan: ExportPlan): ReadbackQuery {
  const n = plan.data.frames;
  const frames = n <= READBACK_MAX_FRAMES
    ? Array.from({ length: n }, (_, i) => i)
    : [...new Set(Array.from({ length: READBACK_MAX_FRAMES }, (_, i) => Math.round((i * (n - 1)) / (READBACK_MAX_FRAMES - 1))))];
  const members: Record<string, string[]> = {};
  for (const m of plan.data.members) members[m.key] = m.kind === "model" && m.joints ? [...m.joints.names] : [];
  return { frames, members };
}

/** The stage exports in Blender axes and the target reads Y up: the member root carries this turn after its pose. */
const Z_UP_TO_Y_UP: Quat = qaxis([1, 0, 0], -Math.PI / 2);
const toB = (v: Vec3): Vec3 => [v[0], -v[2], v[1]];

type Expected = {
  key: string; id: string; kind: "model" | "text";
  triangles: number | null; rigged: boolean;
  /** Rest geometry in the member root's own frame (Blender axes), metres; null when only the height is known. */
  bounds: { min: Vec3; max: Vec3 } | null; heightM: number;
  frames: { pos: Vec3; rot: Quat; shown: boolean; joints: Record<string, Vec3> }[];
};

function expected(input: Snapshot, plan: ExportPlan, q: ReadbackQuery): Expected[] {
  return plan.data.members.map((m) => {
    const b = plan.baked.members[m.id]!;
    const prof = m.kind === "model" ? profileOf(input, m.id) : null;
    const rig = m.kind === "model" && m.joints ? rigOf(input, m.id) : null;
    let bounds: Expected["bounds"] = null;
    if (prof) {
      const lo = toB(scale(prof.bounds.min, b.scale)), hi = toB(scale(prof.bounds.max, b.scale));
      bounds = { min: [Math.min(lo[0], hi[0]), Math.min(lo[1], hi[1]), Math.min(lo[2], hi[2])], max: [Math.max(lo[0], hi[0]), Math.max(lo[1], hi[1]), Math.max(lo[2], hi[2])] };
    }
    const names = q.members[m.key] ?? [];
    const frames = q.frames.map((k) => {
      const world = b.world[k]!, joints: Record<string, Vec3> = {};
      if (rig && prof && b.jointLocal && m.kind === "model" && m.joints) {
        const g = jointGlobals(rig, b.jointLocal[k]!);
        m.joints.names.forEach((n, j) => { if (names.includes(n)) joints[n] = poseApply(world, scale(poseApply(prof.modelToMember, g[j]!.pos), b.scale)); });
      }
      return { pos: world.positionM, rot: qmul(world.rotation, Z_UP_TO_Y_UP), shown: b.shown[k]!, joints };
    });
    return { key: m.key, id: m.id, kind: m.kind, triangles: prof?.triangles ?? null, rigged: !!rig, bounds, heightM: m.kind === "text" ? m.heightM : 0, frames };
  });
}

/** What a correct package reads back as for this plan (metres per unit 1). For tests of the export flow. */
export function expectedReadback(input: Snapshot, plan: ExportPlan, q: ReadbackQuery = readbackQuery(plan)): Readback {
  const members: Readback["members"] = {};
  for (const e of expected(input, plan, q)) {
    const bounds = e.bounds ?? { min: [0, 0, 0] as Vec3, max: [0, 0, e.heightM] as Vec3 };
    members[e.key] = {
      meshes: 1, faces: e.triangles ?? 1, boundMeshes: e.rigged ? 1 : 0, bounds: { min: [...bounds.min], max: [...bounds.max] },
      frames: Object.fromEntries(e.frames.map((f, i) => [String(q.frames[i]), { pos: [...f.pos], rot: [...f.rot], scale: f.shown ? 1 : HIDDEN_SCALE, joints: Object.fromEntries(Object.entries(f.joints).map(([n, p]) => [n, [...p]])) }])),
    } as Readback["members"][string];
  }
  return { meta: { upAxis: "Y", metersPerUnit: 1, timeCodesPerSecond: plan.data.fps, startTimeCode: 0, endTimeCode: plan.data.frames - 1, defaultPrim: "/root" }, members };
}

/**
 * Every way the reopened package differs from its bake, as plain sentences; empty when it matches. Checks the stage
 * metadata (Y up, metres, 24 fps, first and last time code), that every planned member is there with its geometry
 * (faces, rest bounds or text height, skinned meshes bound to the skeleton), and at every queried frame the root
 * position, rotation and visibility scale and the world position of every exported joint.
 */
export function verifyReadback(input: Snapshot, plan: ExportPlan, q: ReadbackQuery, raw: unknown): string[] {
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
  const name = (id: string) => input.scene.members[id]?.name ?? id;
  for (const e of expected(input, plan, q)) {
    const got = members[e.key];
    if (!got) { out.push(`${name(e.id)} is not in the package`); continue; }
    if (got.meshes < 1 || got.faces < 1) out.push(`${name(e.id)} has no geometry in the package`);
    if (e.triangles !== null && got.faces !== e.triangles) out.push(`${name(e.id)} has ${got.faces} faces in the package, not its ${e.triangles} triangles`);
    if (e.rigged && got.boundMeshes < 1) out.push(`${name(e.id)} has no mesh bound to its skeleton`);
    if (!got.bounds) out.push(`${name(e.id)} has no measurable geometry`);
    else if (e.bounds) {
      const h = Math.max(e.bounds.max[2] - e.bounds.min[2], 1e-9), off = Math.max(...[0, 1, 2].flatMap((a) => [Math.abs(got.bounds!.min[a]! - e.bounds!.min[a]!), Math.abs(got.bounds!.max[a]! - e.bounds!.max[a]!)]));
      if (off > T.boundsOfHeight * h) out.push(`${name(e.id)} is ${(off * 1000).toFixed(2)} mm off its authored size and placement in the package`);
    } else if (Math.abs(got.bounds.max[2] - got.bounds.min[2] - e.heightM) > T.boundsOfHeight * e.heightM) out.push(`${name(e.id)} is ${((got.bounds.max[2] - got.bounds.min[2]) * 1000).toFixed(2)} mm tall in the package, not ${(e.heightM * 1000).toFixed(2)} mm`);
    let rootErr = 0, rotErr = 0, jointErr = 0, scaleBad = 0, missing = 0;
    e.frames.forEach((f, i) => {
      const s = got.frames[String(q.frames[i])];
      if (!s) { missing++; return; }
      if (Math.abs(s.scale - (f.shown ? 1 : HIDDEN_SCALE)) > (f.shown ? T.scale : T.scale * HIDDEN_SCALE)) scaleBad++;
      if (!f.shown) return;
      rootErr = Math.max(rootErr, dist(s.pos, f.pos));
      rotErr = Math.max(rotErr, (qangle(s.rot, f.rot) * 180) / Math.PI);
      for (const [n, p] of Object.entries(f.joints)) {
        const j = s.joints[n];
        if (!j) missing++; else jointErr = Math.max(jointErr, dist(j, p));
      }
    });
    if (missing) out.push(`${missing} frames or joints of ${name(e.id)} are missing from the readback`);
    if (scaleBad) out.push(`${name(e.id)} is shown or hidden at the wrong time on ${scaleBad} frames`);
    if (rootErr > T.rootM) out.push(`${name(e.id)} is ${(rootErr * 1000).toFixed(3)} mm from where the stage puts it`);
    if (rotErr > T.rotationDeg) out.push(`${name(e.id)} is turned ${rotErr.toFixed(2)} degrees from how the stage turns it`);
    if (jointErr > T.jointM) out.push(`a joint of ${name(e.id)} is ${(jointErr * 1000).toFixed(3)} mm from where the stage puts it`);
  }
  for (const key of Object.keys(members)) if (!plan.data.members.some((m) => m.key === key)) out.push(`the readback has a member the plan does not: ${key}`);
  return out;
}
