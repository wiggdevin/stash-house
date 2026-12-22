// Skinned models that are not two-legged figures, generated in code: a four-legged animal with a running clip (and the
// same animal with only a clip that never moves), and a machine with an odd hierarchy (two root joints, and a node that
// is not a joint between two joints). All synthetic.
import { inspectGlb } from "../../src/glb/index.ts";
import { minvert, mfromTRS, mmul, qaxis, qconj, qrot, scale, sub, type Mat4 } from "../../src/math.ts";
import type { AssetMotion, AssetProfile, Beat, Member, Quat, SceneV1, ShotInput, Snapshot, Vec3 } from "../../src/types.ts";
import { build, MAKE_ID } from "./build.ts";
import { addBoxMesh, GlbBuilder, type Box, type Json } from "./glb-writer.ts";
import { pose } from "./proof.ts";

/** A joint at a rest position (model space, no rest turns). `via`: a node that is not a joint between it and its parent. */
export type SkJoint = { name: string; parent: string | null; pos: Vec3; via?: { name: string; pos: Vec3 } };
/** A channel on a node by name: a joint, or a `via` node. Values are node-local, as glTF stores them. */
export type SkChannel = { node: string; path: "rotation" | "translation" | "scale" | "weights"; times: number[]; values: number[]; interpolation?: "LINEAR" | "STEP" | "CUBICSPLINE" };
export type SkClip = { name: string; channels: SkChannel[] };

/** A skinned model from a joint list: one box per entry of `boxes`, weighted fully to its joint, all under "Armature". */
/** A box weighted fully to the joint of this name. */
export type SkBox = Omit<Box, "joint"> & { joint: string };
export const box = (joint: string, min: Vec3, max: Vec3): SkBox => ({ joint, min, max });

/**
 * Rest choices beyond plain positions, all optional. `armature`: the "Armature" node's scale and turn (joint positions
 * stay where `pos` says in model space; translations are written in the armature's units). `rest`: a joint's own rest
 * turn and scale. `viaScale`: a `via` node's scale. `exactBind`: bind matrices are the inverse of each joint's world at
 * rest (scale and turn included), as exporters write them; otherwise they undo only the position, as before.
 */
