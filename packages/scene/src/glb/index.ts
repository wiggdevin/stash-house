// Self-contained GLB validation and asset profiling. Bytes in, plain results out; input is treated as hostile.
// Everything is bounded before it is read: file size, JSON size, counts, buffer ranges, decoded texture pixels.
import { ASSET_CAPS, clipFrameCount } from "../assets.ts";
import { normNumber, sha256 } from "../hash.ts";
import { add, cross, dist, dot, len, mdecompose, minvert, mmul, mfromTRS, mpoint, M_IDENTITY, qangle, qmul, qnorm, slerp, sub, type Mat4 } from "../math.ts";
import { detectRig, globals, topoOrder, type SkeletonInput } from "../rig.ts";
import { CLIP_LOOP_TOLERANCE, judgeSkeletonClip } from "../skeleton.ts";
import { tickOf } from "../timeline.ts";
import type { AssetMotion, AssetProfile, ClipJoint, ClipSamples, ClipSteps, Joint, Quat, RefusedClip, Vec3 } from "../types.ts";

export type GlbLimits = {
  maxBytes: number;
  maxJsonBytes: number;
  /** Deepest nesting of arrays and objects in the description. */
  maxJsonDepth: number;
  maxNodes: number;
  maxMeshes: number;
  maxAccessors: number;
  maxVertices: number;
  maxTriangles: number;
  maxJoints: number;
  maxImages: number;
  maxTextureEdge: number;
  maxTexturePixels: number;
  maxAnimationKeys: number;
  /** Joint samples kept across all clips (one joint at one 24 fps frame counts one). Clips beyond it are skipped. */
  maxClipSamples: number;
  maxAnimations: number;
  /** Channels across all animations. */
  maxAnimationChannels: number;
  maxSkins: number;
  /** Numbers decoded from accessors across one read of the file (an accessor without a buffer view decodes as zeros). */
  maxDecodedValues: number;
};
export const DEFAULT_GLB_LIMITS: GlbLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxJsonBytes: 4 * 1024 * 1024,
  maxJsonDepth: 64,
  maxNodes: 4096,
  maxMeshes: 512,
  maxAccessors: 16384,
  maxVertices: 1_000_000,
  maxTriangles: ASSET_CAPS.triangles,
  maxJoints: 256,
  maxImages: 64,
  maxTextureEdge: 8192,
  maxTexturePixels: 64 * 1024 * 1024,
  maxAnimationKeys: 2_000_000,
  maxClipSamples: ASSET_CAPS.clipSamples,
  maxAnimations: ASSET_CAPS.clips,
  maxAnimationChannels: 50_000,
  maxSkins: 64,
  maxDecodedValues: 64 * 1024 * 1024,
};
/** The limits for one read: the defaults with the caller's changes, never above what a stored profile may hold. */
const limitsOf = (limits: Partial<GlbLimits>): GlbLimits => {
  const l = { ...DEFAULT_GLB_LIMITS };
  // A limit that is missing or not a number keeps its default: compared with NaN, no size is ever too large.
  for (const k of Object.keys(l) as (keyof GlbLimits)[]) { const v = limits[k]; if (typeof v === "number" && !Number.isNaN(v)) l[k] = v; }
  return { ...l, maxTriangles: Math.min(l.maxTriangles, ASSET_CAPS.triangles), maxClipSamples: Math.min(l.maxClipSamples, ASSET_CAPS.clipSamples), maxJoints: Math.min(l.maxJoints, 256), maxAnimations: Math.min(l.maxAnimations, ASSET_CAPS.clips) };
};
/** Clips are sampled once at intake, at this rate. */
export const CLIP_FPS = 24;
/** A clip loops when its first and last poses match within these tolerances. */
export { CLIP_LOOP_TOLERANCE };
export const SUPPORTED_REQUIRED_EXTENSIONS: readonly string[] = ["KHR_materials_emissive_strength", "KHR_materials_unlit", "KHR_texture_transform"];
/** Extensions refused wherever they appear, listed or not: they change what the geometry is, which this reader cannot see. */
export const REFUSED_EXTENSIONS: Readonly<Record<string, string>> = {
  KHR_draco_mesh_compression: "compressed geometry (Draco)",
  EXT_meshopt_compression: "compressed geometry (meshopt)",
  KHR_meshopt_compression: "compressed geometry (meshopt)",
  EXT_mesh_gpu_instancing: "GPU instancing",
};
/**
 * The only extensions passed on to the export: the material and texture-transform ones Blender's importer reads, so an
 * accepted model keeps its look. Every other extension, and every `extras`, is left out of the file Blender opens.
 */
export const EXPORT_EXTENSIONS: readonly string[] = [
  "KHR_texture_transform", "KHR_mesh_quantization",
  "KHR_materials_emissive_strength", "KHR_materials_unlit", "KHR_materials_clearcoat", "KHR_materials_transmission",
  "KHR_materials_volume", "KHR_materials_specular", "KHR_materials_sheen", "KHR_materials_ior",
  "KHR_materials_pbrSpecularGlossiness", "KHR_materials_anisotropy", "KHR_materials_iridescence", "KHR_materials_dispersion",
];

export type GlbReport = {
  bytes: number;
  triangles: number;
  vertices: number;
  joints: number;
  textures: { width: number; height: number; mime: string }[];
  texturePixels: number;
  clips: { id: string; keys: number; durationS: number; usable: boolean }[];
  notes: string[];
};
export type GlbResult = { ok: true; profile: AssetProfile; report: GlbReport; motion: AssetMotion } | { ok: false; errors: string[] };

const COMPONENT_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COUNT: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

class Refusal extends Error {}
const refuse = (msg: string): never => { throw new Refusal(msg); };

type J = Record<string, unknown>;
const isObj = (v: unknown): v is J => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown, what: string): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : refuse(`${what} is not a list`));
/** Joint-weight sets (four influences each) read per shape: 32 influences, beyond what players skin with. */
const MAX_WEIGHT_SETS = 8;
/** The stepped keys a clip keeps (ClipJoint.steps): stored and evaluated beside its samples, so charged like them. */
const stepKeysOf = (joints: readonly ClipJoint[]): number => joints.reduce((n, j) => n + (j.steps?.rotation?.at.length ?? 0) + (j.steps?.translation?.at.length ?? 0) + (j.steps?.scale?.at.length ?? 0), 0);
/** Float slack on a joint weight: far below any weight that moves a point visibly, above rounding in a writer. */
const WEIGHT_SLACK = 1e-6;
/** A vertex's weights must add up to at least this: anything less says nothing about how it moves. */
const MIN_WEIGHT_SUM = 1e-4;

/**
 * Joint weights the stage skins with as the file says, and the exporter's importer keeps as it says. Weights that do
 * not add up to 1 are scaled to 1 by both (repaired). What glTF does not allow is refused, because the importer
 * changes it in its own way: a negative weight or one above 1 (clamped to 0 or 1), a joint listed twice with weight
 * (only the last kept), and a vertex weighted to no joint (given whole to its first joint).
 */
function checkWeights(J: readonly Float64Array[], W: readonly Float64Array[], count: number): void {
  const joints: number[] = [];
  for (let k = 0; k < count; k++) {
    let sum = 0;
    joints.length = 0;
    for (let s = 0; s < W.length; s++) for (let c = 0; c < 4; c++) {
      const w = W[s]![k * 4 + c]!, j = J[s]![k * 4 + c]!;
      if (w < -WEIGHT_SLACK) refuse("a vertex has a negative joint weight, which glTF does not allow");
      if (w > 1 + WEIGHT_SLACK) refuse("a vertex has a joint weight above 1, which glTF does not allow");
      if (w <= 0) continue;
      if (joints.includes(j)) refuse("a vertex is weighted to the same joint twice, which glTF does not allow");
      joints.push(j);
      sum += w;
    }
    if (sum < MIN_WEIGHT_SUM) refuse("a vertex of a skinned mesh is weighted to no joint, so nothing says how it moves");
  }
}
const idx = (v: unknown, n: number, what: string): number => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < n ? (v as number) : refuse(`${what} points at something that does not exist`));
const uint = (v: unknown, what: string, dflt?: number): number => {
  if (v === undefined && dflt !== undefined) return dflt;
  return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 0x7fffffff ? (v as number) : refuse(`${what} is not a valid number`);
};
const finiteList = (v: unknown, n: number, what: string): number[] => {
  const a = arr(v, what);
  if (a.length !== n || !a.every((x) => typeof x === "number" && Number.isFinite(x))) refuse(`${what} is not ${n} finite numbers`);
  return a as number[];
};

function imageSize(b: Uint8Array, mime: string): { width: number; height: number } {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (mime === "image/png") {
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (b.length < 24 || !sig.every((x, i) => b[i] === x) || String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!) !== "IHDR") refuse("a texture says PNG but is not one");
    return { width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  if (mime === "image/jpeg") {
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) refuse("a texture says JPEG but is not one");
    let p = 2, guard = 0;
    while (p + 9 < b.length && guard++ < 10_000) {
      if (b[p] !== 0xff) refuse("a JPEG texture is damaged");
      const marker = b[p + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = dv.getUint16(p + 2);
      if (segLen < 2) refuse("a JPEG texture is damaged");
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: dv.getUint16(p + 7), height: dv.getUint16(p + 5) };
      p += 2 + segLen;
    }
    return refuse("a JPEG texture has no size");
  }
  return refuse(`texture type "${mime}" is not supported (PNG or JPEG only)`);
}

type Parsed = { json: J; bin: Uint8Array };

/** Deepest bracket nesting outside strings, found in one pass before parsing. */
function jsonDepth(text: string): number {
  let depth = 0, max = 0, inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (inString) {
      if (ch === 92) i++; // backslash: skip the escaped character
      else if (ch === 34) inString = false;
    } else if (ch === 34) inString = true;
    else if (ch === 91 || ch === 123) { if (++depth > max) max = depth; }
    else if (ch === 93 || ch === 125) depth--;
  }
  return max;
}

function readContainer(bytes: Uint8Array, lim: GlbLimits): Parsed {
  if (bytes.length > lim.maxBytes) refuse(`the file is ${bytes.length} bytes, over the ${lim.maxBytes} byte limit`);
  if (bytes.length < 20) refuse("the file is too small to be a GLB");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== 0x46546c67) refuse("this is not a GLB file (glTF binary)");
  if (dv.getUint32(4, true) !== 2) refuse("only glTF 2.0 GLB files are supported");
  if (dv.getUint32(8, true) !== bytes.length) refuse("the GLB header length does not match the file");
  let off = 12, json: J | null = null, bin: Uint8Array | null = null, chunk = 0;
  while (off < bytes.length) {
    if (off + 8 > bytes.length) refuse("a GLB chunk header is cut off");
    const clen = dv.getUint32(off, true), ctype = dv.getUint32(off + 4, true);
    const start = off + 8, end = start + clen;
    if (end > bytes.length || end < start) refuse("a GLB chunk runs past the end of the file");
    if (chunk === 0) {
      if (ctype !== 0x4e4f534a) refuse("the first GLB chunk is not JSON");
      if (clen > lim.maxJsonBytes) refuse(`the GLB description is ${clen} bytes, over the ${lim.maxJsonBytes} byte limit`);
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start, end)); } catch { return refuse("the GLB description is not valid UTF-8"); }
      if (jsonDepth(text) > lim.maxJsonDepth) refuse(`the GLB description is nested more than ${lim.maxJsonDepth} levels deep`);
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return refuse("the GLB description is not valid JSON"); }
      if (!isObj(parsed)) refuse("the GLB description is not an object");
      json = parsed as J;
    } else if (chunk === 1 && ctype === 0x004e4942) bin = bytes.subarray(start, end);
    off = end + ((4 - (clen % 4)) % 4);
    if (++chunk > 64) refuse("the GLB has too many chunks");
  }
  if (!json) refuse("the GLB has no description");
  return { json: json!, bin: bin ?? new Uint8Array(0) };
}

type Accessor = { view: { offset: number; length: number; stride: number } | null; componentType: number; type: string; count: number; normalized: boolean; offset: number };

export function inspectGlb(bytes: Uint8Array, limits: Partial<GlbLimits> = {}): GlbResult {
  const lim = limitsOf(limits);
  try {
    return { ok: true, ...profile(bytes, lim) };
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, errors: [e.message] };
    return { ok: false, errors: [`the file could not be read safely (${e instanceof Error ? e.name : "error"})`] };
  }
}

type Interp = "LINEAR" | "STEP" | "CUBICSPLINE";
type ChannelDef = { node: number; path: "rotation" | "translation" | "scale"; sampler: { input: number; output: number; interp: Interp } };
type ClipDef = { id: string; keys: number; channels: ChannelDef[]; morph: boolean };

/**
 * Triangles of one primitive as the glTF importer keeps them: a triangle whose corners repeat an index is dropped, and so
 * is a second triangle on the same three corners in any order. Each primitive gets its own vertices once imported, so
 * repeats are looked for within a primitive only. Points and lines draw no triangles. `kept` is called with the corners
 * of every kept triangle.
 */
