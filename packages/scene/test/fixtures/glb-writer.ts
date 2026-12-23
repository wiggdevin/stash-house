// Test-only GLB writer and procedural assets. Everything is generated from plain geometry; no binaries are committed.
import { deflateSync } from "node:zlib";
import { minvert, mfromTRS, mmul, qconj, qfromTo, qmul, qnorm, qrot, sub, norm, qaxis, type Mat4 } from "../../src/math.ts";
import type { Quat, Vec3 } from "../../src/types.ts";

export type Json = Record<string, unknown>;

export class GlbBuilder {
  json: Json = { asset: { version: "2.0", generator: "stash-scene-tests" }, buffers: [], bufferViews: [], accessors: [], nodes: [], meshes: [], materials: [], scenes: [{ nodes: [] }], scene: 0 };
  private chunks: Uint8Array[] = [];
  private length = 0;

  private list(key: string): Json[] { return (this.json[key] ??= []) as Json[]; }

  view(bytes: Uint8Array): number {
    const pad = (4 - (this.length % 4)) % 4;
    if (pad) { this.chunks.push(new Uint8Array(pad)); this.length += pad; }
    this.list("bufferViews").push({ buffer: 0, byteOffset: this.length, byteLength: bytes.length });
    this.chunks.push(bytes);
    this.length += bytes.length;
    return this.list("bufferViews").length - 1;
  }
  accessor(data: Float32Array | Uint16Array | Uint32Array | Uint8Array, type: string, extra: Json = {}): number {
    const componentType = data instanceof Float32Array ? 5126 : data instanceof Uint32Array ? 5125 : data instanceof Uint16Array ? 5123 : 5121;
    const n = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type]!;
    const bv = this.view(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    const acc: Json = { bufferView: bv, componentType, count: data.length / n, type, ...extra };
    if (type === "VEC3" && data instanceof Float32Array) {
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < data.length; i += 3) for (let c = 0; c < 3; c++) { min[c] = Math.min(min[c]!, data[i + c]!); max[c] = Math.max(max[c]!, data[i + c]!); }
      acc.min = min; acc.max = max;
    }
    this.list("accessors").push(acc);
    return this.list("accessors").length - 1;
  }
  node(n: Json, root = false): number {
    this.list("nodes").push(n);
    const i = this.list("nodes").length - 1;
    if (root) ((this.json.scenes as Json[])[0]!.nodes as number[]).push(i);
    return i;
  }
  material(m: Json): number { this.list("materials").push(m); return this.list("materials").length - 1; }
  image(png: Uint8Array): number {
    const bv = this.view(png);
    this.list("images").push({ bufferView: bv, mimeType: "image/png" });
    this.list("samplers");
    if (!(this.json.samplers as Json[]).length) (this.json.samplers as Json[]).push({ magFilter: 9729, minFilter: 9729 });
    this.list("textures").push({ source: this.list("images").length - 1, sampler: 0 });
    return this.list("textures").length - 1;
  }
  mesh(m: Json): number { this.list("meshes").push(m); return this.list("meshes").length - 1; }

  build(): Uint8Array {
    const bin = new Uint8Array(Math.ceil(this.length / 4) * 4);
    let o = 0;
    for (const c of this.chunks) { bin.set(c, o); o += c.length; }
    if (this.length) (this.json.buffers as Json[]).push({ byteLength: bin.length });
    for (const k of ["materials", "meshes", "buffers", "bufferViews", "accessors"]) if (Array.isArray(this.json[k]) && !(this.json[k] as unknown[]).length) delete this.json[k];
    return packGlb(this.json, bin);
  }
}

export function packGlb(json: unknown, bin: Uint8Array | null, jsonText?: string): Uint8Array {
  let jt = new TextEncoder().encode(jsonText ?? JSON.stringify(json));
  const jpad = (4 - (jt.length % 4)) % 4;
  const j = new Uint8Array(jt.length + jpad).fill(0x20); j.set(jt); jt = j;
  const total = 12 + 8 + jt.length + (bin && bin.length ? 8 + bin.length : 0);
  const out = new Uint8Array(total), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, jt.length, true); dv.setUint32(16, 0x4e4f534a, true); out.set(jt, 20);
  if (bin && bin.length) { const o = 20 + jt.length; dv.setUint32(o, bin.length, true); dv.setUint32(o + 4, 0x004e4942, true); out.set(bin, o + 8); }
  return out;
}