export type SkRest = { armature?: { scale: number; rotation?: Quat }; rest?: Record<string, { rotation?: Quat; scale?: Vec3 }>; viaScale?: Record<string, Vec3>; exactBind?: boolean };
/** Inverse of an affine matrix with tiny but nonzero scales (columns normalized first). */
function invAffine(m: readonly number[]): Mat4 {
  const l = [0, 4, 8].map((i) => Math.hypot(m[i]!, m[i + 1]!, m[i + 2]!));
  const inv = minvert(m.map((x, i) => (i < 12 ? x / l[i >> 2]! : x)))!;
  return inv.map((x, i) => (i % 4 < 3 ? x / l[i % 4]! : x)) as Mat4;
}
export function makeSkeletonGlb(joints: readonly SkJoint[], boxes: readonly SkBox[], clips: readonly SkClip[], color: [number, number, number], opts: SkRest = {}): Uint8Array {
  const g = new GlbBuilder();
  const mat = g.material({ pbrMetallicRoughness: { baseColorFactor: [...color, 1], metallicFactor: 0, roughnessFactor: 0.8 } });
  const at = new Map(joints.map((j) => [j.name, j]));
  const nodeOf = new Map<string, number>();
  const translation = new Map<string, Vec3>();
  for (const j of joints) {
    const base = j.via ? j.via.pos : j.parent === null ? ([0, 0, 0] as Vec3) : at.get(j.parent)!.pos;
    translation.set(j.name, sub(j.pos, base));
    if (j.via) translation.set(j.via.name, sub(j.via.pos, j.parent === null ? [0, 0, 0] : at.get(j.parent)!.pos));
  }
  // In the armature's units: translations are turned back and divided by its scale.
  const a = opts.armature, aq = a?.rotation ?? ([0, 0, 0, 1] as Quat), as = a?.scale ?? 1;
  const inArm = (v: Vec3): Vec3 => (a ? scale(qrot(qconj(aq), v), 1 / as) : v);
  for (const j of joints) {
    const r = opts.rest?.[j.name], vs = j.via ? opts.viaScale?.[j.via.name] : undefined;
    nodeOf.set(j.name, g.node({ name: j.name, translation: [...inArm(translation.get(j.name)!)], ...(r?.rotation ? { rotation: [...r.rotation] } : {}), ...(r?.scale ? { scale: [...r.scale] } : {}) }));
    if (j.via) nodeOf.set(j.via.name, g.node({ name: j.via.name, translation: [...inArm(translation.get(j.via.name)!)], ...(vs ? { scale: [...vs] } : {}) }));
  }
  const nodes = g.json.nodes as Json[];
  const addChild = (parent: number, child: number) => { const p = nodes[parent]!; p.children = [...((p.children as number[] | undefined) ?? []), child]; };
  const roots: number[] = [];
  for (const j of joints) {
    const n = nodeOf.get(j.name)!;
    const up = j.via ? nodeOf.get(j.via.name)! : null;
    if (up !== null) addChild(up, n);
    const top = up ?? n;
    if (j.parent === null) roots.push(top);
    else addChild(nodeOf.get(j.parent)!, top);
  }
  const index = new Map(joints.map((j, k) => [j.name, k]));
  const mesh = addBoxMesh(g, boxes.map((b) => ({ ...b, joint: index.get(b.joint)! })), mat, true);
  const ibm: number[] = [];
  if (opts.exactBind) {
    // Each joint's world at rest, composed node by node as glTF does.
    const worldOf = new Map<string, Mat4>();
    const localOf = (name: string): Mat4 => {
      const nd = nodes[nodeOf.get(name)!]!;
      return mfromTRS(nd.translation as Vec3, (nd.rotation as Quat | undefined) ?? [0, 0, 0, 1], (nd.scale as Vec3 | undefined) ?? [1, 1, 1]);
    };
    const arm = mfromTRS([0, 0, 0], aq, [as, as, as]);
    for (const j of joints) {
      const up = j.parent === null ? arm : worldOf.get(j.parent)!;
      const above = j.via ? mmul(up, localOf(j.via.name)) : up;
      worldOf.set(j.name, mmul(above, localOf(j.name)));
    }
    for (const j of joints) ibm.push(...invAffine(worldOf.get(j.name)!));
  } else for (const j of joints) ibm.push(...(minvert(mfromTRS(j.pos, [0, 0, 0, 1])) as Mat4));
  g.json.skins = [{ joints: joints.map((j) => nodeOf.get(j.name)!), inverseBindMatrices: g.accessor(new Float32Array(ibm), "MAT4") }];
  g.node({ name: "Armature", children: roots, ...(a ? { scale: [as, as, as], ...(a.rotation ? { rotation: [...aq] } : {}) } : {}) }, true);
  g.node({ name: "Body", mesh, skin: 0 }, true);
  for (const clip of clips) {
    const samplers: Json[] = [], channels: Json[] = [];
    for (const ch of clip.channels) {
      const input = g.accessor(new Float32Array(ch.times), "SCALAR", { min: [Math.min(...ch.times)], max: [Math.max(...ch.times)] });
      const output = g.accessor(new Float32Array(ch.values), ch.path === "rotation" ? "VEC4" : ch.path === "weights" ? "SCALAR" : "VEC3");
      samplers.push({ input, output, interpolation: ch.interpolation ?? "LINEAR" });
      channels.push({ sampler: samplers.length - 1, target: { node: nodeOf.get(ch.node)!, path: ch.path } });
    }
    ((g.json.animations ??= []) as Json[]).push({ name: clip.name, samplers, channels });
  }
  return g.build();
}

// ---- The animal --------------------------------------------------------------------------------------------------

const LEGS = [["front_l", 0.15, 0.3], ["front_r", -0.15, 0.3], ["back_l", 0.15, -0.3], ["back_r", -0.15, -0.3]] as const;
/**
 * Four legs straight from the body, so nothing splits into two legs and a spine like hips: the shape fallback finds no
 * hips and the names are no figure's. A root joint on the floor carries the body.
 */
