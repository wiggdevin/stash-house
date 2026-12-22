// Turns a baked scene into the data-only input of the fixed Blender script. Pure: no files, no processes.
// Blender axes are Z up with the viewer at -Y; the card frame is Y up with the viewer at +Z. C maps card to Blender.
import { bake, clipSamplesOf, jointGlobals, profileOf, rigOf, timelineOf, type Baked } from "../evaluate.ts";
import { checkMotion, checkProfile } from "../assets.ts";
import { inspectGlb, rewriteForExport, scaleFloor } from "../glb/index.ts";
import { hashJson, sha256 } from "../hash.ts";
import { dist, mfromPose, mfromTRS, minvert, mmul } from "../math.ts";
import { globals } from "../rig.ts";
import type { AssetProfile, Id, Pose, Quat, Snapshot, Vec3 } from "../types.ts";

export const EXPORT_DATA_VERSION = 1;
/** Scale used for a member that is not shown. Never zero and never hidden: both break the target player. */
export const HIDDEN_SCALE = 0.001;
/**
 * The smallest joint scale a package can animate. OpenUSD cannot split a transform whose scales multiply to under
 * 1e-10, and one such joint makes Blender's exporter drop the whole skeleton's motion.
 */
export const MIN_JOINT_SCALE = 5e-4;
/** A joint may be kept at MIN_JOINT_SCALE only if no drawn point can move further than this part of the model's height. */
export const FLOOR_REACH_OF_HEIGHT = 5e-4;

/** Card (Y up, viewer at +Z) to Blender (Z up, viewer at -Y): (x, y, z) -> (x, -z, y). Column-major. */
const C: readonly number[] = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1];
const C_INV: readonly number[] = minvert(C)!;
const toB = (v: Vec3): Vec3 => [v[0], -v[2], v[1]];
/** Quaternion xyzw in card axes -> wxyz in Blender axes. */
const quatToB = (q: Quat): [number, number, number, number] => [q[3], q[0], -q[2], q[1]];
const conj = (m: readonly number[]): number[] => mmul(C, mmul(m, C_INV));
/** Column-major to row-major (mathutils.Matrix takes rows), rounded to keep the file small. */
const rows = (m: readonly number[]): number[] => {
  const r: number[] = [];
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) r.push(round(m[j * 4 + i]!));
  return r;
};
const round = (x: number): number => Math.round(x * 1e9) / 1e9 || 0;

export type ExportMemberData =
  | {
      key: string; id: Id; name: string; kind: "model"; glb: string; fit: number[]; mover: number[][];
      /** The node's own scale for every node not scaled 1, by export node name: every skeleton is posed at its node rest. */
      nodeScales: Record<string, number[]>;
      /**
       * Present for calibrated rigs: joint node names, rest heads in Blender import space, per-frame deltas. minScale:
       * the bones keyed at no less than this scale (joints that hide a part by shrinking it).
       */
      joints?: { names: string[]; restHeads: Vec3[]; delta: number[][][]; tolerance: number; minScale: Record<string, number> };
    }
  | { key: string; id: Id; name: string; kind: "text"; text: string; color: [number, number, number]; heightM: number; mover: number[][] };

export type ExportData = {
  version: typeof EXPORT_DATA_VERSION;
  revision: string;
  fps: number;
  frames: number;
  maxTexturePx: number;
  members: ExportMemberData[];
};

export type ExportPlan = {
  data: ExportData;
  /** GLB files to place next to the data, by file name. */
  files: Record<string, Uint8Array>;
  /** Members left out of the package on purpose (nothing in them, or a flat picture), with a plain reason. */
  omitted: { id: Id; reason: string }[];
  /** Export key (USD prim name) of each exported member. */
  keys: Record<Id, string>;
  /** Per member, rig joints whose hidden part the package may show as a speck at the joint (see MIN_JOINT_SCALE). */
  specks: Record<Id, number[]>;
  baked: Baked;
};

const srgbToLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
function hexColor(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [srgbToLinear(((n >> 16) & 255) / 255), srgbToLinear(((n >> 8) & 255) / 255), srgbToLinear((n & 255) / 255)];
}