// ---- PNG ---------------------------------------------------------------------------------------------------------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
export function png(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]): Uint8Array {
  const raw = new Uint8Array((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set(pixel(x, y), y * (width * 3 + 1) + 1 + x * 3);
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
    dv.setUint32(0, data.length); out.set(new TextEncoder().encode(type), 4); out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height); ihdr.set([8, 2, 0, 0, 0], 8);
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", new Uint8Array(deflateSync(raw))), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---- Geometry helpers --------------------------------------------------------------------------------------------
/** joint2: half the weight goes to this joint in a second joint-weight set (JOINTS_1 / WEIGHTS_1). w: the two weights as written instead. */
export type Box = { min: Vec3; max: Vec3; joint?: number; joint2?: number; w?: [number, number]; frame?: { origin: Vec3; rot: Quat } };
function boxGeometry(boxes: readonly Box[]) {
  const pos: number[] = [], nrm: number[] = [], uv: number[] = [], idx: number[] = [], jts: number[] = [], wts: number[] = [], jts2: number[] = [], wts2: number[] = [];
  const faces: [Vec3, Vec3[]][] = [
    [[1, 0, 0], [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]]], [[-1, 0, 0], [[0, 0, 1], [0, 1, 1], [0, 1, 0], [0, 0, 0]]],
    [[0, 1, 0], [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]]], [[0, -1, 0], [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]]],
    [[0, 0, 1], [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]]], [[0, 0, -1], [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]]],
  ];
  for (const b of boxes) for (const [n, corners] of faces) {
    const base = pos.length / 3;
    corners.forEach((c, k) => {
      let p: Vec3 = [b.min[0] + (b.max[0] - b.min[0]) * c[0], b.min[1] + (b.max[1] - b.min[1]) * c[1], b.min[2] + (b.max[2] - b.min[2]) * c[2]];
      let nn = n;
      if (b.frame) { p = add3(qrot(b.frame.rot, p), b.frame.origin); nn = qrot(b.frame.rot, n); }
      pos.push(...p); nrm.push(...nn); uv.push(k === 1 || k === 2 ? 1 : 0, k >= 2 ? 1 : 0);
      const half = b.joint2 !== undefined;
      const [w1, w2] = b.w ?? (half ? [0.5, 0.5] : [1, 0]);
      jts.push(b.joint ?? 0, 0, 0, 0); wts.push(w1, 0, 0, 0);
      jts2.push(b.joint2 ?? 0, 0, 0, 0); wts2.push(w2, 0, 0, 0);
    });
    // Winding: counter-clockwise seen from outside.
    idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }
  return { pos, nrm, uv, idx, jts, wts, jts2, wts2, twoSets: boxes.some((b) => b.joint2 !== undefined) };
}
const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

export function addBoxMesh(g: GlbBuilder, boxes: readonly Box[], material: number, skinned: boolean, withUv = false): number {
  const geo = boxGeometry(boxes);
  const attributes: Json = { POSITION: g.accessor(new Float32Array(geo.pos), "VEC3"), NORMAL: g.accessor(new Float32Array(geo.nrm), "VEC3") };
  if (withUv) attributes.TEXCOORD_0 = g.accessor(new Float32Array(geo.uv), "VEC2");
  if (skinned) { attributes.JOINTS_0 = g.accessor(new Uint8Array(geo.jts), "VEC4"); attributes.WEIGHTS_0 = g.accessor(new Float32Array(geo.wts), "VEC4"); }
  if (skinned && geo.twoSets) { attributes.JOINTS_1 = g.accessor(new Uint8Array(geo.jts2), "VEC4"); attributes.WEIGHTS_1 = g.accessor(new Float32Array(geo.wts2), "VEC4"); }
  return g.mesh({ primitives: [{ attributes, indices: g.accessor(new Uint16Array(geo.idx), "SCALAR"), material }] });
}

// ---- Humanoid figures --------------------------------------------------------------------------------------------
export type Naming = "mixamo" | "rigify" | "generic";
/** A test clip channel on a figure joint (by key, e.g. "R.upper"). Values are node-local, as glTF stores them. */
export type ClipChannelDef = { joint: string; path: "rotation" | "translation" | "weights"; interpolation?: "LINEAR" | "STEP" | "CUBICSPLINE"; times: number[]; values: number[] };
export type ClipDef = { name: string; channels: ClipChannelDef[] };
export type FigureOptions = {
  rest: "arms-out" | "arms-down"; naming: Naming; rollDeg: number; color: [number, number, number];
  /** Scale on the non-joint Armature node, with joint offsets divided by it (as centimetre rigs do). */
  unitScale?: number;
  clips?: ClipDef[];
  /** Uniform node scale on these joints (by key). Child offsets are divided by it and the binds include it, so the rest shape is unchanged. */
  jointScales?: Record<string, number>;
  /** An extra leaf joint above the head scaled to 1e-4 with a box weighted to it at full size in the bind: a part the model hides. */
  tinyLeaf?: boolean;
  /**
   * A part drawn through an extra leaf joint on the chest whose node scale is `scale`:
   * - "full": the inverse bind undoes the scale, so a box on the chest draws at full size, inside the figure's outline.
   * - "child": the same through a further joint of scale 1 / `scale` at the parent's own place.
   * - "rigid": an unskinned box on a child node of scale 1 / `scale` that is not a joint.
   * - "below": hidden (drawn `scale` times its size), with its joint under the feet.
   * - "split": the same, weighted half and half to two such joints side by side.
   * - "dust": the same, and so small that its faces have no area even at a scale of 0.0005.
   */
  through?: { part: "full" | "child" | "rigid" | "below" | "split" | "dust"; scale: number };
  /** Each box weighted half to its joint (set 0) and half to the joint's parent in a second set (JOINTS_1 / WEIGHTS_1). */
  spreadWeights?: boolean;
  /** With spreadWeights: the two weights as written, which need not add up to 1 (the root's box has the first alone). */
  weightPair?: [number, number];
  /** This many more joints in a chain above the head (keys "x0", "x1", ...), with nothing weighted to them. */
  extraJoints?: number;
};