export const ANIMAL_JOINTS: SkJoint[] = [
  { name: "root", parent: null, pos: [0, 0, 0] },
  { name: "body", parent: "root", pos: [0, 0.6, 0] },
  { name: "neck", parent: "body", pos: [0, 0.7, 0.35] },
  { name: "head", parent: "neck", pos: [0, 0.85, 0.5] },
  { name: "tail", parent: "body", pos: [0, 0.65, -0.35] },
  ...LEGS.flatMap(([leg, x, z]) => [
    { name: `${leg}_top`, parent: "body", pos: [x, 0.55, z] as Vec3 },
    { name: `${leg}_knee`, parent: `${leg}_top`, pos: [x, 0.3, z] as Vec3 },
    { name: `${leg}_paw`, parent: `${leg}_knee`, pos: [x, 0.05, z] as Vec3 },
  ]),
];
export const ANIMAL_BOXES: SkBox[] = [
  box("body", [-0.2, 0.5, -0.4], [0.2, 0.75, 0.4]),
  box("neck", [-0.06, 0.65, 0.3], [0.06, 0.85, 0.45]),
  box("head", [-0.1, 0.78, 0.45], [0.1, 0.95, 0.7]),
  box("tail", [-0.03, 0.6, -0.6], [0.03, 0.68, -0.35]),
  ...LEGS.flatMap(([leg, x, z]) => [
    box(`${leg}_top`, [x - 0.05, 0.3, z - 0.05], [x + 0.05, 0.55, z + 0.05]),
    box(`${leg}_knee`, [x - 0.04, 0.05, z - 0.04], [x + 0.04, 0.3, z + 0.04]),
    box(`${leg}_paw`, [x - 0.05, 0, z - 0.03], [x + 0.05, 0.05, z + 0.08]),
  ]),
];

const deg = (d: number) => (d * Math.PI) / 180;
const swing = (d: number): Quat => qaxis([1, 0, 0], deg(d));
export const RUN_S = 0.5;
export const RUN_SWING_DEG = 30;
const RUN_T = [0, 0.125, 0.25, 0.375, 0.5];
const RUN_PHASE = [0, 1, 0, -1, 0];
/**
 * 0.5 s and loops: the legs swing ±30° in diagonal pairs, the body bobs 3 cm, and the root travels 0.5 forward (root
 * motion the stage must take out). Its first and last poses match apart from that travel.
 */
export const RUN: SkClip = {
  name: "run",
  channels: [
    ...LEGS.map(([leg]) => ({ node: `${leg}_top`, path: "rotation" as const, times: RUN_T, values: RUN_PHASE.flatMap((p) => [...swing((leg === "front_l" || leg === "back_r" ? 1 : -1) * RUN_SWING_DEG * p)]) })),
    { node: "body", path: "translation", times: RUN_T, values: [0, 0.6, 0, 0, 0.63, 0, 0, 0.6, 0, 0, 0.63, 0, 0, 0.6, 0] },
    { node: "root", path: "translation", times: [0, RUN_S], values: [0, 0, 0, 0, 0, 0.5] },
  ],
};
/** Two keys a second apart that hold the same bent-leg pose: it never changes the pose. */
export const STAND: SkClip = {
  name: "stand",
  channels: LEGS.map(([leg]) => ({ node: `${leg}_top`, path: "rotation" as const, times: [0, 1], values: [...swing(10), ...swing(10)] })),
};

export const makeAnimalGlb = (clips: readonly SkClip[] = [RUN]) => makeSkeletonGlb(ANIMAL_JOINTS, ANIMAL_BOXES, clips, [0.7, 0.5, 0.3]);

// ---- The machine with an odd hierarchy -----------------------------------------------------------------------------

/**
 * Two root joints: an arm (base, lower, upper, claw) with a node that is not a joint ("Pivot") between "lower" and
 * "upper", and a separate flag pole (pole, flag) beside it. Nothing about it is a figure.
 */