function keptTriangles(mode: number, count: number, ix: Float64Array | null, max: number, kept: (a: number, b: number, c: number) => void): number {
  if (mode !== 4 && mode !== 5 && mode !== 6) return 0;
  let n0 = 0;
  const at = (i: number) => (ix ? ix[i]! : i);
  const n = mode === 4 ? Math.floor(count / 3) : Math.max(0, count - 2);
  const seen = ix ? new Set<string>() : null; // without indices every corner is a different vertex
  for (let t = 0; t < n; t++) {
    const [a, b, c] = mode === 4 ? [at(3 * t), at(3 * t + 1), at(3 * t + 2)] : mode === 5 ? [at(t), at(t + 1), at(t + 2)] : [at(0), at(t + 1), at(t + 2)];
    if (a === b || b === c || a === c) continue;
    if (seen) {
      const lo = Math.min(a, b, c), hi = Math.max(a, b, c), key = `${lo},${a + b + c - lo - hi},${hi}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    // Counting stops just past `max`: the triangles beyond are never looked at, and the caller refuses the file.
    if (++n0 > max) return n0;
    kept(a, b, c);
  }
  return n0;
}

/**
 * Does a triangle draw anything? Its smallest height must be more than a millionth of both its longest edge and its
 * distance from the origin: below that its corners are one point or one line as far as float32 positions can tell.
 * Any other triangle is part of the model, however small. readback_usd.py applies the same rule to the package.
 */
const NO_AREA = 1e-6;
function hasArea(a: Vec3, b: Vec3, c: Vec3): boolean {
  const ab = sub(b, a), ac = sub(c, a), longest = Math.max(len(ab), len(ac), dist(b, c));
  if (!(longest > 0)) return false;
  const far = Math.max(...a.map(Math.abs), ...b.map(Math.abs), ...c.map(Math.abs));
  return len(cross(ab, ac)) / longest > NO_AREA * Math.max(longest, far);
}

/** Sample one glTF channel at time t (LINEAR, STEP or CUBICSPLINE; rotations slerped and normalized). */
function sampleChannel(times: Float64Array, values: Float64Array, n: number, interp: Interp, t: number, rotation: boolean): number[] {
  const key = (k: number): number[] => { const o = (interp === "CUBICSPLINE" ? 3 * k + 1 : k) * n; return Array.from(values.subarray(o, o + n)); };
  const last = times.length - 1;
  let out: number[];
  if (t <= times[0]!) out = key(0);
  else if (t >= times[last]!) out = key(last);
  else {
    let lo = 0, hi = last;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (times[m]! <= t) lo = m; else hi = m; }
    const td = times[hi]! - times[lo]!, f = (t - times[lo]!) / td;
    if (interp === "STEP") out = key(lo);
    else if (interp === "LINEAR") {
      const a = key(lo), b = key(hi);
      out = rotation ? [...slerp(qn(a), qn(b), f)] : a.map((x, c) => x + (b[c]! - x) * f);
    } else {
      const a = key(lo), b = key(hi);
      const outTan = Array.from(values.subarray((3 * lo + 2) * n, (3 * lo + 3) * n)), inTan = Array.from(values.subarray(3 * hi * n, (3 * hi + 1) * n));
      const f2 = f * f, f3 = f2 * f;
      const h00 = 2 * f3 - 3 * f2 + 1, h10 = f3 - 2 * f2 + f, h01 = -2 * f3 + 3 * f2, h11 = f3 - f2;
      out = a.map((x, c) => h00 * x + h10 * td * outTan[c]! + h01 * b[c]! + h11 * td * inTan[c]!);
    }
  }
  return rotation ? [...qn(out)] : out;
}
/**
 * The turning points strictly inside one segment of a glTF cubic spline along one axis, f in (0, 1) with the curve's
 * value there: the roots of its derivative, a quadratic. p0, p1: the keys' values; m0, m1: the first key's out tangent
 * and the second's in tangent, each times the segment's length (as glTF scales them).
 */
export function cubicTurns(p0: number, m0: number, p1: number, m1: number): { f: number; v: number }[] {
  const a = 2 * p0 + m0 - 2 * p1 + m1, b = -3 * p0 - 2 * m0 + 3 * p1 - m1, c = m0;
  const at = (f: number) => ((a * f + b) * f + c) * f + p0;
  // f'(t) = A t^2 + B t + C.
  const A = 3 * a, B = 2 * b, C = c, roots: number[] = [];
  if (Math.abs(A) <= 1e-12 * (Math.abs(B) + Math.abs(C))) { if (B !== 0) roots.push(-C / B); }
  else {
    const disc = B * B - 4 * A * C;
    if (disc >= 0) {
      // The stable form: no cancellation between -B and the root.
      const q = -0.5 * (B + (B >= 0 ? 1 : -1) * Math.sqrt(disc));
      roots.push(q / A);
      if (q !== 0) roots.push(C / q);
    }
  }
  return roots.filter((f) => f > 0 && f < 1).map((f) => ({ f, v: at(f) }));
}
/** Above this share of a joint's size, a cubic swing that falls between two of the stage's frames is refused, not lost. */
export const LOST_SWING_OF_SIZE = 0.05;
const qn = (a: readonly number[]): Quat => {
  const l = Math.hypot(a[0]!, a[1]!, a[2]!, a[3]!);
  return l > 1e-9 ? [a[0]! / l, a[1]! / l, a[2]! / l, a[3]! / l] : refuse("a clip has a rotation of zero length");
};

/**
 * The model's drawn bounds (model units, model axes, before the profile's placement) with the joints of its rig (the
 * largest skin a mesh uses, in the rig's joint order) at the given model-space matrices instead of their rest. Nodes
 * under a moved joint move with it. With `minScale`, for a package whose shrunk joints were kept at that scale (see
 * scaleFloor), a face counts when it has an area at that scale: a part hidden by its joint is a speck there, though it
 * is measured where the file puts it. `floored`, when given, names the only nodes kept at that scale (the exporter's,
 * from scaleFloor's `armature`); otherwise every shrunk joint of every skin is. Null when the file is refused. For
 * comparing a package's skinned shape. `keptWorld`, for joints that change size, is where the exporter keeps each joint
 * (its sizes no smaller than the floor): faces are judged there instead of at the rest scale raised to the floor.
 */
export function posedBounds(bytes: Uint8Array, jointWorld: readonly Mat4[], minScale = 0, limits: Partial<GlbLimits> = {}, floored?: readonly number[], keptWorld?: readonly Mat4[]): { min: Vec3; max: Vec3 } | null {
  try {
    const r = profile(bytes, limitsOf(limits), { pose: jointWorld, minScale, floored, keptPose: keptWorld }).profile, t = r.modelToMember.positionM;
    return { min: [r.bounds.min[0] - t[0], r.bounds.min[1] - t[1], r.bounds.min[2] - t[2]], max: [r.bounds.max[0] - t[0], r.bounds.max[1] - t[1], r.bounds.max[2] - t[2]] };
  } catch {
    return null;
  }
}

/**
 * Every corner of every triangle of a posed model (rest when no joints are given), in model space, as the exporter
 * keeps it (shrunk joints at the floor): the model's own skinning at the given joints, worked out here and not by the
 * exporter. Null when the file is refused.
 */
export function posedPoints(bytes: Uint8Array, jointWorld: readonly Mat4[] | undefined, minScale = 0, limits: Partial<GlbLimits> = {}, floored?: readonly number[], keptWorld?: readonly Mat4[], asImported = false): Vec3[] | null {
  return posedMesh(bytes, jointWorld, minScale, limits, floored, keptWorld, asImported)?.points ?? null;
}
/** posedPoints with every triangle, as three indices into its points. */
export function posedMesh(bytes: Uint8Array, jointWorld: readonly Mat4[] | undefined, minScale = 0, limits: Partial<GlbLimits> = {}, floored?: readonly number[], keptWorld?: readonly Mat4[], asImported = false): { points: Vec3[]; faces: [number, number, number][] } | null {
  try {
    const points: Vec3[] = [], faces: [number, number, number][] = [];
    profile(bytes, limitsOf(limits), { pose: jointWorld, minScale, floored, keptPose: keptWorld, points, faces, boneRest: asImported });
    return { points, faces };
  } catch {
    return null;
  }
}

/**
 * How far apart, at most, the joints of one vertex put it when each stands at its bone as the exporter's importer
 * rests them, in model units: 0 when every vertex's joints were bound in one pose. Above that, the exporter's skinning
 * (`posedPoints(..., asImported)`) differs from the file's own as those joints move apart. Null when the file is refused.
 */
export function bindSpread(bytes: Uint8Array, limits: Partial<GlbLimits> = {}): number | null {
  try {
    const spread = { most: 0 };
    profile(bytes, limitsOf(limits), { bindSpread: spread });
    return spread.most;
  } catch {
    return null;
  }
}

/** Joints scaled below `min`, and what keeping them at `min` could move. */
export type ScaleFloor = {
  /** Node indices of the skeleton's joints (and nodes between joints) with a scale below the minimum. */
  nodes: number[];
  /** No drawn point moves further than this, in model units, in any pose, when those nodes are scaled up to `min`. */
  reach: number;
  /**
   * Those of `nodes` in the rig's own armature: the joints and in-between nodes connected to the rig's skin. The
   * exporter keeps only these at the floor (an independent skeleton is another armature, left as the file has it).
   */
  armature: number[];
  /**
   * Per rig joint, the even scale of the nodes folded into its sizes (see `folds` in profile): a size kept no smaller
   * than the floor on the bone Blender keys is kept no smaller than the floor times this in the rig's units.
   */
  folds: number[];
  /** The rig's armature node in model space at rest (identity when it sits above the scene's roots): Blender's armature object. */
  enclosing: Mat4;
  /**
   * Those of `armature` that are not rig joints (nodes between joints, or between the armature and the root joint),
   * outermost first. Blender keys each at the floor for good, and every bone below it carries that: `joint` is the rig
   * joint it moves with (null above every joint, where it stays at rest), `rel` its rest in that joint's rest frame (in
   * model space when `joint` is null), `grow` the factor the floor puts on its own axes, `below` the rig joints under it.
   */
  between: { node: number; joint: number | null; rel: Mat4; grow: Vec3; below: number[] }[];
};
/** Per rig joint, the most and the least it is ever scaled along any axis, rest included (absent: its rest scale). */
export type JointSizes = readonly ({ most: number; least: number } | null)[];
/**
 * pose: joints placed there. minScale: judge faces with joints at no less than this. travel, sizes, out: a scaleFloor
 * query. keptPose: the posed joints as the exporter keeps them (see posedBounds).
 */
type ProfileQuery = {
  pose?: readonly Mat4[];
  minScale?: number;
  travel?: readonly number[];
  sizes?: JointSizes;
  out?: ScaleFloor;
  digest?: string;
  floored?: readonly number[];
  keptPose?: readonly Mat4[];
  points?: Vec3[];
  faces?: [number, number, number][];
  boneRest?: boolean;
  bindSpread?: { most: number };
  parsed?: { json: J; bin: Uint8Array };
};

/**
 * What raising every joint scale under `min` to `min` could move, for an exporter that cannot write smaller ones.
 * `travel` is how far each rig joint ever gets from its rest position, in its parent joint's own units. The answer is
 * a bound over all poses: a point under a shrunk joint stays within its chain of offsets from that joint, before and
 * after. A part the joint hides gives next to nothing; a part drawn at size through it (its bind matrix, a child joint
 * or a child mesh undoing the scale) gives at least its own size. `sizes`, for a skeleton whose clips change the size of
 * its joints: a joint ever scaled below `min` is kept at it too, and lengths below a joint grow by the most it is ever
 * scaled. Null when the file is refused.
 */
export function scaleFloor(bytes: Uint8Array, min: number, travel: readonly number[], limits: Partial<GlbLimits> = {}, sizes?: JointSizes): ScaleFloor | null {
  const out: ScaleFloor = { nodes: [], reach: 0, armature: [], folds: [], enclosing: [...M_IDENTITY], between: [] };
  try {
    profile(bytes, limitsOf(limits), { minScale: min, travel, sizes, out });
    return out;
  } catch {
    return null;
  }
}

/** The most and the least an affine matrix stretches a length: its scales, or safe bounds when it shears. */
function stretch(m: readonly number[]): { most: number; least: number } {
  const col = (i: number): Vec3 => [m[i]!, m[i + 1]!, m[i + 2]!], x = col(0), y = col(4), z = col(8), l = [len(x), len(y), len(z)] as const;
  const square = (a: Vec3, b: Vec3, la: number, lb: number) => Math.abs(dot(a, b)) <= 1e-6 * la * lb;
  if (square(x, y, l[0], l[1]) && square(x, z, l[0], l[2]) && square(y, z, l[1], l[2])) return { most: Math.max(...l), least: Math.min(...l) };
  const inv = inverseOf(m);
  return { most: Math.hypot(...l), least: inv ? 1 / Math.hypot(...[0, 1, 2, 4, 5, 6, 8, 9, 10].map((i) => inv[i]!)) : 0 };
}
/** Inverse of an affine matrix whose scale may be far below 1 (minvert takes a very small determinant for none). */
function inverseOf(m: readonly number[]): Mat4 | null {
  const l = [0, 4, 8].map((i) => Math.hypot(m[i]!, m[i + 1]!, m[i + 2]!));
  if (!l.every((x) => x > 0)) return null;
  const inv = minvert(m.map((x, i) => (i < 12 ? x / l[i >> 2]! : x)));
  return inv && inv.map((x, i) => (i % 4 < 3 ? x / l[i % 4]! : x));
}

/** Every object in a parsed description, in document order (the description's depth is bounded when it is read). */
function eachObject(v: unknown, visit: (o: J) => void): void {
  if (Array.isArray(v)) { for (const x of v) eachObject(x, visit); return; }
  if (!isObj(v)) return;
  visit(v as J);
  for (const x of Object.values(v as J)) eachObject(x, visit);
}
/** A copy of a parsed description with every `extras` dropped and only EXPORT_EXTENSIONS kept, keys in their order. */
function forExport(v: unknown, top = false): unknown {
  if (Array.isArray(v)) return v.map((x) => forExport(x));
  if (!isObj(v)) return v;
  const out: J = {};
  const put = (k: string, x: unknown) => Object.defineProperty(out, k, { value: x, enumerable: true, writable: true, configurable: true });
  for (const [k, x] of Object.entries(v as J)) {
    if (k === "extras") continue;
    if (k === "extensions" && isObj(x)) {
      const kept: J = {};
      for (const [e, d] of Object.entries(x as J)) if (EXPORT_EXTENSIONS.includes(e)) Object.defineProperty(kept, e, { value: forExport(d), enumerable: true, writable: true, configurable: true });
      if (Object.keys(kept).length || !Object.keys(x as J).length) put(k, kept);
      continue;
    }
    if ((k === "extensionsUsed" || k === "extensionsRequired") && top) {
      if (Array.isArray(x)) put(k, x.filter((e) => typeof e === "string" && EXPORT_EXTENSIONS.includes(e)));
      continue;
    }
    put(k, forExport(x));
  }
  return out;
}

function profile(
  bytes: Uint8Array,
  lim: GlbLimits,
  {
    pose, minScale = 0, travel, sizes, out, digest: known, floored,
    keptPose, points, faces, boneRest, bindSpread, parsed,
  }: ProfileQuery = {},
): { profile: AssetProfile; report: GlbReport; motion: AssetMotion } {
  const { json, bin } = parsed ?? readContainer(bytes, lim);
  const notes: string[] = [];
  const asset = json.asset;
  if (!isObj(asset) || asset.version !== "2.0") refuse("the GLB is not glTF version 2.0");
  for (const ext of arr(json.extensionsRequired, "extensionsRequired")) {
    if (typeof ext !== "string" || !SUPPORTED_REQUIRED_EXTENSIONS.includes(ext)) refuse(`the GLB needs the "${String(ext).slice(0, 60)}" extension, which this stage cannot read (compressed meshes and textures are not supported)`);
  }
  const refusedExt = (e: unknown) => {
    if (typeof e === "string" && Object.hasOwn(REFUSED_EXTENSIONS, e)) refuse(`the GLB uses "${e}" (${REFUSED_EXTENSIONS[e]}), which this stage cannot read`);
  };
  if (Array.isArray(json.extensionsUsed)) json.extensionsUsed.forEach(refusedExt);
  // Placed on any object, listed or not: the description's depth is already bounded, so the walk is too.
  eachObject(json, (o) => { if (isObj(o.extensions)) Object.keys(o.extensions as J).forEach(refusedExt); });
  const buffers = arr(json.buffers, "buffers");
  if (buffers.length > 1) refuse("the GLB uses more than one buffer; only self-contained GLB files are supported");
  let bufLen = 0;
  if (buffers.length === 1) {
    const b = buffers[0];
    if (!isObj(b)) refuse("a buffer is malformed");
    if ((b as J).uri !== undefined) refuse("the GLB refers to an outside file or embedded link; only self-contained GLB files are supported");
    bufLen = uint((b as J).byteLength, "buffer length");
    if (bufLen > bin.length) refuse("the buffer is longer than the GLB's binary data");
  }
  const views = arr(json.bufferViews, "bufferViews").map((v, i) => {
    if (!isObj(v)) return refuse(`buffer view ${i} is malformed`);
    idx(v.buffer, buffers.length, `buffer view ${i}`);
    const offset = uint(v.byteOffset, `buffer view ${i} offset`, 0), length = uint(v.byteLength, `buffer view ${i} length`);
    if (offset + length > bufLen) refuse(`buffer view ${i} runs past the end of the data`);
    const stride = uint(v.byteStride, `buffer view ${i} stride`, 0);
    if (stride && (stride < 4 || stride > 252 || stride % 4)) refuse(`buffer view ${i} has an invalid stride`);
    return { offset, length, stride };
  });
  const accDefs = arr(json.accessors, "accessors");
  if (accDefs.length > lim.maxAccessors) refuse(`the GLB has ${accDefs.length} accessors, over the ${lim.maxAccessors} limit`);
  const accessors: Accessor[] = accDefs.map((a, i) => {
    if (!isObj(a)) return refuse(`accessor ${i} is malformed`);
    if (a.sparse !== undefined) refuse(`accessor ${i} is sparse, which is not supported`);
    const componentType = uint(a.componentType, `accessor ${i} type`);
    const csize = COMPONENT_SIZE[componentType] ?? refuse(`accessor ${i} has an unknown component type`);
    const type = typeof a.type === "string" && TYPE_COUNT[a.type] ? a.type : refuse(`accessor ${i} has an unknown type`);
    const count = uint(a.count, `accessor ${i} count`);
    if (count < 1 || count > 4 * lim.maxVertices) refuse(`accessor ${i} has an unreasonable count`);
    const offset = uint(a.byteOffset, `accessor ${i} offset`, 0);
    let view: Accessor["view"] = null;
    const elem = csize * TYPE_COUNT[type]!;
    if (a.bufferView !== undefined) {
      const v = views[idx(a.bufferView, views.length, `accessor ${i}`)]!;
      const stride = v.stride || elem;
      if (offset + stride * (count - 1) + elem > v.length) refuse(`accessor ${i} reads past the end of its buffer view`);
      if (offset % csize) refuse(`accessor ${i} is misaligned`);
      view = { offset: v.offset + offset, length: v.length, stride };
    }
    return { view, componentType, type, count, normalized: a.normalized === true, offset };
  });
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  let decoded = 0;
  /** An accessor's numbers (the first `upTo` elements when given), charged against the file's decoding budget. */
  const read = (ai: number, upTo?: number): Float64Array => {
    const a = accessors[ai]!, n = TYPE_COUNT[a.type]!, count = upTo === undefined ? a.count : Math.min(a.count, upTo);
    decoded += count * n;
    if (decoded > lim.maxDecodedValues) refuse(`the GLB needs more than ${lim.maxDecodedValues} numbers read to check it`);
    const out = new Float64Array(count * n);
    if (!a.view) return out;
    const cs = COMPONENT_SIZE[a.componentType]!;
    for (let k = 0; k < count; k++) for (let c = 0; c < n; c++) {
      const p = a.view.offset + k * a.view.stride + c * cs;
      let v: number;
      switch (a.componentType) {
        case 5126: v = dv.getFloat32(p, true); break;
        case 5125: v = dv.getUint32(p, true); break;
        case 5123: v = dv.getUint16(p, true); if (a.normalized) v /= 65535; break;
        case 5122: v = dv.getInt16(p, true); if (a.normalized) v = Math.max(v / 32767, -1); break;
        case 5121: v = dv.getUint8(p); if (a.normalized) v /= 255; break;
        default: v = dv.getInt8(p); if (a.normalized) v = Math.max(v / 127, -1);
      }
      if (!Number.isFinite(v)) refuse(`accessor ${ai} holds a value that is not a number`);
      out[k * n + c] = v;
    }
    return out;
  };

  // Images and textures.
  const images = arr(json.images, "images");
  if (images.length > lim.maxImages) refuse(`the GLB has ${images.length} images, over the ${lim.maxImages} limit`);
  const textures: GlbReport["textures"] = [];
  let pixels = 0;
  images.forEach((im, i) => {
    if (!isObj(im)) refuse(`image ${i} is malformed`);
    if ((im as J).uri !== undefined) refuse("an image refers to an outside file or embedded link; only self-contained GLB files are supported");
    const v = views[idx((im as J).bufferView, views.length, `image ${i}`)]!;
    const mime = String((im as J).mimeType ?? "");
    const size = imageSize(bin.subarray(v.offset, v.offset + v.length), mime);
    if (size.width < 1 || size.height < 1 || size.width > lim.maxTextureEdge || size.height > lim.maxTextureEdge) refuse(`image ${i} is ${size.width} x ${size.height}, outside the ${lim.maxTextureEdge} pixel limit`);
    pixels += size.width * size.height;
    if (pixels > lim.maxTexturePixels) refuse(`the textures add up to more than ${lim.maxTexturePixels} pixels once decoded`);
    textures.push({ ...size, mime });
  });
  arr(json.samplers, "samplers");
  for (const [i, t] of arr(json.textures, "textures").entries()) {
    if (!isObj(t)) refuse(`texture ${i} is malformed`);
    if ((t as J).source !== undefined) idx((t as J).source, images.length, `texture ${i}`);
    if ((t as J).sampler !== undefined) idx((t as J).sampler, arr(json.samplers, "samplers").length, `texture ${i}`);
  }

  // Nodes: indices, single parents, no cycles.
  const nodes = arr(json.nodes, "nodes");
  if (nodes.length > lim.maxNodes) refuse(`the GLB has ${nodes.length} nodes, over the ${lim.maxNodes} limit`);
  const meshes = arr(json.meshes, "meshes");
  if (meshes.length > lim.maxMeshes) refuse(`the GLB has ${meshes.length} meshes, over the ${lim.maxMeshes} limit`);
  const skins = arr(json.skins, "skins");
  if (skins.length > lim.maxSkins) refuse(`the GLB has ${skins.length} skins, over the ${lim.maxSkins} limit`);
  const parent = new Array<number | null>(nodes.length).fill(null);
  const local: Mat4[] = nodes.map((nd, i) => {
    if (!isObj(nd)) return refuse(`node ${i} is malformed`);
    for (const c of arr(nd.children, `node ${i} children`)) {
      const ci = idx(c, nodes.length, `node ${i} child`);
      if (parent[ci] !== null || ci === i) refuse(`node ${ci} has more than one parent`);
      parent[ci] = i;
    }
    if (nd.mesh !== undefined) idx(nd.mesh, meshes.length, `node ${i} mesh`);
    if (nd.skin !== undefined) idx(nd.skin, skins.length, `node ${i} skin`);
    if (nd.matrix !== undefined) return finiteList(nd.matrix, 16, `node ${i} matrix`);
    const t = nd.translation === undefined ? [0, 0, 0] : finiteList(nd.translation, 3, `node ${i} translation`);
    const r = nd.rotation === undefined ? [0, 0, 0, 1] : finiteList(nd.rotation, 4, `node ${i} rotation`);
    const s = nd.scale === undefined ? [1, 1, 1] : finiteList(nd.scale, 3, `node ${i} scale`);
    const rl = Math.hypot(r[0]!, r[1]!, r[2]!, r[3]!);
    if (rl < 1e-6) refuse(`node ${i} has a zero rotation`);
    return mfromTRS(t as unknown as Vec3, r.map((x) => x / rl) as unknown as Quat, s as unknown as Vec3);
  });
  for (let i = 0; i < nodes.length; i++) {
    let p = parent[i], hops = 0;
    while (p !== null && p !== undefined) { if (p === i || ++hops > nodes.length) refuse("the node hierarchy loops back on itself"); p = parent[p]!; }
  }
  const scenes = arr(json.scenes, "scenes");
  const sceneIndex = json.scene === undefined ? 0 : idx(json.scene, scenes.length, "the default scene");
  const roots = scenes.length ? arr(isObj(scenes[sceneIndex]) ? (scenes[sceneIndex] as J).nodes : refuse("a scene is malformed"), "scene nodes").map((n) => idx(n, nodes.length, "a scene root")) : nodes.map((_, i) => i).filter((i) => parent[i] === null);
  const world = new Array<Mat4 | null>(nodes.length).fill(null);
  const stack = roots.map((r) => ({ n: r, m: M_IDENTITY as Mat4 }));
  for (const r of roots) if (parent[r] !== null) refuse("a scene root is also a child node");
  // Skins.
  const skinData = skins.map((sk, i) => {
    if (!isObj(sk)) return refuse(`skin ${i} is malformed`);
    const joints = arr(sk.joints, `skin ${i} joints`).map((j) => idx(j, nodes.length, `skin ${i} joint`));
    if (joints.length > lim.maxJoints) refuse(`skin ${i} has ${joints.length} joints, over the ${lim.maxJoints} limit`);
    if (new Set(joints).size !== joints.length) refuse(`skin ${i} lists a joint twice`);
    let ibm: number[][] = joints.map(() => [...M_IDENTITY]);
    if (sk.inverseBindMatrices !== undefined) {
      const ai = idx(sk.inverseBindMatrices, accessors.length, `skin ${i} bind matrices`);
      const a = accessors[ai]!;
      if (a.type !== "MAT4" || a.componentType !== 5126 || a.count < joints.length) refuse(`skin ${i} bind matrices are the wrong shape`);
      const data = read(ai, joints.length);
      ibm = joints.map((_, k) => Array.from(data.subarray(k * 16, k * 16 + 16)));
    }
    return { joints, ibm };
  });

  // Per node: how far a point at distance r from it can be from the shrunk joint above it (a + g * r, as the file has
  // it plus as the floor leaves it), and which joint that is.
  // Joints shrunk below the scale asked for. The importer makes a bone of every joint and of every node between joints;
  // a node above all the joints of its skins is no bone.
  const shrunk = new Map<number, Vec3>();
  // The rig: the largest skin a mesh uses. Sizes a clip gives its joints, by node.
  const meshSkins = [...new Set(nodes.flatMap((n) => ((n as J).skin !== undefined && (n as J).mesh !== undefined ? [(n as J).skin as number] : [])))];
  const rigJoints = meshSkins.length ? skinData[meshSkins.reduce((a, b) => (skinData[b]!.joints.length > skinData[a]!.joints.length ? b : a))]!.joints : [];
  // Each rig joint's fold: the even scale of the nodes between it and its parent joint (for a root, of everything
  // above it), which the sizes a clip gives are multiplied by (see the clips below). Blender keys each bone's own size
  // (a node between joints is a bone of its own, and so is the armature's transform), so the floor and the difference
  // it makes are worked out on the joint's own size: the given sizes are divided by the fold first.
  const rigSet = new Set(rigJoints);
  const folds = rigJoints.map((n) => {
    let f = 1;
    for (let p = parent[n]; p !== null && p !== undefined && !rigSet.has(p); p = parent[p]) f *= stretch(local[p]!).most;
    return f;
  });
  const sizeOf = new Map<number, { most: number; least: number }>();
  if (sizes) rigJoints.forEach((n, k) => { const z = sizes[k], f = folds[k]!; if (z && f > 0) sizeOf.set(n, { most: z.most / f, least: z.least / f }); });
  if (minScale > 0) {
    const jointSet = new Set(skinData.flatMap((s) => s.joints)), between = new Set<number>();
    for (const s of skinData) {
      const below = new Map<number, number>();
      for (const j of s.joints) for (let p = parent[j]; p !== null && p !== undefined; p = parent[p]) below.set(p, (below.get(p) ?? 0) + 1);
      for (const [n, count] of below) if (count < s.joints.length) between.add(n);
      for (const j of s.joints) {
        // Everything on the way up to a joint is inside the skeleton, even when all of this skin hangs below it.
        const way: number[] = [];
        for (let p = parent[j]; p !== null && p !== undefined; p = parent[p]) { if (jointSet.has(p)) { way.forEach((n) => between.add(n)); break; } way.push(p); }
      }
    }
    const only = floored ? new Set(floored) : null;
    nodes.forEach((_, n) => {
      if (!jointSet.has(n) && !between.has(n)) return;
      if (only && !only.has(n)) return;
      const s = mdecompose(local[n]!).s, z = sizeOf.get(n);
      // A joint a clip scales below the floor is kept at it whenever it is (its rest scale grows only if it is below too).
      if (z) { if (z.least < minScale) shrunk.set(n, s.map((x) => (x > 0 ? Math.max(x, minScale) / x : 1)) as unknown as Vec3); }
      else if (s.every((x) => x > 0) && s.some((x) => x < minScale)) shrunk.set(n, s.map((x) => Math.max(x, minScale) / x) as unknown as Vec3);
    });
  }
  // A posed shape: the rig's joints (the largest skin a mesh uses) are placed where the caller says.
  const posed = new Map<number, Mat4>(), keptAt = new Map<number, Mat4>();
  if (pose) {
    const used = [...new Set(nodes.flatMap((n) => ((n as J).skin !== undefined && (n as J).mesh !== undefined ? [(n as J).skin as number] : [])))];
    const jointsOf = (s: number) => arr((skins[s] as J).joints, `skin ${s} joints`).map((j) => idx(j, nodes.length, `skin ${s} joint`));
    if (!used.length) refuse("the model has no skin to pose");
    const si = used.reduce((a, b) => (jointsOf(b).length > jointsOf(a).length ? b : a));
    const js = jointsOf(si);
    if (js.length !== pose.length) refuse("the pose does not match the skeleton");
    js.forEach((n, k) => posed.set(n, pose[k]!));
    if (keptPose) {
      if (keptPose.length !== pose.length) refuse("the pose does not match the skeleton");
      js.forEach((n, k) => keptAt.set(n, keptPose[k]!));
    }
  }
  // Where shrunk joints put things once kept at the least scale: the same offsets, carried by the larger joint.
  const kept = new Array<Mat4 | null>(nodes.length).fill(null);
  while (stack.length) {
    const { n, m } = stack.pop()!;
    if (world[n]) continue;
    const w = posed.get(n) ?? mmul(m, local[n]!), p = parent[n], up = p === null || p === undefined ? null : kept[p]!, grow = shrunk.get(n);
    world[n] = w;
    const kp = keptAt.get(n);
    if (kp) kept[n] = kp;
    else if (up || grow) {
      const inv = up ? inverseOf(m) : null, at = up ? (posed.has(n) ? (inv ? mmul(up, mmul(inv, w)) : w) : mmul(up, local[n]!)) : w;
      kept[n] = grow ? mmul(at, mfromTRS([0, 0, 0], [0, 0, 0, 1], grow)) : at;
    }
    for (const c of arr((nodes[n] as J).children, "children")) stack.push({ n: c as number, m: w });
  }
  const keeps = shrunk.size > 0 || keptAt.size > 0;
  /**
   * A node's bone as Blender's glTF importer rests it (no bind pose guessed): each node's own place and turn, its scale
   * left out, from the top. The importer skins every vertex into these bones once; a vertex whose joints were bound in
   * different poses then moves unlike the file's own skinning as the joints move apart.
   */
  const boneAt = new Map<number, Mat4>();
  const boneOf = (n: number): Mat4 => {
    const done = boneAt.get(n);
    if (done) return done;
    const nd = nodes[n] as J, d = nd.matrix !== undefined ? mdecompose(local[n]!) : null;
    const t = (d ? d.t : (nd.translation as Vec3 | undefined) ?? [0, 0, 0]) as Vec3, q = (d ? d.q : (nd.rotation as Quat | undefined) ?? [0, 0, 0, 1]) as Quat;
    const own = mfromTRS(t, q.every(Number.isFinite) ? qnorm(q) : [0, 0, 0, 1], [1, 1, 1]), p = parent[n];
    const b = p === null || p === undefined ? own : mmul(boneOf(p), own);
    boneAt.set(n, b);
    return b;
  };

  // Per node under a shrunk joint: how far a point at distance r from it can be from that joint, a + g * r (as the file
  // has it, plus as the least scale leaves it). Lengths going down are multiplied by the most a node stretches; a joint's
  // travel, given in its parent joint's units, is taken down through the nodes between by the least they stretch.
  const under: ({ a: number; g: number } | null)[] = nodes.map(() => null);
  if (out) {
    out.nodes = [...shrunk.keys()].sort((a, b) => a - b);
    const rigIndex = new Map(rigJoints.map((n, k) => [n, k]));
    // The armatures as Blender's glTF importer makes them: each skin's sits at the deepest common ancestor of its joints
    // (and its `skeleton`), or at that node's parent when it is a joint (-1: above the scene's roots); every node from a
    // joint up to it is a bone, and a bone belongs to the nearest armature above it through bones. Skins that share
    // that node share an armature. The exporter keys the floor on the armature holding the rig's first joint.
    const up = (n: number) => parent[n] ?? -1;
    const fromRoot = (n: number) => { const p: number[] = []; for (let x = n; x !== -1; x = up(x)) p.push(x); p.push(-1); return p.reverse(); };
    const boneSet = new Set<number>(), armas = new Set<number>();
    skinData.forEach((sd, si) => {
      if (!sd.joints.length) return;
      const sk = (skins[si] as J).skeleton;
      const ids = typeof sk === "number" && Number.isInteger(sk) && sk >= 0 && sk < nodes.length ? [...sd.joints, sk] : sd.joints;
      let common = fromRoot(ids[0]!);
      for (const id of ids.slice(1)) {
        const p = fromRoot(id);
        let k = 0;
        while (k < common.length && k < p.length && common[k] === p[k]) k++;
        common = common.slice(0, k);
      }
      let arma = common[common.length - 1]!;
      if (sd.joints.includes(arma)) arma = up(arma);
      armas.add(arma);
      for (const j of sd.joints) for (let x = j; x !== arma && x !== -1; x = up(x)) boneSet.add(x);
    });
    // A node marked as an armature by one skin and as a bone by another is a bone; the first node above the bones is the armature.
    const armaOf = (n: number) => { let x = up(n); while (boneSet.has(x)) x = up(x); return armas.has(x) ? x : null; };
    const first = [...rigIndex.keys()][0];
    const rigArma = first === undefined ? null : armaOf(first);
    out.armature = rigArma === null ? [] : out.nodes.filter((n) => boneSet.has(n) && armaOf(n) === rigArma);
    out.folds = folds;
    out.enclosing = rigArma === null || rigArma === -1 ? [...M_IDENTITY] : [...world[rigArma]!];
    const depth = (n: number) => { let d = 0; for (let x = parent[n]; x !== null && x !== undefined; x = parent[x]) d++; return d; };
    out.between = out.armature.filter((n) => !rigIndex.has(n)).sort((a, b) => depth(a) - depth(b)).map((n) => {
      let joint: number | null = null;
      for (let x = parent[n]; x !== null && x !== undefined; x = parent[x]) { const k = rigIndex.get(x); if (k !== undefined) { joint = k; break; } }
      const restW = world[n]!, from = joint === null ? null : inverseOf(world[rigJoints[joint]!]!);
      const below = rigJoints.flatMap((j, k) => { for (let x = parent[j]; x !== null && x !== undefined; x = parent[x]) if (x === n) return [k]; return []; });
      return { node: n, joint, rel: from ? mmul(from, restW) : [...restW], grow: shrunk.get(n)!, below };
    });
    // A joint a clip shrinks is full size most of the time, so "as the file has it plus as kept" would count its whole
    // length twice. For those the bound is on the difference instead (ta + tg * r): keeping a scale s at max(s, min)
    // moves a point r from the joint by at most (min - s) * r, so by (min - least) * r, in the joint's parent's frame, which stretches it by at most G
    // (the most every joint above is ever scaled, kept or not); any difference from above is carried down the offsets.
    type Chain = { inside: boolean; g: number; gf: number; a: number; af: number; back: number; G: number; ta: number; tg: number };
    const work = roots.map((n) => ({ n, up: { inside: false, g: 1, gf: 1, a: 0, af: 0, back: 1, G: 1, ta: 0, tg: 0 } as Chain }));
    while (work.length) {
      const { n, up } = work.pop()!, m = local[n]!, { most, least } = stretch(m), k = rigIndex.get(n), t = k === undefined ? 0 : travel?.[k] ?? 0;
      const offset = Math.hypot(m[12]!, m[13]!, m[14]!) + (t > 0 ? t * up.back : 0), grow = shrunk.get(n), z = sizeOf.get(n);
      // A joint a clip scales stretches lengths below it by the most it is ever scaled, kept or not.
      const big = z ? Math.max(most, z.most) : most, kept = z ? (grow ? Math.max(big, minScale) : big) : most * (grow ? Math.max(...grow) : 1);
      const c: Chain = { inside: up.inside || (!!grow && !z), g: up.g * big, gf: up.gf * kept, a: 0, af: 0, back: k === undefined ? up.back / least : 1, G: up.G * Math.max(big, kept), ta: up.ta + up.tg * offset, tg: up.tg * Math.max(big, kept) + (grow && z ? up.G * Math.max(0, minScale - z.least) : 0) };
      if (up.inside) { c.a = up.a + up.g * offset; c.af = up.af + up.gf * offset; }
      if (c.inside) under[n] = { a: c.a + c.af + c.ta, g: c.g + c.gf + c.tg };
      else if (c.tg > 0 || c.ta > 0) under[n] = { a: c.ta, g: c.tg };
      for (const ch of arr((nodes[n] as J).children, "children")) work.push({ n: ch as number, up: c });
    }
  }

  // Meshes: geometry in the rest pose, triangles, joint weights.
  // Primitives of one mesh often share one vertex buffer (a mesh split by material), so a buffer is charged once per
  // node that draws it, and each vertex is measured once and only if a primitive uses it. Every primitive is still
  // charged for its indices, whatever it draws, so sharing buffers cannot multiply the work.
  let triangles = 0, vertices = 0, indexWork = 0;
  const pts: Vec3[] = [];
  /** Joint and weight sets (JOINTS_n / WEIGHTS_n, four influences each), all of which skin the vertex. */
  type VertexSet = { pos: Float64Array; J: Float64Array[]; W: Float64Array[]; at: (Vec3 | undefined)[]; big: (Vec3 | undefined)[]; seen: Uint8Array };
  const weighted = new Map<number, boolean[]>();
  nodes.forEach((nd, ni) => {
    const n = nd as J;
    if (n.mesh === undefined || !world[ni]) return;
    const mesh = meshes[n.mesh as number];
    if (!isObj(mesh)) refuse(`mesh ${String(n.mesh)} is malformed`);
    const skin = n.skin !== undefined ? skinData[n.skin as number]! : null;
    // The importer's bones and what it bakes each vertex to: its skinning by every joint at the bone rest (see boneOf).
    const bones = skin && (boneRest || bindSpread) ? skin.joints.map((j) => boneOf(j)) : null;
    const toRest = bones ? bones.map((b, k) => mmul(b, skin!.ibm[k]!)) : null;
    const boneInv = boneRest && bones ? bones.map((b) => inverseOf(b) ?? refuse("a joint's bone cannot be inverted")) : null;
    const jointMats = skin ? skin.joints.map((j, k) => mmul(world[j] ?? refuse("a joint is not part of the scene"), boneInv ? boneInv[k]! : skin.ibm[k]!)) : null;
    const keptMats = skin && keeps ? skin.joints.map((j, k) => mmul(kept[j] ?? world[j]!, boneInv ? boneInv[k]! : skin.ibm[k]!)) : null;
    const sets = new Map<string, VertexSet>();
    for (const [pi, prim] of arr((mesh as J).primitives, "primitives").entries()) {
      if (!isObj(prim)) refuse(`mesh primitive ${pi} is malformed`);
      const attrs = (prim as J).attributes;
      if (!isObj(attrs)) refuse("a mesh primitive has no attributes");
      for (const v of Object.values(attrs as J)) idx(v, accessors.length, "a mesh attribute");
      const pa = (attrs as J).POSITION;
      if (pa === undefined) refuse("a mesh primitive has no positions");
      const acc = accessors[pa as number]!;
      if (acc.type !== "VEC3" || acc.componentType !== 5126) refuse("mesh positions must be plain floats (quantized meshes are not supported)");
      const mode = (prim as J).mode === undefined ? 4 : uint((prim as J).mode, "primitive mode");
      let ia: number | null = null, indexCount = acc.count;
      if ((prim as J).indices !== undefined) {
        ia = idx((prim as J).indices, accessors.length, "mesh indices");
        const ac = accessors[ia]!;
        if (ac.type !== "SCALAR" || ![5121, 5123, 5125].includes(ac.componentType)) refuse("mesh indices have the wrong type");
        indexCount = ac.count;
      }
      // Every JOINTS_n / WEIGHTS_n pair, numbered from 0 with no gaps (a vertex with more than four influences uses
      // several). A set out of that order, or one half of a pair, is skinned differently by each reader, so it is refused.
      const pairs: [number, number][] = [];
      const numbered = Object.keys(attrs as J).flatMap((k) => { const m = /^(JOINTS|WEIGHTS)_(\d+)$/.exec(k); return m ? [Number(m[2])] : []; });
      const setCount = numbered.length ? Math.max(...numbered) + 1 : 0;
      // Each set is a full read of the vertices, so their number is bounded like any other work.
      if (setCount > MAX_WEIGHT_SETS) refuse(`a shape has more than ${MAX_WEIGHT_SETS} joint-weight sets`);
      for (let s = 0; s < setCount; s++) {
        const ja = (attrs as J)[`JOINTS_${s}`], wa = (attrs as J)[`WEIGHTS_${s}`];
        if (ja === undefined && wa === undefined) refuse(`a shape's joint-weight sets skip set ${s} (they must be numbered from 0 with no gaps), which glTF does not allow`);
        if (ja === undefined || wa === undefined) refuse("a shape has joints without weights, or weights without joints, which glTF does not allow");
        const jx = idx(ja, accessors.length, "joint indices"), wx = idx(wa, accessors.length, "joint weights");
        const J0 = accessors[jx]!, W0 = accessors[wx]!;
        if (J0.type !== "VEC4" || ![5121, 5123].includes(J0.componentType) || J0.normalized) refuse("a shape's joint numbers must be four whole numbers per vertex (unsigned bytes or shorts), as glTF requires");
        // Floats are never marked normalized in glTF (normalized is for integer types only); no real model carries it.
        if (W0.type !== "VEC4" || !((W0.componentType === 5126 && !W0.normalized) || ([5121, 5123].includes(W0.componentType) && W0.normalized))) refuse("a shape's joint weights must be four floats or normalized unsigned bytes or shorts per vertex, as glTF requires");
        pairs.push([jx, wx]);
      }
      if (skin && !pairs.length) refuse("a shape on a skinned object has no joint weights, so no reader knows how its skeleton moves it");
      const weightedPrim = !!skin && pairs.length > 0;
      const setKey = weightedPrim ? `${String(pa)}/${pairs.map((p) => p.join(",")).join("/")}` : String(pa);
      let set = sets.get(setKey);
      if (!set) {
        vertices += acc.count;
        if (vertices > lim.maxVertices) refuse(`the GLB has more than ${lim.maxVertices} vertices`);
        set = { pos: read(pa as number), J: [], W: [], at: new Array<Vec3 | undefined>(acc.count), big: new Array<Vec3 | undefined>(keeps ? acc.count : 0), seen: new Uint8Array(acc.count) };
        if (skin && weightedPrim) {
          const flags = weighted.get(n.skin as number) ?? skin.joints.map(() => false);
          for (const [ja, wa] of pairs) {
            if (accessors[ja]!.count !== acc.count || accessors[wa]!.count !== acc.count || accessors[ja]!.type !== "VEC4" || accessors[wa]!.type !== "VEC4") refuse("joint weights do not match the vertices");
            const Js = read(ja), Ws = read(wa);
            for (let k = 0; k < Js.length; k++) {
              if (Js[k]! >= skin.joints.length) refuse("a vertex is weighted to a joint that does not exist");
              if (Ws[k]! > 0.01) flags[Js[k]!] = true;
            }
            set.J.push(Js); set.W.push(Ws);
          }
          checkWeights(set.J, set.W, acc.count);
          weighted.set(n.skin as number, flags);
        }
        sets.set(setKey, set);
      }
      // Bounded before the indices are read: repeated or collapsed triangles cost work even though they draw nothing.
      indexWork += indexCount;
      if (indexWork > lim.maxTriangles * 3) refuse(`the GLB draws more than ${lim.maxTriangles * 3} points, more than ${lim.maxTriangles} triangles allow`);
      const { pos, J: Js, W: Ws, at, big, seen } = set;
      const ix = ia === null ? null : read(ia);
      const listed = new Map<number, number>();
      if (ix) for (let i = 0; i < indexCount; i++) if (ix[i]! >= acc.count) refuse("a mesh index points past its vertices");
      /** Where a vertex is drawn. With shrunk joints, `big` is where it is once they are kept at the least scale. */
      const place = (k: number): Vec3 => {
        const done = at[k];
        if (done) return big[k] ?? done;
        const v0: Vec3 = [pos[k * 3]!, pos[k * 3 + 1]!, pos[k * 3 + 2]!];
        const skinned = (mats: readonly Mat4[] | null, own: Mat4, v: Vec3 = v0): Vec3 => {
          let x = 0, y = 0, z = 0, wsum = 0;
          if (mats) for (let s = 0; s < Js.length; s++) for (let c = 0; c < 4; c++) {
            const w = Ws[s]![k * 4 + c]!;
            if (w <= 0) continue;
            const p = mpoint(mats[Js[s]![k * 4 + c]!]!, v);
            x += p[0] * w; y += p[1] * w; z += p[2] * w; wsum += w;
          }
          return wsum > 1e-6 ? [x / wsum, y / wsum, z / wsum] : mpoint(own, v);
        };
        if (bindSpread && toRest && jointMats) {
          // How far apart the joints of one vertex put it at their bones' rest: none when they were bound in one pose.
          let first: Vec3 | null = null;
          for (let s = 0; s < Js.length; s++) for (let c = 0; c < 4; c++) {
            if (!(Ws[s]![k * 4 + c]! > 0)) continue;
            const p = mpoint(toRest[Js[s]![k * 4 + c]!]!, v0);
            if (first) bindSpread.most = Math.max(bindSpread.most, dist(p, first)); else first = p;
          }
        }
        // As the importer has it: baked to the bone rest once, then moved by each joint from its bone.
        const v = boneRest && toRest && jointMats ? skinned(toRest, world[ni]!) : v0;
        const drawn = (at[k] = skinned(jointMats, world[ni]!, v));
        if (out) {
          // Whether or not its triangle draws: once enlarged it might.
          let d = 0, sum = 0;
          if (jointMats) for (let s = 0; s < Js.length; s++) for (let c = 0; c < 4; c++) {
            const w = Ws[s]![k * 4 + c]!, j = Js[s]![k * 4 + c]!, u = under[skin!.joints[j]!];
            if (w > 0) { sum += w; if (u) d += w * (u.a + u.g * len(mpoint(skin!.ibm[j]!, v0))); }
          }
          const u = under[ni];
          out.reach = Math.max(out.reach, sum > 1e-6 ? d / sum : u ? u.a + u.g * len(v0) : 0);
        }
        return keeps ? (big[k] = skinned(keptMats, kept[ni] ?? world[ni]!, v)) : drawn;
      };
      triangles += keptTriangles(mode, indexCount, ix, lim.maxTriangles - triangles, (a, b, c) => {
        // Only a triangle with an area is seen, so only its corners have a size.
        // Every corner listed for a read-back, area or not: a package may judge a sliver's area a little differently.
        if (points) for (const k of [a, b, c]) if (!listed.has(k)) { listed.set(k, points.length); points.push(place(k)); }
        if (points && faces) faces.push([listed.get(a)!, listed.get(b)!, listed.get(c)!]);
        if (seen[a] && seen[b] && seen[c]) return;
        if (!hasArea(place(a), place(b), place(c))) return;
        for (const k of [a, b, c]) if (!seen[k]) { seen[k] = 1; pts.push(at[k]!); }
      });
      if (triangles > lim.maxTriangles) refuse(`the GLB has more than ${lim.maxTriangles} triangles`);
    }
  });
  if (!pts.length) refuse("the GLB has no visible geometry");

  // Animations: validated and bounded here; sampled below once the rig is known.
  let keys = 0, channelCount = 0;
  /** Clip ids taken, and for each name the next suffix to try, so repeated names cost no rescans. */
  const seenIds = new Set<string>();
  const nextSuffix = new Map<string, number>();
  const animations = arr(json.animations, "animations");
  if (animations.length > lim.maxAnimations) refuse(`the GLB has ${animations.length} animations, over the ${lim.maxAnimations} limit`);
  const clipDefs: ClipDef[] = animations.map((an, i) => {
    if (!isObj(an)) return refuse(`animation ${i} is malformed`);
    const samplers = arr(an.samplers, `animation ${i} samplers`).map((s, k) => {
      if (!isObj(s)) return refuse(`animation ${i} has a malformed sampler`);
      const input = idx(s.input, accessors.length, `animation ${i} input`), output = idx(s.output, accessors.length, `animation ${i} output`);
      const interp = s.interpolation === undefined ? "LINEAR" : s.interpolation === "LINEAR" || s.interpolation === "STEP" || s.interpolation === "CUBICSPLINE" ? s.interpolation : refuse(`animation ${i} sampler ${k} has an unknown interpolation`);
      const ia = accessors[input]!, oa = accessors[output]!;
      if (ia.type !== "SCALAR" || ia.componentType !== 5126) refuse(`animation ${i} key times must be plain floats`);
      if (oa.count !== ia.count * (interp === "CUBICSPLINE" ? 3 : 1) && oa.type !== "SCALAR") refuse(`animation ${i} sampler ${k} has the wrong number of values`);
      keys += ia.count;
      if (keys > lim.maxAnimationKeys) refuse(`the animations have more than ${lim.maxAnimationKeys} keys`);
      return { input, output, interp: interp as Interp };
    });
    const channels: ChannelDef[] = [];
    let morph = false;
    const chs = arr(an.channels, `animation ${i} channels`);
    channelCount += chs.length;
    if (channelCount > lim.maxAnimationChannels) refuse(`the animations have more than ${lim.maxAnimationChannels} channels`);
    for (const ch of chs) {
      if (!isObj(ch) || !isObj(ch.target)) return refuse(`animation ${i} has a malformed channel`);
      const sampler = samplers[idx(ch.sampler, samplers.length, `animation ${i} channel`)]!;
      const target = ch.target as J;
      if (target.node === undefined) continue;
      const node = idx(target.node, nodes.length, `animation ${i} target`);
      // Scale is read too: a skeleton's clip plays its joints' sizes, and a clip scaling a node that is not a joint is refused.
      if (target.path === "rotation" || target.path === "translation" || target.path === "scale") {
        const want = target.path === "rotation" ? "VEC4" : "VEC3";
        if (accessors[sampler.output]!.type !== want) refuse(`animation ${i} ${target.path} values have the wrong shape`);
        channels.push({ node, path: target.path, sampler });
      } else if (target.path === "weights") morph = true;
    }
    let id = typeof an.name === "string" && an.name.length > 0 && an.name.length <= 120 ? an.name : `clip-${i}`;
    if (seenIds.has(id)) {
      const stem = String(an.name ?? "clip").slice(0, 100);
      let k = nextSuffix.get(stem) ?? 2;
      while (seenIds.has(`${stem} (${k})`)) k++;
      id = `${stem} (${k})`;
      nextSuffix.set(stem, k + 1);
    }
    seenIds.add(id);
    return { id, keys: Math.max(0, ...samplers.map((x) => accessors[x.input]!.count)), channels, morph };
  });

  // Bounds and calibration: bottom centre to the origin, facing +Z (glTF convention, noted).
  const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) for (let c = 0; c < 3; c++) { min[c] = Math.min(min[c]!, p[c]!); max[c] = Math.max(max[c]!, p[c]!); }
  // A posed shape is all a pose query asks for: it is measured as drawn, before anything that needs the rest (a pose
  // may size a part, or the whole figure, to nothing, and a parent posed at no size has no inverse).
  if (pose && !out) {
    const none = { digest: "", modelToMember: { positionM: [0, 0, 0] as Vec3, rotation: [0, 0, 0, 1] as Quat }, nativeHeight: max[1] - min[1], bounds: { min, max }, supportPoints: [], rig: { status: "none" as const }, clipIds: [], triangles };
    return { profile: none, report: { bytes: bytes.length, triangles, vertices, joints: 0, textures, texturePixels: pixels, clips: [], notes }, motion: { digest: "", clips: [] } };
  }
  const height = max[1] - min[1];
  if (!(height > 1e-6)) refuse("the model has no height");
  const T: Vec3 = [-(min[0] + max[0]) / 2, -min[1], -(min[2] + max[2]) / 2];
  const shift = (p: Vec3): Vec3 => [p[0] + T[0], p[1] + T[1], p[2] + T[2]];
  const low = pts.filter((p) => p[1] <= min[1] + 0.01 * height);
  const dirs = Array.from({ length: 8 }, (_, k) => [Math.cos((k * Math.PI) / 4), Math.sin((k * Math.PI) / 4)] as const);
  const support = [...new Set(dirs.map((d) => low.reduce((a, b) => (b[0] * d[0] + b[2] * d[1] > a[0] * d[0] + a[2] * d[1] ? b : a))))].map(shift);

  let rig: AssetProfile["rig"] = { status: "none" };
  /** Joint names repeat: the skeleton cannot be matched to clips by name. */
  let sharedNames = false;
  const used = [...new Set(nodes.flatMap((n) => ((n as J).skin !== undefined && (n as J).mesh !== undefined ? [(n as J).skin as number] : [])))];
  if (used.length) {
    const si = used.reduce((a, b) => (skinData[b]!.joints.length > skinData[a]!.joints.length ? b : a));
    if (used.length > 1) notes.push("the model has more than one skin; the largest is used");
    const skin = skinData[si]!;
    const jointSet = new Map(skin.joints.map((n, k) => [n, k]));
    const skel: SkeletonInput = {
      joints: skin.joints.map((n, k) => {
        let p = parent[n] ?? null;
        while (p !== null && !jointSet.has(p)) p = parent[p] ?? null;
        const pj = p === null ? null : jointSet.get(p)!;
        const wj = world[n] ?? refuse("a joint is not part of the scene");
        const lm = pj === null ? wj : mmul(minvert(world[p!]!) ?? refuse("a joint has a collapsed transform"), wj);
        const d = mdecompose(lm);
        const given = typeof (nodes[n] as J).name === "string" ? String((nodes[n] as J).name).slice(0, 120) : "";
        const name = given.length ? given : `joint-${k}`;
        return { name, parent: pj, translation: d.t, rotation: d.q, scale: d.s, inverseBind: skin.ibm[k]! };
      }),
      weighted: weighted.get(si),
    };
    rig = detectRig(skel, { modelToMember: { positionM: T, rotation: [0, 0, 0, 1] }, nativeHeight: height });
    sharedNames = new Set(skel.joints.map((j) => j.name)).size !== skel.joints.length;
    notes.push("the model is assumed to face +Z, the glTF convention");
  }
  const jointCount = rig.status === "ready" ? rig.rig.joints.length : rig.status === "detected" ? rig.jointCount : 0;

  // Clips: sampled at a fixed 24 fps into rig-local joint poses, for calibrated figures and for any other skeleton the
  // stage understands (rig.skeleton). Every clip that cannot play is listed with its reason.
  // A pose or floor query reads no digest; a caller that has just hashed the bytes passes theirs.
  const digest = known ?? (pose || out ? "" : sha256(bytes));
  const sampled: ClipSamples[] = [];
  const clips: GlbReport["clips"] = [];
  let budget = lim.maxClipSamples;
  const readCache = new Map<number, Float64Array>();
  const checkedTimes = new Set<number>();
  const readOnce = (ai: number) => { let v = readCache.get(ai); if (!v) { v = read(ai); readCache.set(ai, v); } return v; };
  const ready = rig.status === "ready" ? rig.rig : null;
  const skeleton = rig.status === "detected" ? rig.skeleton ?? null : null;
  /** The joints clips drive: the calibrated figure's, or the understood skeleton's. */
  const poseJoints: readonly Joint[] | null = ready?.joints ?? skeleton?.joints ?? null;
  /** The joint whose height a looping clip must come back to (its sideways travel is dropped). */
  const travelJoint = ready ? ready.pelvis : skeleton ? skeleton.anchor : 0;
  const skinJoints = poseJoints ? skinData[used.reduce((a, b) => (skinData[b]!.joints.length > skinData[a]!.joints.length ? b : a))]!.joints : [];
  const uniqueNames = poseJoints ? new Set(poseJoints.map((j) => j.name)).size === poseJoints.length : false;
  /** Why no clip of this model can play, or null when they may. */
  const noClips = rig.status === "none" ? "the model has no skeleton to play it on"
    : !poseJoints ? (sharedNames ? "two joints of the skeleton share a name, so the clip cannot be matched to joints" : `the skeleton cannot be posed: ${(rig.status === "detected" ? rig.reasons[0] : undefined)?.replace(/\.$/, "") ?? "it is not understood"}`)
    : !uniqueNames ? "two joints share a name, so the clip cannot be matched to joints" : null;
  if (clipDefs.length && noClips) notes.push(`no clip can play: ${noClips}`);
  const refused: RefusedClip[] = [];
  const restGlobals = poseJoints ? globals(poseJoints) : [];
  /** One output's keys, read once however many channels share it: how many, whether all are the same, and cubic tangents. */
  type Keys = { vals: Float64Array; n: number; stride: number; at: number; same: boolean; flat: boolean };
  const outputs = new Map<string, Keys>();
  const keysOf = (c: ChannelDef): Keys => {
    const cubic = c.sampler.interp === "CUBICSPLINE", dims = c.path === "rotation" ? 4 : 3, id = `${c.sampler.output} ${dims} ${cubic}`;
    const known = outputs.get(id);
    if (known) return known;
    const vals = readOnce(c.sampler.output), stride = (cubic ? 3 : 1) * dims, at = cubic ? dims : 0, n = Math.floor(vals.length / stride);
    let same = true, flat = true;
    for (let k = 0; k < n && flat; k++) for (let d = 0; d < dims; d++) {
      const o = k * stride + d;
      if (vals[o + at] !== vals[at + d]) same = false;
      if (cubic && (Math.abs(vals[o]!) > 1e-9 || Math.abs(vals[o + 2 * dims]!) > 1e-9)) flat = false;
    }
    const out = { vals, n, stride, at, same, flat };
    outputs.set(id, out);
    return out;
  };
  const held = new Map<string, boolean>();
  let compared = 0;
  /**
   * Every key of a channel is the node's rest value (tangents of cubic keys must be zero). Each key is held to the same
   * tolerance: a drift of any size could be a visible move under a large parent scale. The answer is kept per output
   * and rest value, and the numbers compared share the file's reading limit, so shared outputs cannot multiply the work.
   */
  /**
   * Does a scale channel keep the joint's rest size, within 1e-4 of it (exporters write float noise on every bone),
   * everywhere it plays, not only at its keys? Between two cubic keys the curve leaves the line joining them by at most
   * 4/27 of the key interval times the two tangents' sizes: when that and the keys' own distance from rest are within
   * the tolerance, the segment is; otherwise the curve is measured at its exact turning points (cubicTurns). A channel
   * that keeps the size is noise: it is not played and does not count towards the clip's length. Read once per output,
   * key times and rest size, however many joints share them.
   */
  const sizeKept = new Map<string, boolean>();
  const keepsSize = (c: ChannelDef): boolean => {
    const { vals, n, stride, at } = keysOf(c);
    const cubic = c.sampler.interp === "CUBICSPLINE";
    const s = mdecompose(local[c.node]!).s;
    const id = `${c.sampler.output} ${cubic ? c.sampler.input : ""} ${stride} ${s.join(" ")}`, known = sizeKept.get(id);
    if (known !== undefined) return known;
    const times = cubic ? readOnce(c.sampler.input) : null;
    const off = (k: number, i: number) => Math.abs(vals[k * stride + at + i]! - s[i]!);
    let kept = true;
    for (let k = 0; k < n && kept; k++) {
      for (let i = 0; i < 3 && kept; i++) {
        const tol = 1e-4 * Math.abs(s[i]!);
        if (!(off(k, i) <= tol)) kept = false;
        else if (times && k + 1 < n) {
          const dt = times[k + 1]! - times[k]!, out = vals[k * stride + 6 + i]!, into = vals[(k + 1) * stride + i]!;
          if (Math.max(off(k, i), off(k + 1, i)) + (4 / 27) * Math.abs(dt) * (Math.abs(out) + Math.abs(into)) <= tol) continue;
          const turns = cubicTurns(vals[k * stride + at + i]!, dt * out, vals[(k + 1) * stride + at + i]!, dt * into);
          if (!turns.every((x) => Math.abs(x.v - s[i]!) <= tol)) kept = false;
        }
      }
    }
    sizeKept.set(id, kept);
    return kept;
  };
  /**
   * How a size curve fares between the stage's frames (`frames`, the clip's sample times), which the stage joins with
   * straight lines. "turn": the curve swings further than LOST_SWING_OF_SIZE of the joint's size (its rest or its
   * largest key on that axis) beyond both frames either side of it, at a cubic curve's exact turning point or at a
   * cubic key: a swing no frame shows, so the clip is refused. "key": anywhere else the curve leaves the line the frames
   * draw by more than that (a linear key between frames, or a cubic curve that rises or falls faster than the frames
   * follow), judged at the exact extremes of the curve minus the line on every piece between neighbouring frames and
   * keys: the clip is kept and a note says so (dropped, but never silently). Results are kept per sampler and frame grid.
   */
  const swingSeen = new Map<string, "turn" | "key" | null>(), flipSeen = new Map<string, boolean>();
  const lostSwing = (c: ChannelDef, frames: readonly number[]): "turn" | "key" | null => {
    const interp = c.sampler.interp;
    if (interp !== "CUBICSPLINE" && interp !== "LINEAR") return null;
    const id = `${c.sampler.input} ${c.sampler.output} ${interp} ${c.node} ${frames[0]} ${frames.length} ${frames[frames.length - 1]}`, known = swingSeen.get(id);
    if (known !== undefined) return known;
    const cubic = interp === "CUBICSPLINE", stride = cubic ? 9 : 3, at = cubic ? 3 : 0;
    const ti = readOnce(c.sampler.input), vals = readOnce(c.sampler.output), n = Math.min(ti.length, Math.floor(vals.length / stride)), rest = mdecompose(local[c.node]!).s;
    const ref = [0, 1, 2].map((i) => { let r = Math.abs(rest[i]!); for (let k = 0; k < n; k++) r = Math.max(r, Math.abs(vals[k * stride + at + i]!)); return r; });
    const sampled = frames.map((t) => sampleChannel(ti, vals, 3, interp, t, false));
    const last = frames.length - 1;
    // The frame interval holding t (frames[lo] <= t < frames[lo + 1]), or -1 outside them.
    const slot = (t: number): number => {
      if (!(t >= frames[0]! && t < frames[last]!)) return -1;
      let lo = 0, hi = last;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (frames[m]! <= t) lo = m; else hi = m; }
      return lo;
    };
    const line = (lo: number, t: number, i: number): number => {
      const a = sampled[lo]![i]!, b = sampled[lo + 1]![i]!, span = frames[lo + 1]! - frames[lo]!;
      return span > 0 ? a + ((b - a) * (t - frames[lo]!)) / span : a;
    };
    const beyond = (lo: number, v: number, i: number): boolean =>
      Math.max(Math.min(sampled[lo]![i]!, sampled[lo + 1]![i]!) - v, v - Math.max(sampled[lo]![i]!, sampled[lo + 1]![i]!)) > LOST_SWING_OF_SIZE * ref[i]!;
    const far = (lo: number, t: number, v: number, i: number): boolean => Math.abs(v - line(lo, t, i)) > LOST_SWING_OF_SIZE * ref[i]!;
    let lost: "turn" | "key" | null = null;
    scan: for (let k = 0; k < n; k++) for (let i = 0; i < 3; i++) {
      const tk = ti[k]!, vk = vals[k * stride + at + i]!, lo = slot(tk);
      if (lo >= 0 && tk > frames[lo]!) {
        if (cubic && beyond(lo, vk, i)) { lost = "turn"; break scan; }
        if (far(lo, tk, vk, i)) lost = "key";
      }
      if (!cubic || k + 1 >= n) continue;
      const t1 = ti[k + 1]!, dt = t1 - tk, p0 = vk, p1 = vals[(k + 1) * 9 + 3 + i]!, m0 = dt * vals[k * 9 + 6 + i]!, m1 = dt * vals[(k + 1) * 9 + i]!;
      for (const x of cubicTurns(p0, m0, p1, m1)) {
        const t = tk + x.f * dt, l = slot(t);
        if (l >= 0 && beyond(l, x.v, i)) { lost = "turn"; break scan; }
      }
      if (lost) continue;
      // The curve minus the line on each piece of this key interval between frames: a cubic (a line taken from a
      // cubic is one), whose extremes are its own turning points, found exactly.
      for (let l = Math.max(slot(tk), 0); l < last && frames[l]! < t1; l++) {
        const u0 = Math.max(tk, frames[l]!), u1 = Math.min(t1, frames[l + 1]!);
        if (!(u1 > u0)) continue;
        const L0 = line(l, tk, i), s = line(l, t1, i) - L0;
        for (const x of cubicTurns(p0 - L0, m0 - s, p1 - L0 - s, m1 - s)) {
          const t = tk + x.f * dt;
          if (t > u0 && t < u1 && Math.abs(x.v) > LOST_SWING_OF_SIZE * ref[i]!) { lost = "key"; break; }
        }
        if (lost) break;
      }
    }
    swingSeen.set(id, lost);
    return lost;
  };
  const holdsRest = (c: ChannelDef): boolean => {
    const { vals, n, stride, at, same, flat } = keysOf(c);
    if (!n) return true;
    if (!flat) return false;
    const d = mdecompose(local[c.node]!), turn = c.path === "rotation", rest: readonly number[] = turn ? d.q : c.path === "translation" ? d.t : d.s;
    const near = 1e-6 * Math.max(1, Math.hypot(rest[0]!, rest[1]!, rest[2]!));
    const holds = (k: number): boolean => {
      const o = k * stride + at;
      return turn ? !(qangle([vals[o]!, vals[o + 1]!, vals[o + 2]!, vals[o + 3]!], d.q) > 1e-6)
        : !(Math.hypot(vals[o]! - rest[0]!, vals[o + 1]! - rest[1]!, vals[o + 2]! - rest[2]!) > near);
    };
    if (!holds(0)) return false;
    if (same) return true;
    const id = `${c.sampler.output} ${stride} ${rest.join(" ")}`, known = held.get(id);
    if (known !== undefined) return known;
    let all = true;
    for (let k = 1; k < n && all; k++) {
      compared += turn ? 4 : 3;
      if (compared > lim.maxDecodedValues) refuse(`the GLB needs more than ${lim.maxDecodedValues} numbers compared to check the parts that are not joints`);
      all = holds(k);
    }
    held.set(id, all);
    return all;
  };
  const jointOfNode = new Map(skinJoints.map((n, k) => [n, k]));
  /** The nodes between a rig joint's node and its parent joint's (or the scene, for a root), as one matrix: folded into the joint's samples. */
  const foldedAbove = (n: number): Mat4 => {
    const rj = poseJoints![jointOfNode.get(n)!]!, pNode = parent[n] ?? null, pj = rj.parent === null ? null : skinJoints[rj.parent]!;
    return pNode === null ? [...M_IDENTITY] : pj === null ? world[pNode]! : mmul(minvert(world[pj]!) ?? refuse("a joint has a collapsed transform"), world[pNode]!);
  };
  /** Does a matrix scale every direction alike, unmirrored? Then a joint's sizes below it stay on the joint's own axes. */
  const evenly = (m: readonly number[]): boolean => {
    const { most, least } = stretch(m), det = m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) - m[4]! * (m[1]! * m[10]! - m[2]! * m[9]!) + m[8]! * (m[1]! * m[6]! - m[2]! * m[5]!);
    return det > 0 && most - least <= 1e-6 * most;
  };
  // Clips that change no size are admitted first and size clips from the budget left, so size clips (sampled on every
  // frame for every joint they touch) never crowd out a clip that plays without them; what is kept, refused and said
  // stays in the file's order.
  type Judged = { notes: string[]; refused: RefusedClip[]; clips: GlbReport["clips"]; sampled: ClipSamples[] };
  const verdicts = new Map<ClipDef, Judged>();
  const changesSize = (cd: ClipDef) => !!skeleton && !noClips && cd.channels.some((c) => jointOfNode.has(c.node) && c.path === "scale" && !keepsSize(c));
  for (const cd of [...clipDefs.filter((x) => !changesSize(x)), ...clipDefs.filter(changesSize)]) {
    const buf: Judged = { notes: [], refused: [], clips: [], sampled: [] };
    verdicts.set(cd, buf);
    let usable = false, durationS = 0;
    if (noClips) {
      buf.refused.push({ id: cd.id, reason: noClips });
      buf.clips.push({ id: cd.id, keys: cd.keys, durationS: 0, usable: false });
      continue;
    }
    // A skeleton plays the scale channels that change a joint's size (keys that hold the rest size are harmless and
    // left out, as before). A calibrated figure plays no scale keys, as before, and says so when it leaves sizes out.
    const sizing = cd.channels.filter((c) => jointOfNode.has(c.node) && c.path === "scale" && !keepsSize(c));
    const chans = cd.channels.filter((c) => jointOfNode.has(c.node) && c.path !== "scale").concat(skeleton ? sizing : []);
    let start = Infinity, end = -Infinity;
    for (const c of chans) {
      const times = readOnce(c.sampler.input);
      // Each key-time accessor is checked once, however many channels share it.
      if (!checkedTimes.has(c.sampler.input)) {
        for (let k = 1; k < times.length; k++) if (!(times[k]! > times[k - 1]!)) refuse(`clip "${cd.id}" has key times that do not increase`);
        checkedTimes.add(c.sampler.input);
      }
      start = Math.min(start, times[0]!); end = Math.max(end, times[times.length - 1]!);
    }
    // On the 1e-9 grid the snapshot stores, so the frame count below is the one the snapshot recomputes.
    if (chans.length) durationS = normNumber(end - start);
    // A clip that moves a node which is not a joint (an Armature, a group) would move the whole figure or part of it in
    // a way the stage cannot play. It is refused plainly rather than played without that part. Channels that only
    // hold the node's rest value are harmless and allowed.
    const moved = cd.channels.find((c) => !jointOfNode.has(c.node) && !holdsRest(c));
    // Morph (shape key) weights are not played yet. Playing the clip without them would show a different motion
    // than the file's, so the clip is left out and said so.
    if (cd.morph) {
      buf.notes.push(`clip "${cd.id}" changes the shape of a mesh (morph weights), which the stage cannot play yet, so the clip was left out`);
      buf.refused.push({ id: cd.id, reason: "it changes the shape of a mesh (morph weights), which the stage cannot play yet" });
      buf.clips.push({ id: cd.id, keys: cd.keys, durationS: 0, usable: false });
      continue;
    }
    // A size is played only as the file has it, on the joint's own axes: a negative size (a mirrored joint) is refused,
    // and so is a size on a joint below a node between joints that is itself stretched unevenly or mirrored (the
    // joint's axes would not be the ones its size is keyed on). Judged on the numbers as read, keys and tangents.
    const mirrored = skeleton ? sizing.find((c) => {
      const id = `${c.sampler.input} ${c.sampler.output} ${c.sampler.interp}`, known = flipSeen.get(id);
      if (known !== undefined) return known;
      const flips = flipsSize(c);
      flipSeen.set(id, flips);
      return flips;
    }) : undefined;
    function flipsSize(c: ChannelDef): boolean {
      const { vals, n, stride, at } = keysOf(c);
      for (let k = 0; k < n; k++) for (let i = 0; i < 3; i++) if (!(vals[k * stride + at + i]! >= 0)) return true;
      // Between cubic keys, at the curve's exact lowest points: a dip below zero between two frames is never sampled.
      if (c.sampler.interp === "CUBICSPLINE") {
        const ti = readOnce(c.sampler.input);
        for (let k = 0; k + 1 < n && k + 1 < ti.length; k++) for (let i = 0; i < 3; i++) {
          const dt = ti[k + 1]! - ti[k]!;
          if (cubicTurns(vals[k * stride + at + i]!, dt * vals[k * stride + 6 + i]!, vals[(k + 1) * stride + at + i]!, dt * vals[(k + 1) * stride + i]!).some((x) => !(x.v >= 0))) return true;
        }
      }
      return false;
    };
    const skewed = skeleton && !mirrored ? sizing.find((c) => !evenly(foldedAbove(c.node))) : undefined;
    if (moved) {
      const nm = isObj(nodes[moved.node]) && typeof (nodes[moved.node] as J).name === "string" ? String((nodes[moved.node] as J).name).slice(0, 60) : `node ${moved.node}`;
      buf.notes.push(`clip "${cd.id}" moves "${nm}", which is not a joint of the figure; the stage cannot play that, so the clip was left out`);
      buf.refused.push({ id: cd.id, reason: `it moves "${nm}", which is not a joint of the skeleton` });
      buf.clips.push({ id: cd.id, keys: cd.keys, durationS: 0, usable: false });
      continue;
    }
    if (mirrored || skewed) {
      const why = mirrored ? "gives a joint a negative size (mirrors it)" : "changes the size of a joint under a node that is stretched unevenly";
      buf.notes.push(`clip "${cd.id}" ${why}, which the stage cannot play truthfully, so the clip was left out`);
      buf.refused.push({ id: cd.id, reason: `it ${why}, which the stage cannot play truthfully` });
      buf.clips.push({ id: cd.id, keys: cd.keys, durationS: 0, usable: false });
      continue;
    }
    if (ready && sizing.length) buf.notes.push(`clip "${cd.id}" changes the size of a joint; a calibrated figure plays its clips without their size keys`);
    const leftOut = (note: string, reason: string) => { buf.notes.push(note); buf.refused.push({ id: cd.id, reason }); };
    if (cd.keys <= 1) leftOut(`clip "${cd.id}" has a single frame and cannot perform`, "it has a single frame, so it never changes the pose");
    else if (!chans.length) leftOut(`clip "${cd.id}" moves no joint of the figure`, "it moves no joint of the skeleton");
    else if (!(durationS > 1e-6)) leftOut(`clip "${cd.id}" has all its keys at one instant and cannot perform`, "all its keys fall at one instant, so it never changes the pose");
    else {
      const frames = clipFrameCount(durationS);
      const jointIdx = [...new Set(chans.map((c) => jointOfNode.get(c.node)!))].sort((a, b) => a - b);
      // STEP keys are kept beside the samples and charged with them, counted before any of them is read or judged.
      const stepped = new Map<string, number>();
      for (const c of chans) { const k = `${c.node}|${c.path}`; if (c.sampler.interp === "STEP") stepped.set(k, readOnce(c.sampler.input).length); else stepped.delete(k); }
      const stepKeys = [...stepped.values()].reduce((n, x) => n + x, 0);
      if (frames * jointIdx.length + stepKeys > budget) leftOut(`clip "${cd.id}" is too long to keep and was skipped`, "it is too long: the model's clips together are over the sample budget");
      else {
        // The last instant is the exact source end, not start + the rounded duration: rounding can land just before
        // the final key, which a STEP channel would then never reach.
        const times = Array.from({ length: frames }, (_, k) => (k === frames - 1 ? end : Math.min(start + k / CLIP_FPS, end)));
        let overshoot = false;
        // A size curve whose swing falls between the stage's frames (see lostSwing).
        const swings = sizing.filter((c) => chans.includes(c)).map((c) => lostSwing(c, times));
        const lost = swings.includes("turn"), shortKey = !lost && swings.includes("key");
        const joints: ClipJoint[] = jointIdx.map((j) => {
          const n = skinJoints[j]!, rj = poseJoints![j]!;
          // Fold the non-joint nodes between this joint and its parent joint into the sample (as rest calibration did).
          const A = foldedAbove(n);
          const { q: qA, s: sA } = mdecompose(A);
          const out: { joint: string; rotation?: number[]; translation?: number[]; scale?: number[]; steps?: { rotation?: ClipSteps; translation?: ClipSteps; scale?: ClipSteps } } = { joint: rj.name };
          for (const path of ["rotation", "translation", "scale"] as const) {
            const c = [...chans].reverse().find((x) => x.node === n && x.path === path);
            if (!c) continue;
            const ti = readOnce(c.sampler.input), vals = readOnce(c.sampler.output), dims = path === "rotation" ? 4 : 3;
            if (vals.length < ti.length * dims * (c.sampler.interp === "CUBICSPLINE" ? 3 : 1)) refuse(`clip "${cd.id}" has too few values`);
            const flat: number[] = [];
            // A size is the node's own times the even scale of the nodes folded in above it (see `skewed`).
            const fold = (v: number[]): number[] => (path === "rotation" ? [...qnorm(qmul(qA, v as unknown as Quat))] : path === "scale" ? v.map((x) => x * sA[0]) : [...mpoint(A, v as unknown as Vec3)]);
            // A STEP channel also keeps its keys: it holds each until the next key's own time, which may fall between
            // two of the stage's frames (see ClipSteps). Its samples are those keys as the evaluator applies them: a
            // key is reached at a sample in its tick or after it (see tickOf), so a 32-bit key time a hair after a
            // whole frame is that frame, in the samples as on the stage.
            const step = c.sampler.interp === "STEP" ? { at: [] as number[], values: [] as number[] } : null;
            if (step) for (let k = 0; k < ti.length; k++) {
              step.at.push(normNumber(ti[k]! - start));
              for (const x of fold(sampleChannel(ti, vals, dims, "STEP", ti[k]!, path === "rotation"))) { if (!Number.isFinite(x)) refuse(`clip "${cd.id}" produced a value that is not a number`); step.values.push(x); }
            }
            let reachedKey = 0;
            for (const t of times) {
              let r: number[];
              if (step) {
                while (reachedKey + 1 < step.at.length && tickOf(step.at[reachedKey + 1]!) <= tickOf(t - start)) reachedKey++;
                r = step.values.slice(dims * reachedKey, dims * reachedKey + dims);
              } else r = fold(sampleChannel(ti, vals, dims, c.sampler.interp, t, path === "rotation"));
              for (const x of r) { if (!Number.isFinite(x)) refuse(`clip "${cd.id}" produced a value that is not a number`); flat.push(x); }
              // A cubic size curve can swing below zero between keys that are not: that would mirror the joint too.
              if (path === "scale" && r.some((x) => x < 0)) overshoot = true;
            }
            out[path] = flat;
            if (step) (out.steps ??= {})[path] = step;
          }
          return out;
        });
        // Loops: first and last poses match. Root and pelvis offsets are compared by height only (the stage drops
        // horizontal travel and keeps the height).
        const travel = new Set([travelJoint, ...poseJoints!.flatMap((j, k) => (j.parent === null ? [k] : []))]);
        const byName = new Map(poseJoints!.map((j, k) => [j.name, k]));
        const L = frames - 1;
        // A skeleton's clip (not a figure's) is judged on the pose the stage shows and on the numbers stored.
        const judged = skeleton ? judgeSkeletonClip(skeleton, [0, 0, 0, 1], height, joints, frames) : null;
        const loops = judged ? judged.loops : joints.every((cj) => {
          const k = byName.get(cj.joint)!;
          if (cj.rotation) {
            const a = cj.rotation.slice(0, 4) as unknown as Quat, b = cj.rotation.slice(4 * L, 4 * L + 4) as unknown as Quat;
            if ((qangle(a, b) * 180) / Math.PI > CLIP_LOOP_TOLERANCE.rotationDeg) return false;
          }
          if (cj.translation && !travel.has(k)) {
            const p = poseJoints![k]!.parent, sc = p === null ? 1 : restGlobals[p]!.scale;
            const d = Math.hypot(...[0, 1, 2].map((c) => cj.translation![c]! - cj.translation![3 * L + c]!)) * sc;
            if (d > CLIP_LOOP_TOLERANCE.offsetOfHeight * height) return false;
          }
          return true;
        }) && (() => {
          // On the pose the stage shows: the pelvis's sideways travel is dropped (the stage pins it over its rest place
          // and keeps the clip's height), and nothing else is. So every joint, the pelvis's height and any travel of a
          // second root or of a joint beside the pelvis included, must come back to where it started for the clip to
          // loop without a jump.
          const below = new Set([travelJoint]);
          for (const k of topoOrder(poseJoints!.map((j) => j.parent)) ?? []) { const p = poseJoints![k]!.parent; if (p !== null && below.has(p)) below.add(k); }
          const rest = restGlobals[travelJoint]!.pos;
          const at = (f: number): Vec3[] => {
            const locals = poseJoints!.map((j) => ({ positionM: j.restLocal.positionM, rotation: j.restLocal.rotation }));
            for (const cj of joints) {
              const k = byName.get(cj.joint)!;
              if (cj.rotation) locals[k] = { ...locals[k]!, rotation: cj.rotation.slice(4 * f, 4 * f + 4) as unknown as Quat };
              if (cj.translation) locals[k] = { ...locals[k]!, positionM: cj.translation.slice(3 * f, 3 * f + 3) as unknown as Vec3 };
            }
            const g = globals(poseJoints!, locals), p = g[travelJoint]!.pos, shift: Vec3 = [rest[0] - p[0], 0, rest[2] - p[2]];
            return g.map((x, k) => (below.has(k) ? add(x.pos, shift) : x.pos));
          };
          const a = at(0), b = at(L);
          return a.every((x, k) => dist(x, b[k]!) <= CLIP_LOOP_TOLERANCE.offsetOfHeight * height);
        })();
        // A skeleton that is not a calibrated figure plays only clips that move: one that holds a single pose for its
        // whole length would leave it sliding stiffly, and a figure that is ready keeps its earlier rule.
        if (overshoot) leftOut(`clip "${cd.id}" gives a joint a negative size (mirrors it) between its keys, which the stage cannot play truthfully, so the clip was left out`, "it gives a joint a negative size (mirrors it), which the stage cannot play truthfully");
        else if (lost) leftOut(`clip "${cd.id}" changes the size of a joint between the stage's frames by more than ${LOST_SWING_OF_SIZE * 100}%, a swing no frame would show, so the clip was left out`, `it changes the size of a joint between the stage's frames (a swing of more than ${LOST_SWING_OF_SIZE * 100}% that no frame shows), which the stage cannot play truthfully`);
        else if (judged?.still) leftOut(`clip "${cd.id}" holds one pose and never moves`, "it holds one pose for its whole length, so it never changes the pose");
        // The stepped keys it keeps are stored and evaluated beside its samples, so they are charged to the budget too.
        else if (frames * jointIdx.length + stepKeysOf(joints) > budget) leftOut(`clip "${cd.id}" is too long to keep and was skipped`, "it is too long: the model's clips together are over the sample budget");
        else {
          budget -= frames * jointIdx.length + stepKeysOf(joints);
          if (shortKey) buf.notes.push(`clip "${cd.id}" changes the size of a joint faster than the stage's frames follow: between two frames it is more than ${LOST_SWING_OF_SIZE * 100}% off the file's curve, which the stage joins with a straight line`);
          buf.sampled.push({ id: cd.id, fps: CLIP_FPS, frames, durationS, loops, joints });
          usable = true;
        }
      }
    }
    buf.clips.push({ id: cd.id, keys: cd.keys, durationS, usable });
  }
  for (const cd of clipDefs) {
    const v = verdicts.get(cd)!;
    notes.push(...v.notes); refused.push(...v.refused); clips.push(...v.clips); sampled.push(...v.sampled);
  }
  // A skeleton is kept in the profile only when it has a clip to play: the profile then says plainly that it can.
  if (rig.status === "detected" && rig.skeleton && !sampled.length) {
    const { skeleton: _dropped, ...rest } = rig;
    rig = rest;
  }
  return {
    profile: {
      digest,
      modelToMember: { positionM: T, rotation: [0, 0, 0, 1] },
      nativeHeight: height,
      bounds: { min: shift(min), max: shift(max) },
      supportPoints: support,
      rig,
      clipIds: sampled.map((c) => c.id),
      ...(refused.length ? { refusedClips: refused } : {}),
      triangles,
    },
    report: { bytes: bytes.length, triangles, vertices, joints: jointCount, textures, texturePixels: pixels, clips, notes },
    motion: { digest, clips: sampled },
  };
}