type JDef = { key: string; parent: string | null; pos: Vec3 };
const NAMES: Record<Naming, (key: string, i: number) => string> = {
  mixamo: (k) => {
    const side = k.startsWith("L.") ? "Left" : k.startsWith("R.") ? "Right" : "";
    const base = ({ hat: "HeadTop_End", hips: "Hips", spine: "Spine", chest: "Spine1", neck: "Neck", head: "Head", clav: "Shoulder", upper: "Arm", lower: "ForeArm", hand: "Hand", tip: "HandIndex1", thigh: "UpLeg", shin: "Leg", foot: "Foot", toe: "ToeBase" } as Record<string, string>)[k.split(".").pop()!]!;
    return base === undefined ? `Pin_${k}` : `mixamorig:${side}${base}`;
  },
  rigify: (k) => ({ hat: "head_top", hips: "spine", spine: "spine.001", chest: "spine.002", neck: "neck", head: "head", clav: "shoulder", upper: "upper_arm", lower: "forearm", hand: "hand", tip: "f_index.01", thigh: "thigh", shin: "shin", foot: "foot", toe: "toe" } as Record<string, string>)[k.split(".").pop()!]! + (k.startsWith("L.") ? ".L" : k.startsWith("R.") ? ".R" : ""),
  generic: (_k, i) => (i === 0 ? "Bone" : `Bone.${String(i).padStart(3, "0")}`),
};

export function figureJoints(rest: FigureOptions["rest"]): JDef[] {
  const out: JDef[] = [
    { key: "hips", parent: null, pos: [0, 0.95, 0] },
    { key: "spine", parent: "hips", pos: [0, 1.15, 0] },
    { key: "chest", parent: "spine", pos: [0, 1.35, 0] },
    { key: "neck", parent: "chest", pos: [0, 1.5, 0] },
    { key: "head", parent: "neck", pos: [0, 1.6, 0] },
  ];
  for (const [s, sg] of [["L", 1], ["R", -1]] as const) {
    const arm: Vec3[] = rest === "arms-out" ? [[0.18, 1.45, 0], [0.46, 1.45, 0], [0.72, 1.45, 0], [0.8, 1.45, 0]] : [[0.18, 1.45, 0], [0.21, 1.17, -0.01], [0.23, 0.91, 0], [0.235, 0.83, 0]];
    const mx = (v: Vec3): Vec3 => [v[0] * sg, v[1], v[2]];
    out.push(
      { key: `${s}.clav`, parent: "chest", pos: mx([0.05, 1.45, 0]) },
      { key: `${s}.upper`, parent: `${s}.clav`, pos: mx(arm[0]!) },
      { key: `${s}.lower`, parent: `${s}.upper`, pos: mx(arm[1]!) },
      { key: `${s}.hand`, parent: `${s}.lower`, pos: mx(arm[2]!) },
      { key: `${s}.tip`, parent: `${s}.hand`, pos: mx(arm[3]!) },
      { key: `${s}.thigh`, parent: "hips", pos: mx([0.1, 0.92, 0]) },
      { key: `${s}.shin`, parent: `${s}.thigh`, pos: mx([0.1, 0.5, 0.01]) },
      { key: `${s}.foot`, parent: `${s}.shin`, pos: mx([0.1, 0.08, 0]) },
      { key: `${s}.toe`, parent: `${s}.foot`, pos: mx([0.1, 0.02, 0.12]) },
    );
  }
  return out;
}