function moverFrames(world: readonly Pose[], shown: readonly boolean[]): number[][] {
  return world.map((p, k) => [...toB(p.positionM), ...quatToB(p.rotation), shown[k] ? 1 : HIDDEN_SCALE].map(round));
}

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
export function planExport(input: Snapshot, assets: Readonly<Record<string, Uint8Array>>, opts: { maxTexturePx?: number } = {}): PlanResult {
  // Every clip move in a shot that plays must have samples that drive the member's skeleton. The evaluator keeps the
  // rest pose when they are missing (a preview can show that); a package would freeze the figure silently, so it stops.
  for (const tb of timelineOf(input).beats) {
    for (const [id, track] of Object.entries(tb.beat?.tracks ?? {})) {
      const m = input.scene.members[id];
      if (!m) continue;
      for (const mv of track.moves ?? []) {
        if (mv.kind !== "clip") continue;
        const cs = clipSamplesOf(input, id, mv.clipId), rig = rigOf(input, id);
        const drives = !!cs && !!rig && cs.frames > 0 && cs.joints.some((cj) => rig.joints.some((j) => j.name === cj.joint) && (cj.rotation?.length || cj.translation?.length));
        if (!drives) return { ok: false, reason: "missing-motion", message: `${m.name} plays the clip "${mv.clipId}" in "${tb.title}", but its motion was not supplied or cannot drive the skeleton; check the model again before exporting.` };
      }
    }
  }
  const baked = bake(input);
  const data: ExportData = { version: EXPORT_DATA_VERSION, revision: input.revision, fps: baked.fps, frames: baked.times.length, maxTexturePx: opts.maxTexturePx ?? 1024, members: [] };
  const files: Record<string, Uint8Array> = {};
  const omitted: ExportPlan["omitted"] = [];
  const keys: Record<Id, string> = {};
  const specks: ExportPlan["specks"] = {};
  const ids = Object.keys(input.scene.members).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let failure: PlanFailure | null = null;
  const intake = new Map<string, boolean | string>();
  /**
   * Does reading the bytes again give the profile and motion the snapshot evaluates? Once per digest. A file the
   * export's own limits refuse gives the reason instead (intake may have read it with larger limits).
   */
  const sameAsIntake = (digest: string, bytes: Uint8Array, prof: AssetProfile): boolean | string => {
    if (!intake.has(digest)) {
      const r = inspectGlb(bytes);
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
      intake.set(digest, same);
    }
    return intake.get(digest)!;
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
    if (prof.digest !== want || sha256(bytes) !== want) return fail("asset-mismatch", `The file given for ${m.name} is not the model the stage uses; export stopped.`);
    const same = sameAsIntake(want, bytes, prof);
    if (typeof same === "string") return fail("asset-mismatch", `The export cannot read the model for ${m.name} (${same}); it may have been checked with larger limits than the export reads models with. Reduce the model and check it again before exporting.`);
    if (!same) return fail("asset-mismatch", `The checked description of ${m.name} (its size, shape, skeleton or clips) does not match its file; check the model again before exporting.`);
    const rw = rewriteForExport(bytes, key);
    if (!rw.ok) return fail("error", `The model for ${m.name} cannot be used: ${rw.errors[0]}`);
    const file = `${key}.glb`;
    files[file] = rw.glb.bytes;
    // import space = C * model space; member space = s * modelToMember * model space.
    const fit = conj(mmul(mfromTRS([0, 0, 0], [0, 0, 0, 1], [b.scale, b.scale, b.scale]), mfromPose(prof.modelToMember)));
    const out: ExportMemberData = { key, id, name: m.name, kind: "model", glb: file, fit: rows(fit), mover, nodeScales: Object.fromEntries(Object.entries(rw.glb.nodeScales).map(([n, v]) => [n, v.map(round)])) };
    const rig = rigOf(input, id);
    if (rig && b.jointLocal) {
      if (rw.glb.jointNodes.length !== rig.joints.length) return fail("asset-mismatch", `The skeleton of ${m.name} does not match its checked profile; export stopped.`);
      // A joint's scale never changes, so it cancels out of every delta; left out, a joint shrunk to nothing still inverts.
      const rest = globals(rig.joints).map((g) => mfromTRS(g.pos, g.rot, [1, 1, 1]));
      const restInv = rest.map((r) => minvert(r)!);
      // Every joint must keep a scale Blender can write (even a standing figure's pose is not its rest), which is right
      // only for a joint that hides its part.
      const travel = rig.joints.map((r, j) => Math.max(...b.jointLocal!.map((locals) => dist(locals[j]!.positionM, r.restLocal.positionM))));
      const small = scaleFloor(bytes, MIN_JOINT_SCALE, travel);
      if (!small || (small.nodes.length && small.reach > FLOOR_REACH_OF_HEIGHT * prof.nativeHeight)) return fail("error", `${m.name} has a visible part on a joint scaled to almost nothing, and an AR file cannot carry that joint's motion. Apply the joint's scale in the model and check it again before exporting.`);
      specks[id] = small.parts;
      out.joints = {
        minScale: Object.fromEntries(small.nodes.map((n) => [rw.glb.nodeNames[n]!, MIN_JOINT_SCALE])),
        names: rw.glb.jointNodes,
        restHeads: rest.map((r) => toB([r[12]!, r[13]!, r[14]!]).map(round) as unknown as Vec3),
        delta: b.jointLocal.map((locals) => jointGlobals(rig, locals).map((g, j) => rows(conj(mmul(mfromTRS(g.pos, g.rot, [1, 1, 1]), restInv[j]!))))),
        tolerance: 1e-4 * prof.nativeHeight,
      };
    }
    keys[id] = key;
    data.members.push(out);
  });
  if (failure) return failure;
  if (!data.members.length) return { ok: false, reason: "empty", message: "Nothing on the stage can go into the AR file yet." };
  return { ok: true, plan: { data, files, omitted, keys, specks, baked } };
}