export type ExportGlb = {
  bytes: Uint8Array;
  /** Node name of each rig joint, in the order of the profile's rig joints (empty without a skin). */
  jointNodes: string[];
  /** Name of every node after renaming, by node index. */
  nodeNames: string[];
  /** The node's own scale, by renamed node, for every node whose scale is not 1 (the importer leaves it off bones). */
  nodeScales: Record<string, Vec3>;
};

/**
 * Prepare an inspected GLB for the export adapter: every node, mesh and material gets a safe unique name built from
 * `prefix` (so names never collide across members and never carry text from the file), and imported clips are removed
 * (all motion comes from the evaluator). The binary chunk is kept byte for byte. Refuses anything inspectGlb refuses.
 */
export function rewriteForExport(bytes: Uint8Array, prefix: string, limits: Partial<GlbLimits> = {}): { ok: true; glb: ExportGlb } | { ok: false; errors: string[] } {
  const r = inspectForExport(bytes, limits);
  return r.ok ? r.rename(prefix) : r;
}

export type Renamer = (prefix: string) => { ok: true; glb: ExportGlb } | { ok: false; errors: string[] };
/**
 * Inspect a GLB once and return the inspection with a renamer that writes the export copy for any prefix (as
 * rewriteForExport does) without reading the file again. `digest`, when given, is the SHA-256 of `bytes` the caller has
 * just computed; it is not hashed again.
 */