export function makeFigureGlb(opts: FigureOptions): Uint8Array {
  const defs = figureJoints(opts.rest);
  if (opts.tinyLeaf) defs.push({ key: "hat", parent: "head", pos: [0, 1.8, 0] });
  for (let i = 0; i < (opts.extraJoints ?? 0); i++) defs.push({ key: `x${i}`, parent: i ? `x${i - 1}` : "head", pos: [0, 1.62 + 0.002 * i, 0] });
  const th = opts.through;
  const low = th?.part === "below" || th?.part === "split" || th?.part === "dust";
  if (th) defs.push({ key: "pin", parent: "chest", pos: low ? [0, -0.2, 0] : [0, 1.4, 0] });
  if (th?.part === "split") defs.push({ key: "pin3", parent: "chest", pos: [0.5, -0.2, 0] });
  if (th?.part === "child") defs.push({ key: "pin2", parent: "pin", pos: [0, 1.4, 0] });
  const own = (d: JDef) => (d.key === "hat" ? 1e-4 : d.key === "pin" || d.key === "pin3" ? th!.scale : d.key === "pin2" ? 1 / th!.scale : opts.jointScales?.[d.key] ?? 1);
  // Cumulative node scale of each joint; the bind leaves out the hidden leaf's own shrink.
  const cum: number[] = [];
  defs.forEach((d) => { const p = d.parent === null ? 1 : cum[defs.findIndex((x) => x.key === d.parent)]!; cum.push(p * own(d)); });
  const hides = (d: JDef) => d.key === "hat" || (low && d.key.startsWith("pin"));
  const bindScale = (i: number) => (hides(defs[i]!) ? cum[i]! / own(defs[i]!) : cum[i]!);
  const byKey = new Map(defs.map((d, i) => [d.key, i]));
  // Global joint orientation: identity, or local +Y along the bone plus a roll about it (a different "bone roll").
  const childOf = (i: number) => defs.findIndex((d) => d.parent === defs[i]!.key && !d.key.endsWith("clav"));
  const grot: Quat[] = defs.map((d, i) => {
    if (opts.rollDeg === 0) return [0, 0, 0, 1];
    const c = childOf(i);
    const dir = c >= 0 ? norm(sub(defs[c]!.pos, d.pos)) : [0, 1, 0] as Vec3;
    return qnorm(qmul(qaxis(dir, (opts.rollDeg * Math.PI) / 180), qfromTo([0, 1, 0], dir)));
  });
  const g = new GlbBuilder();
  const mat = g.material({ pbrMetallicRoughness: { baseColorFactor: [...opts.color, 1], metallicFactor: 0, roughnessFactor: 0.8 } });
  const nodeIdx: number[] = [];
  defs.forEach((d, i) => {
    const p = d.parent === null ? null : byKey.get(d.parent)!;
    const lt = p === null ? d.pos : qrot(qconj(grot[p]!), sub(d.pos, defs[p]!.pos));
    const lr = p === null ? grot[i]! : qnorm(qmul(qconj(grot[p]!), grot[i]!));
    const us = opts.unitScale ?? 1, ps = p === null ? 1 : cum[p]!, sc = own(d);
    nodeIdx.push(g.node({ name: NAMES[opts.naming](d.key, i), translation: lt.map((x) => x / us / ps), rotation: [...lr], ...(sc !== 1 ? { scale: [sc, sc, sc] } : {}) }));
  });
  defs.forEach((d, i) => {
    const kids = defs.flatMap((c, k) => (c.parent === d.key ? [nodeIdx[k]!] : []));
    if (kids.length) ((g.json.nodes as Json[])[nodeIdx[i]!]!).children = kids;
  });
  // Boxes along each bone, weighted fully to the bone's joint.
  const boxes: Box[] = [];
  const t = 0.05;
  defs.forEach((d, i) => {
    const c = childOf(i);
    if (d.key.endsWith("foot")) { const x = d.pos[0]; boxes.push({ min: [x - 0.05, 0, -0.05], max: [x + 0.05, 0.1, 0.16], joint: i }); return; }
    if (d.key === "head") { boxes.push({ min: [-0.1, 1.58, -0.1], max: [0.1, 1.8, 0.1], joint: i }); return; }
    if (d.key === "pin3" || /^x[0-9]+$/.test(d.key)) return;
    if (low && d.key === "pin") {
      const r = th!.part === "dust" ? 1e-4 : 0.06;
      boxes.push({ min: [-r, d.pos[1], 0], max: [r, d.pos[1] + r, r], joint: i, ...(th!.part === "split" ? { joint2: byKey.get("pin3")! } : {}) });
      return;
    }
    if (d.key === "pin" || d.key === "pin2") {
      if ((d.key === "pin2") !== (th!.part === "child") || th!.part === "rigid") return;
      boxes.push({ min: [-0.04, d.pos[1], 0], max: [0.04, d.pos[1] + 0.06, 0.04], joint: i });
      return;
    }
    if (d.key === "hat") { boxes.push({ min: [-0.06, 1.8, -0.06], max: [0.06, 1.95, 0.06], joint: i }); return; }
    if (c < 0 || d.key.endsWith("toe") || d.key.endsWith("tip")) return;
    const a = d.pos, b = defs[c]!.pos, L = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const rot = qfromTo([0, 1, 0], norm(sub(b, a)));
    const w = d.key === "hips" || d.key === "spine" || d.key === "chest" ? 0.13 : t;
    boxes.push({ min: [-w, 0, -t], max: [w, L, t], joint: i, frame: { origin: a, rot } });
  });
  // The root's box has no parent joint to share with: it is weighted to its own joint once (glTF lists a joint once).
  if (opts.spreadWeights) for (const b of boxes) { const p = defs[b.joint!]!.parent; if (p !== null) b.joint2 = byKey.get(p)!; if (opts.weightPair) b.w = p === null ? [opts.weightPair[0], 0] : opts.weightPair; }
  const mesh = addBoxMesh(g, boxes, mat, true);
  const ibms: number[] = [];
  defs.forEach((d, i) => {
    const us = opts.unitScale ?? 1;
    const bs = us * bindScale(i);
    const m = minvert(mfromTRS(d.pos, grot[i]!, [bs, bs, bs])) as Mat4;
    ibms.push(...m);
  });
  const ibmAcc = g.accessor(new Float32Array(ibms), "MAT4");
  (g.json.skins ??= []) as Json[];
  (g.json.skins as Json[]).push({ joints: nodeIdx, inverseBindMatrices: ibmAcc, skeleton: nodeIdx[0] });
  g.node({ name: "Armature", children: [nodeIdx[0]!], ...(opts.unitScale ? { scale: [opts.unitScale, opts.unitScale, opts.unitScale] } : {}) }, true);
  const body = g.node({ name: "Body", mesh, skin: 0 }, true);
  if (th?.part === "rigid") {
    const up = 1 / th.scale / (opts.unitScale ?? 1);
    const part = g.node({ name: "Brooch", mesh: addBoxMesh(g, [{ min: [-0.04, 0, 0], max: [0.04, 0.06, 0.04] }], mat, false), scale: [up, up, up] });
    ((g.json.nodes as Json[])[nodeIdx[byKey.get("pin")!]!]!).children = [part];
  }
  for (const clip of opts.clips ?? []) {
    const samplers: Json[] = [], channels: Json[] = [];
    for (const ch of clip.channels) {
      const input = g.accessor(new Float32Array(ch.times), "SCALAR", { min: [Math.min(...ch.times)], max: [Math.max(...ch.times)] });
      const output = g.accessor(new Float32Array(ch.values), ch.path === "rotation" ? "VEC4" : ch.path === "weights" ? "SCALAR" : "VEC3");
      samplers.push({ input, output, interpolation: ch.interpolation ?? "LINEAR" });
      // Morph weights target the body mesh node (the joint field is ignored for them).
      channels.push({ sampler: samplers.length - 1, target: { node: ch.path === "weights" ? body : nodeIdx[byKey.get(ch.joint)!]!, path: ch.path } });
    }
    ((g.json.animations ??= []) as Json[]).push({ name: clip.name, samplers, channels });
  }
  return g.build();
}