export const MACHINE_JOINTS: SkJoint[] = [
  { name: "base", parent: null, pos: [0, 0.05, 0] },
  { name: "lower", parent: "base", pos: [0, 0.2, 0] },
  { name: "upper", parent: "lower", pos: [0, 0.6, 0], via: { name: "Pivot", pos: [0, 0.4, 0] } },
  { name: "claw", parent: "upper", pos: [0, 0.9, 0.1] },
  { name: "pole", parent: null, pos: [0.4, 0, 0] },
  { name: "flag", parent: "pole", pos: [0.4, 0.5, 0] },
];
export const MACHINE_BOXES: SkBox[] = [
  box("base", [-0.15, 0, -0.15], [0.15, 0.1, 0.15]),
  box("lower", [-0.04, 0.1, -0.04], [0.04, 0.6, 0.04]),
  box("upper", [-0.03, 0.6, -0.03], [0.03, 0.9, 0.03]),
  box("claw", [-0.05, 0.85, 0.05], [0.05, 0.95, 0.15]),
  box("pole", [0.38, 0, -0.02], [0.42, 0.5, 0.02]),
  box("flag", [0.42, 0.4, -0.01], [0.6, 0.55, 0.01]),
];
/** 1 s, does not loop: joints on both sides of the Pivot bend, and the flag turns. */
export const SWING: SkClip = {
  name: "swing",
  channels: [
    { node: "lower", path: "rotation", times: [0, 0.5, 1], values: [...swing(0), ...swing(25), ...swing(40)] },
    { node: "upper", path: "rotation", times: [0, 1], values: [...swing(0), ...swing(-50)] },
    { node: "flag", path: "rotation", times: [0, 1], values: [...qaxis([0, 1, 0], 0), ...qaxis([0, 1, 0], deg(90))] },
  ],
};
/** Moves the Pivot, which is not a joint: refused. */
export const TILT: SkClip = { name: "tilt", channels: [{ node: "Pivot", path: "rotation", times: [0, 1], values: [...swing(0), ...swing(20)] }] };

export const makeMachineGlb = (clips: readonly SkClip[] = [SWING, TILT]) => makeSkeletonGlb(MACHINE_JOINTS, MACHINE_BOXES, clips, [0.5, 0.55, 0.6]);

// ---- Loading and staging -------------------------------------------------------------------------------------------

export type Loaded = { bytes: Uint8Array; profile: AssetProfile; motion: AssetMotion };
export function load(bytes: Uint8Array): Loaded {
  const r = inspectGlb(bytes);
  if (!r.ok) throw new Error(r.errors.join("; "));
  return { bytes, profile: r.profile, motion: r.motion };
}

export type Staged = { model: Loaded; clip?: string; walk?: boolean; travel?: Vec3; yawDeg?: number; heightM?: number; at?: Vec3 };
/** One shot of `durationS` seconds; each model plays its clip (if any) for the whole shot and travels to `travel`. */
export function stageOf(models: Record<string, Staged>, durationS = 2): { input: Snapshot; bytes: Record<string, Uint8Array>; scene: SceneV1; shots: ShotInput[]; assets: Record<string, AssetProfile>; motion: Record<string, AssetMotion> } {
  const members: Record<string, Member> = {};
  const tracks: Record<string, Beat["tracks"][string]> = {};
  for (const [id, s] of Object.entries(models)) {
    const at = s.at ?? [0, 0, 0];
    members[id] = { name: id, role: "character", source: { kind: "model", asset: { itemId: `item-${id}`, digest: s.model.profile.digest } }, heightM: s.heightM ?? 0.05, initial: pose(at, s.yawDeg ?? 0), shown: true };
    const moves: NonNullable<Beat["tracks"][string]["moves"]>[number][] = [];
    if (s.clip) moves.push({ from: 0, to: 1, kind: "clip", clipId: s.clip });
    if (s.walk) moves.push({ from: 0, to: 1, kind: "walk" });
    tracks[id] = { ...(moves.length ? { moves } : {}), ...(s.travel ? { poses: [{ at: 1, ...pose(s.travel, s.yawDeg ?? 0) }] } : {}) };
  }
  const scene: SceneV1 = {
    version: 1, storyboardMakeId: MAKE_ID(7), card: { widthM: 0.127, heightM: 0.178 },
    viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
    members, beats: { "shot-run": { needs: [], tracks, holds: [] } },
  };
  const shots: ShotInput[] = [{ id: "shot-run", title: "It runs", caption: "It runs across the card.", durationS, transition: "cut" }];
  const all = Object.values(models).map((m) => m.model);
  const assets = Object.fromEntries(all.map((m) => [m.profile.digest, m.profile]));
  const motion = Object.fromEntries(all.filter((m) => m.motion.clips.length).map((m) => [m.profile.digest, m.motion]));
  return { input: build({ scene, shots, assets, motion }), bytes: Object.fromEntries(all.map((m) => [m.profile.digest, m.bytes])), scene, shots, assets, motion };
}