export function inspectForExport(
  bytes: Uint8Array,
  limits: Partial<GlbLimits> = {},
  digest?: string,
): (Extract<GlbResult, { ok: true }> & { rename: Renamer }) | { ok: false; errors: string[] } {
  const lim = limitsOf(limits);
  let read: { json: J; bin: Uint8Array };
  let checked: GlbResult;
  try {
    read = readContainer(bytes, lim);
    checked = { ok: true, ...profile(bytes, lim, { ...(digest === undefined ? {} : { digest }), parsed: read }) };
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, errors: [e.message] };
    return { ok: false, errors: [`the file could not be read safely (${e instanceof Error ? e.name : "error"})`] };
  }
  const json = forExport(read.json, true) as J;
  return { ...checked, rename: (prefix) => renamed(json, read.bin, prefix) };
}

function renamed(json: J, bin: Uint8Array, prefix: string): { ok: true; glb: ExportGlb } | { ok: false; errors: string[] } {
  if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(prefix)) return { ok: false, errors: ["the export name prefix is not a safe identifier"] };
  const nodes = arr(json.nodes, "nodes") as J[];
  const nodeNames = nodes.map((_, i) => `${prefix}_n${i}`);
  const out: J = { ...json, nodes: nodes.map((n, i) => ({ ...n, name: nodeNames[i] })) };
  if (Array.isArray(json.meshes)) out.meshes = (json.meshes as J[]).map((m, i) => ({ ...m, name: `${prefix}_mesh${i}` }));
  if (Array.isArray(json.materials)) out.materials = (json.materials as J[]).map((m, i) => ({ ...m, name: `${prefix}_mat${i}` }));
  if (Array.isArray(json.images)) out.images = (json.images as J[]).map((m, i) => ({ ...m, name: `${prefix}_img${i}` }));
  if (Array.isArray(json.skins)) out.skins = (json.skins as J[]).map((m, i) => ({ ...m, name: `${prefix}_skin${i}` }));
  if (Array.isArray(json.scenes)) out.scenes = (json.scenes as J[]).map((m, i) => ({ ...m, name: `${prefix}_scene${i}` }));
  delete out.animations;
  const skins = arr(json.skins, "skins") as J[];
  const used = [...new Set(nodes.flatMap((n) => (n.skin !== undefined && n.mesh !== undefined ? [n.skin as number] : [])))];
  let jointNodes: string[] = [];
  if (used.length) {
    const size = (s: number) => arr(skins[s]!.joints, "joints").length;
    const si = used.reduce((a, b) => (size(b) > size(a) ? b : a));
    jointNodes = (skins[si]!.joints as number[]).map((n) => nodeNames[n]!);
  }
  const nodeScales: Record<string, Vec3> = {};
  nodes.forEach((n, i) => {
    const sc: Vec3 = Array.isArray(n.matrix)
      ? (mdecompose(n.matrix as number[]).s)
      : Array.isArray(n.scale) ? [n.scale[0] as number, n.scale[1] as number, n.scale[2] as number] : [1, 1, 1];
    if (sc.some((x) => Math.abs(x - 1) > 1e-9)) nodeScales[nodeNames[i]!] = sc;
  });
  return { ok: true, glb: { bytes: packGlb(out, bin), jointNodes, nodeNames, nodeScales } };
}

function packGlb(json: J, bin: Uint8Array): Uint8Array {
  const enc = new TextEncoder().encode(JSON.stringify(json));
  const jlen = Math.ceil(enc.length / 4) * 4, blen = Math.ceil(bin.length / 4) * 4;
  const total = 12 + 8 + jlen + (bin.length ? 8 + blen : 0);
  const outBytes = new Uint8Array(total), dv = new DataView(outBytes.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, jlen, true); dv.setUint32(16, 0x4e4f534a, true);
  outBytes.set(enc, 20); outBytes.fill(0x20, 20 + enc.length, 20 + jlen);
  if (bin.length) {
    const o = 20 + jlen;
    dv.setUint32(o, blen, true); dv.setUint32(o + 4, 0x004e4942, true);
    outBytes.set(bin, o + 8);
  }
  return outBytes;
}