/** A rigid prop with a small checker texture. Its handle runs along +Y from the origin. */
export function makePropGlb(size: Vec3, color: [number, number, number], textured = true): Uint8Array {
  const g = new GlbBuilder();
  const mat = textured
    ? g.material({ pbrMetallicRoughness: { baseColorTexture: { index: g.image(png(16, 16, (x, y) => ((x >> 2) + (y >> 2)) % 2 ? [255, 255, 255] : color.map((c) => Math.round(c * 255)) as [number, number, number])) }, metallicFactor: 0, roughnessFactor: 0.7 } })
    : g.material({ pbrMetallicRoughness: { baseColorFactor: [...color, 1], metallicFactor: 0 } });
  const mesh = addBoxMesh(g, [{ min: [-size[0] / 2, 0, -size[2] / 2], max: [size[0] / 2, size[1], size[2] / 2] }], mat, false, textured);
  g.node({ name: "Prop", mesh }, true);
  return g.build();
}

/** A prop of n x n x n small boxes in a grid: 8 n^3 distinct corners (17,576 for n = 13, past 16,384). */
export function makeGridPropGlb(n: number, color: [number, number, number] = [0.6, 0.6, 0.65]): Uint8Array {
  const g = new GlbBuilder();
  const mat = g.material({ pbrMetallicRoughness: { baseColorFactor: [...color, 1], metallicFactor: 0 } });
  const boxes: Box[] = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) for (let k = 0; k < n; k++) boxes.push({ min: [i, j, k], max: [i + 0.6, j + 0.6, k + 0.6] });
  const mesh = addBoxMesh(g, boxes, mat, false);
  g.node({ name: "Grid", mesh }, true);
  return g.build();
}

/** A skinned creature that is not a humanoid: a five-joint chain. */
export function makeSnakeGlb(): Uint8Array {
  const g = new GlbBuilder();
  const mat = g.material({ pbrMetallicRoughness: { baseColorFactor: [0.3, 0.6, 0.2, 1] } });
  const n = 5, nodes: number[] = [];
  for (let i = 0; i < n; i++) nodes.push(g.node({ name: i === 0 ? "Bone" : `Bone.${String(i).padStart(3, "0")}`, translation: i === 0 ? [0, 0.1, -0.4] : [0, 0, 0.2] }));
  for (let i = 0; i < n - 1; i++) ((g.json.nodes as Json[])[nodes[i]!]!).children = [nodes[i + 1]!];
  const boxes: Box[] = Array.from({ length: n }, (_, i) => ({ min: [-0.06, 0, -0.4 + i * 0.2 - 0.1], max: [0.06, 0.2, -0.4 + i * 0.2 + 0.1], joint: i }));
  const mesh = addBoxMesh(g, boxes, mat, true);
  const ibm: number[] = [];
  for (let i = 0; i < n; i++) ibm.push(...(minvert(mfromTRS([0, 0.1, -0.4 + i * 0.2], [0, 0, 0, 1])) as Mat4));
  (g.json.skins = [{ joints: nodes, inverseBindMatrices: g.accessor(new Float32Array(ibm), "MAT4") }]);
  g.node({ name: "Armature", children: [nodes[0]!] }, true);
  g.node({ name: "Body", mesh, skin: 0 }, true);
  return g.build();
}
export { mmul };

/** Topology the importer cleans up: each case is a list of primitives over one shared strip of eight vertices.
 * Mode 4 lists triangles, 5 is a strip, 6 a fan. Counts in the comments are what Blender 5.3's importer keeps. */
export const TOPOLOGY: Record<string, { mode: number; idx: number[] }[]> = {
  duplicate: [{ mode: 4, idx: [0, 1, 2, 0, 2, 3, 0, 1, 2] }], // 3 listed, 2 kept
  duplicateTurned: [{ mode: 4, idx: [0, 1, 2, 0, 2, 3, 2, 1, 0] }], // 3 listed, 2 kept: the same corners in any order
  degenerate: [{ mode: 4, idx: [0, 1, 2, 0, 2, 3, 0, 0, 1] }], // 3 listed, 2 kept
  stripConnectors: [{ mode: 5, idx: [0, 1, 3, 2, 2, 4, 4, 5, 6, 7] }], // 8 listed, 4 kept: two strips joined by repeated indices
  fan: [{ mode: 6, idx: [0, 1, 2, 3, 0, 1] }], // 4 listed, 2 kept
  loose: [{ mode: 4, idx: [0, 1, 2, 0, 2, 3, 7, 7, 7] }], // 3 listed, 2 kept: vertex 7 is drawn by no kept face, so it has no size
  twoPrimitives: [{ mode: 4, idx: [0, 1, 2] }, { mode: 4, idx: [0, 1, 2, 0, 2, 3] }], // 3 kept: primitives do not share vertices once imported
};

/** A sheet one unit square, plus faces with no area whose corners are `far` away: they draw nothing. */
export const NO_AREA: Record<string, (far: number) => { pos: number[]; idx: number[] | null }> = {
  coincident: (y) => ({ pos: [0, y, 0, 0, y, 0, 0, y, 0], idx: [0, 1, 2] }),
  collinear: (y) => ({ pos: [0, y, 0, 0.1, y, 0, 0.3, y, 0], idx: [0, 1, 2] }),
  slanted: (y) => ({ pos: [0.1, y + 0.1, 0.1, 0.2, y + 0.2, 0.2, 0.4, y + 0.4, 0.4], idx: [0, 1, 2] }),
  unindexed: (y) => ({ pos: [0, y, 0, 0, y, 0, 0, y, 0], idx: null }),
};
export function makeNoAreaGlb(kind: keyof typeof NO_AREA, far: number, sheet = true): Uint8Array {
  const g = new GlbBuilder(), mat = g.material({ pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.8, 1], metallicFactor: 0 } });
  const prim = (pos: number[], ix: number[] | null): Json => ({ attributes: { POSITION: g.accessor(new Float32Array(pos), "VEC3") }, ...(ix ? { indices: g.accessor(new Uint16Array(ix), "SCALAR") } : {}), material: mat });
  const none = NO_AREA[kind]!(far), primitives: Json[] = [];
  if (sheet) primitives.push(prim([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], [0, 1, 2, 0, 2, 3]));
  primitives.push(prim(none.pos, none.idx));
  g.node({ name: "Sheet", mesh: g.mesh({ primitives }) }, true);
  return g.build();
}
export function makeTopologyGlb(prims: { mode: number; idx: number[] }[]): Uint8Array {
  const g = new GlbBuilder();
  const mat = g.material({ pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.8, 1], metallicFactor: 0 } });
  const pa = g.accessor(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 2, 0, 0.2, 2, 1, 0.2, 3, 0, 0.4, 3, 1, 0.4]), "VEC3");
  const mesh = g.mesh({ primitives: prims.map((p) => ({ attributes: { POSITION: pa }, indices: g.accessor(new Uint16Array(p.idx), "SCALAR"), mode: p.mode, material: mat })) });
  g.node({ name: "Sheet", mesh }, true);
  return g.build();
}

/**
 * A skinned creature that is not a humanoid, built to tell a skeleton's rest pose from its bind pose and from its first
 * animation frame: a four-joint body chain along +Z with a tail joint and an extra leaf joint (a horn).
 * - `bend`: the node rest bends the third joint by this many degrees about X while the mesh and inverse binds are
 *   straight, so the node rest pose differs from the bind pose.
 * - `tinyHorn`: the horn joint has node scale 0.0001, hiding its weighted box (a part hidden by scaling to near zero).
 * - `jointScale`: uniform node scale on the second joint (its children and their boxes scale with it).
 * - `clip`: an animation whose first frame moves the root 2.4 units down and turns the third joint 50 degrees.
 * - `blend`: the third joint's box is weighted half to it and half to the second joint, so with `bend` one vertex
 *   follows two joints bound in different poses (a mixed bind).
 */
export function makeCreatureGlb(opts: { bend?: number; tinyHorn?: boolean; jointScale?: number; clip?: boolean; blend?: boolean } = {}): Uint8Array {
  const g = new GlbBuilder();
  const mat = g.material({ pbrMetallicRoughness: { baseColorFactor: [0.6, 0.4, 0.2, 1] } });
  // Bind (and mesh) positions: body joints along +Z at height 0.3, the horn above joint 3.
  const bind: Vec3[] = [[0, 0.3, -0.45], [0, 0.3, -0.15], [0, 0.3, 0.15], [0, 0.3, 0.45], [0, 0.45, 0.15]];
  const parentOf: (number | null)[] = [null, 0, 1, 2, 2];
  const s1 = opts.jointScale ?? 1;
  const bend = qaxis([1, 0, 0], ((opts.bend ?? 0) * Math.PI) / 180);
  const nodes: number[] = [];
  bind.forEach((p, i) => {
    const par = parentOf[i]!;
    const t: Vec3 = par === null ? p : sub(p, bind[par]!);
    // A scaled parent scales the child's offset, so divide it back out: the rest joint positions stay put.
    const under = par !== null && par >= 1 ? s1 : 1;
    const n: Json = { name: ["Root", "Body", "Mid", "Tail", "Horn"][i], translation: t.map((x) => x / under) };
    if (i === 2 && opts.bend) n.rotation = [...bend];
    if (i === 1 && s1 !== 1) n.scale = [s1, s1, s1];
    if (i === 4 && opts.tinyHorn) n.scale = [1e-4, 1e-4, 1e-4];
    nodes.push(g.node(n));
  });
  bind.forEach((_, i) => { const kids = nodes.filter((__, k) => parentOf[k] === i); if (kids.length) ((g.json.nodes as Json[])[nodes[i]!]!).children = kids; });
  const boxes: Box[] = [
    { min: [-0.1, 0.2, -0.6], max: [0.1, 0.4, -0.3], joint: 0 },
    { min: [-0.1, 0.2, -0.3], max: [0.1, 0.4, 0], joint: 1 },
    { min: [-0.1, 0.2, 0], max: [0.1, 0.4, 0.3], joint: 2, ...(opts.blend ? { joint2: 1 } : {}) },
    { min: [-0.08, 0.22, 0.3], max: [0.08, 0.38, 0.6], joint: 3 },
    { min: [-0.03, 0.4, 0.1], max: [0.03, 0.7, 0.2], joint: 4 },
    { min: [-0.12, 0, -0.5], max: [0.12, 0.2, 0.5], joint: 0 },
  ];
  const mesh = addBoxMesh(g, boxes, mat, true);
  const ibm: number[] = [];
  for (const p of bind) ibm.push(...(minvert(mfromTRS(p, [0, 0, 0, 1])) as Mat4));
  g.json.skins = [{ joints: nodes, inverseBindMatrices: g.accessor(new Float32Array(ibm), "MAT4") }];
  g.node({ name: "Armature", children: [nodes[0]!] }, true);
  g.node({ name: "Body", mesh, skin: 0 }, true);
  if (opts.clip) {
    const times = g.accessor(new Float32Array([0, 1]), "SCALAR", { min: [0], max: [1] });
    const root = bind[0]!;
    const down = g.accessor(new Float32Array([root[0], root[1] - 2.4, root[2], root[0], root[1], root[2]]), "VEC3");
    const turn = g.accessor(new Float32Array([...qaxis([0, 1, 0], (50 * Math.PI) / 180), 0, 0, 0, 1]), "VEC4");
    g.json.animations = [{ name: "run", samplers: [{ input: times, output: down }, { input: times, output: turn }], channels: [{ sampler: 0, target: { node: nodes[0], path: "translation" } }, { sampler: 1, target: { node: nodes[2], path: "rotation" } }] }];
  }
  return g.build();
}

/** The same GLB with its JSON changed by `edit` (the binary chunk is kept byte for byte). */
export function editGlbJson(bytes: Uint8Array, edit: (json: Json) => void): Uint8Array {
  const dv0 = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), jl0 = dv0.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jl0))) as Json, rest = bytes.subarray(20 + jl0);
  edit(json);
  const enc = new TextEncoder().encode(JSON.stringify(json)), jl = Math.ceil(enc.length / 4) * 4;
  const out = new Uint8Array(20 + jl + rest.length), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
  dv.setUint32(12, jl, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(enc, 20); out.fill(0x20, 20 + enc.length, 20 + jl); out.set(rest, 20 + jl);
  return out;
}

/** The inverse of a translation then a uniform scale `s`, written out (too small a scale for a general inverse). */
export const invTranslateScale = (t: readonly number[], s: number): number[] => [1 / s, 0, 0, 0, 0, 1 / s, 0, 0, 0, 0, 1 / s, 0, -t[0]! / s, -t[1]! / s, -t[2]! / s, 1];

/** The same GLB with joint `k`'s inverse bind matrix (column-major, as glTF stores it) replaced in the binary chunk. */
export function withInverseBind(bytes: Uint8Array, k: number, m: readonly number[]): Uint8Array {
  const out = bytes.slice(), dv = new DataView(out.buffer), jl = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(out.subarray(20, 20 + jl))) as { skins: { inverseBindMatrices: number }[]; accessors: { bufferView: number; byteOffset?: number }[]; bufferViews: { byteOffset?: number }[] };
  const acc = json.accessors[json.skins[0]!.inverseBindMatrices]!, view = json.bufferViews[acc.bufferView]!;
  const at = 20 + jl + 8 + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0) + 64 * k;
  m.forEach((x, i) => dv.setFloat32(at + 4 * i, x, true));
  return out;
}

/**
 * A figure with a hidden part on its chest: a node that is not a joint, scaled to `scale`, between the chest and the
 * part's joint, written as a matrix or as a scale.
 */
export function withShrunkBetween(figure: Uint8Array, scale: number, as: "matrix" | "scale" | "sheared"): Uint8Array {
  return editGlbJson(figure, (j) => {
    const nodes = j.nodes as Json[], pin = nodes.findIndex((n) => n.name === "Pin_pin"), chest = nodes.find((n) => (n.children as number[] | undefined)?.includes(pin))!;
    const k = scale;
    nodes.push({ name: "Between", children: [pin], ...(as === "scale" ? { scale: [k, k, k] } : { matrix: [k, 0, 0, 0, as === "sheared" ? k / 2 : 0, k, 0, 0, 0, 0, k, 0, 0, 0, 0, 1] }) });
    chest.children = (chest.children as number[]).map((c) => (c === pin ? nodes.length - 1 : c));
    nodes[pin]!.translation = (nodes[pin]!.translation as number[]).map((x) => x / k);
  });
}
/** The same skinned figure twice, each with a skeleton of its own. */
export function twice(figure: Uint8Array): Uint8Array {
  return editGlbJson(figure, (j) => {
    const nodes = j.nodes as Json[], n = nodes.length, scene = (j.scenes as Json[])[0]!, skin = (j.skins as Json[])[0]!;
    const copy = structuredClone(nodes).map((x): Json => ({ ...x, name: `${String(x.name)}_2`, ...(x.children ? { children: (x.children as number[]).map((c) => c + n) } : {}), ...(x.skin !== undefined ? { skin: 1 } : {}) }));
    nodes.push(...copy);
    (scene.nodes as number[]).push(...(scene.nodes as number[]).map((x) => x + n));
    (j.skins as Json[]).push({ ...skin, joints: (skin.joints as number[]).map((x) => x + n), skeleton: (skin.skeleton as number) + n });
  });
}
