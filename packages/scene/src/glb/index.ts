// Self-contained GLB validation and asset profiling. Bytes in, plain results out; input is treated as hostile.
// Everything is bounded before it is read: file size, JSON size, counts, buffer ranges, decoded texture pixels.
import { sha256 } from "../hash.ts";
import { mdecompose, minvert, mmul, mfromTRS, mpoint, M_IDENTITY, type Mat4 } from "../math.ts";
import { detectRig, type SkeletonInput } from "../rig.ts";
import type { AssetProfile, Quat, Vec3 } from "../types.ts";

export type GlbLimits = {
  maxBytes: number;
  maxJsonBytes: number;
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
};
export const DEFAULT_GLB_LIMITS: GlbLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxJsonBytes: 4 * 1024 * 1024,
  maxNodes: 4096,
  maxMeshes: 512,
  maxAccessors: 16384,
  maxVertices: 1_000_000,
  maxTriangles: 1_000_000,
  maxJoints: 256,
  maxImages: 64,
  maxTextureEdge: 8192,
  maxTexturePixels: 64 * 1024 * 1024,
  maxAnimationKeys: 2_000_000,
};
export const SUPPORTED_REQUIRED_EXTENSIONS: readonly string[] = ["KHR_materials_emissive_strength", "KHR_materials_unlit", "KHR_texture_transform"];

export type GlbReport = {
  bytes: number;
  triangles: number;
  vertices: number;
  joints: number;
  textures: { width: number; height: number; mime: string }[];
  texturePixels: number;
  clips: { id: string; keys: number; durationS: number }[];
  notes: string[];
};
export type GlbResult = { ok: true; profile: AssetProfile; report: GlbReport } | { ok: false; errors: string[] };

const COMPONENT_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COUNT: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

class Refusal extends Error {}
const refuse = (msg: string): never => { throw new Refusal(msg); };

type J = Record<string, unknown>;
const isObj = (v: unknown): v is J => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown, what: string): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : refuse(`${what} is not a list`));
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
  const lim = { ...DEFAULT_GLB_LIMITS, ...limits };
  try {
    return { ok: true, ...profile(bytes, lim) };
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, errors: [e.message] };
    return { ok: false, errors: [`the file could not be read safely (${e instanceof Error ? e.name : "error"})`] };
  }
}

function profile(bytes: Uint8Array, lim: GlbLimits): { profile: AssetProfile; report: GlbReport } {
  const { json, bin } = readContainer(bytes, lim);
  const notes: string[] = [];
  const asset = json.asset;
  if (!isObj(asset) || asset.version !== "2.0") refuse("the GLB is not glTF version 2.0");
  for (const ext of arr(json.extensionsRequired, "extensionsRequired")) {
    if (typeof ext !== "string" || !SUPPORTED_REQUIRED_EXTENSIONS.includes(ext)) refuse(`the GLB needs the "${String(ext).slice(0, 60)}" extension, which this stage cannot read (compressed meshes and textures are not supported)`);
  }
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
  const read = (ai: number): Float64Array => {
    const a = accessors[ai]!, n = TYPE_COUNT[a.type]!, out = new Float64Array(a.count * n);
    if (!a.view) return out;
    const cs = COMPONENT_SIZE[a.componentType]!;
    for (let k = 0; k < a.count; k++) for (let c = 0; c < n; c++) {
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
  while (stack.length) {
    const { n, m } = stack.pop()!;
    if (world[n]) continue;
    const w = mmul(m, local[n]!);
    world[n] = w;
    for (const c of arr((nodes[n] as J).children, "children")) stack.push({ n: c as number, m: w });
  }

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
      const data = read(ai);
      ibm = joints.map((_, k) => Array.from(data.subarray(k * 16, k * 16 + 16)));
    }
    return { joints, ibm };
  });

  // Meshes: geometry in the rest pose, triangles, joint weights.
  let triangles = 0, vertices = 0;
  const pts: Vec3[] = [];
  const weighted = new Map<number, boolean[]>();
  nodes.forEach((nd, ni) => {
    const n = nd as J;
    if (n.mesh === undefined || !world[ni]) return;
    const mesh = meshes[n.mesh as number];
    if (!isObj(mesh)) refuse(`mesh ${String(n.mesh)} is malformed`);
    const skin = n.skin !== undefined ? skinData[n.skin as number]! : null;
    const jointMats = skin ? skin.joints.map((j, k) => mmul(world[j] ?? refuse("a joint is not part of the scene"), skin.ibm[k]!)) : null;
    for (const [pi, prim] of arr((mesh as J).primitives, "primitives").entries()) {
      if (!isObj(prim)) refuse(`mesh primitive ${pi} is malformed`);
      const attrs = (prim as J).attributes;
      if (!isObj(attrs)) refuse("a mesh primitive has no attributes");
      for (const v of Object.values(attrs as J)) idx(v, accessors.length, "a mesh attribute");
      const pa = (attrs as J).POSITION;
      if (pa === undefined) refuse("a mesh primitive has no positions");
      const acc = accessors[pa as number]!;
      if (acc.type !== "VEC3" || acc.componentType !== 5126) refuse("mesh positions must be plain floats (quantized meshes are not supported)");
      vertices += acc.count;
      if (vertices > lim.maxVertices) refuse(`the GLB has more than ${lim.maxVertices} vertices`);
      const pos = read(pa as number);
      const mode = (prim as J).mode === undefined ? 4 : uint((prim as J).mode, "primitive mode");
      let indexCount = acc.count;
      if ((prim as J).indices !== undefined) {
        const ia = idx((prim as J).indices, accessors.length, "mesh indices");
        const ac = accessors[ia]!;
        if (ac.type !== "SCALAR" || ![5121, 5123, 5125].includes(ac.componentType)) refuse("mesh indices have the wrong type");
        const ix = read(ia);
        for (let k = 0; k < ix.length; k++) if (ix[k]! >= acc.count) refuse("a mesh index points past its vertices");
        indexCount = ix.length;
      }
      triangles += mode === 4 ? Math.floor(indexCount / 3) : mode === 5 || mode === 6 ? Math.max(0, indexCount - 2) : 0;
      if (triangles > lim.maxTriangles) refuse(`the GLB has more than ${lim.maxTriangles} triangles`);
      const ja = (attrs as J).JOINTS_0, wa = (attrs as J).WEIGHTS_0;
      let J0: Float64Array | null = null, W0: Float64Array | null = null;
      if (skin && ja !== undefined && wa !== undefined) {
        if (accessors[ja as number]!.count !== acc.count || accessors[wa as number]!.count !== acc.count) refuse("joint weights do not match the vertices");
        J0 = read(ja as number); W0 = read(wa as number);
        const flags = weighted.get(n.skin as number) ?? skin.joints.map(() => false);
        for (let k = 0; k < J0.length; k++) {
          if (J0[k]! >= skin.joints.length) refuse("a vertex is weighted to a joint that does not exist");
          if (W0[k]! > 0.01) flags[J0[k]!] = true;
        }
        weighted.set(n.skin as number, flags);
      }
      for (let k = 0; k < acc.count; k++) {
        const v: Vec3 = [pos[k * 3]!, pos[k * 3 + 1]!, pos[k * 3 + 2]!];
        if (jointMats && J0 && W0) {
          let x = 0, y = 0, z = 0, wsum = 0;
          for (let c = 0; c < 4; c++) {
            const w = W0[k * 4 + c]!;
            if (w <= 0) continue;
            const p = mpoint(jointMats[J0[k * 4 + c]!]!, v);
            x += p[0] * w; y += p[1] * w; z += p[2] * w; wsum += w;
          }
          pts.push(wsum > 1e-6 ? [x / wsum, y / wsum, z / wsum] : mpoint(world[ni]!, v));
        } else pts.push(mpoint(world[ni]!, v));
      }
    }
  });
  if (!pts.length) refuse("the GLB has no visible geometry");

  // Animations: counted and bounded, kept as clip ids only.
  let keys = 0;
  const clips: GlbReport["clips"] = arr(json.animations, "animations").map((an, i) => {
    if (!isObj(an)) return refuse(`animation ${i} is malformed`);
    const samplers = arr(an.samplers, `animation ${i} samplers`);
    let ck = 0, dur = 0;
    for (const s of samplers) {
      if (!isObj(s)) refuse(`animation ${i} has a malformed sampler`);
      const inp = accessors[idx((s as J).input, accessors.length, `animation ${i} input`)]!;
      idx((s as J).output, accessors.length, `animation ${i} output`);
      ck = Math.max(ck, inp.count);
      keys += inp.count;
      const times = read((s as J).input as number);
      dur = Math.max(dur, times[times.length - 1] ?? 0);
    }
    for (const ch of arr(an.channels, `animation ${i} channels`)) {
      if (!isObj(ch) || !isObj((ch as J).target)) refuse(`animation ${i} has a malformed channel`);
      idx((ch as J).sampler, samplers.length, `animation ${i} channel`);
      if (((ch as J).target as J).node !== undefined) idx(((ch as J).target as J).node, nodes.length, `animation ${i} target`);
    }
    if (keys > lim.maxAnimationKeys) refuse(`the animations have more than ${lim.maxAnimationKeys} keys`);
    const name = typeof an.name === "string" && an.name.length <= 120 ? an.name : `clip-${i}`;
    return { id: name, keys: ck, durationS: dur };
  });
  for (const c of clips) if (c.keys <= 1) notes.push(`clip "${c.id}" has a single frame and cannot perform`);

  // Bounds and calibration: bottom centre to the origin, facing +Z (glTF convention, noted).
  const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) for (let c = 0; c < 3; c++) { min[c] = Math.min(min[c]!, p[c]!); max[c] = Math.max(max[c]!, p[c]!); }
  const height = max[1] - min[1];
  if (!(height > 1e-6)) refuse("the model has no height");
  const T: Vec3 = [-(min[0] + max[0]) / 2, -min[1], -(min[2] + max[2]) / 2];
  const shift = (p: Vec3): Vec3 => [p[0] + T[0], p[1] + T[1], p[2] + T[2]];
  const low = pts.filter((p) => p[1] <= min[1] + 0.01 * height);
  const dirs = Array.from({ length: 8 }, (_, k) => [Math.cos((k * Math.PI) / 4), Math.sin((k * Math.PI) / 4)] as const);
  const support = [...new Set(dirs.map((d) => low.reduce((a, b) => (b[0] * d[0] + b[2] * d[1] > a[0] * d[0] + a[2] * d[1] ? b : a))))].map(shift);

  let rig: AssetProfile["rig"] = { status: "none" };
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
        const name = typeof (nodes[n] as J).name === "string" ? String((nodes[n] as J).name).slice(0, 120) : `joint-${k}`;
        return { name, parent: pj, translation: d.t, rotation: d.q, scale: d.s, inverseBind: skin.ibm[k]! };
      }),
      weighted: weighted.get(si),
    };
    rig = detectRig(skel, { modelToMember: { positionM: T, rotation: [0, 0, 0, 1] }, nativeHeight: height });
    notes.push("the model is assumed to face +Z, the glTF convention");
  }
  const jointCount = rig.status === "ready" ? rig.rig.joints.length : rig.status === "detected" ? rig.jointCount : 0;
  return {
    profile: {
      digest: sha256(bytes),
      modelToMember: { positionM: T, rotation: [0, 0, 0, 1] },
      nativeHeight: height,
      bounds: { min: shift(min), max: shift(max) },
      supportPoints: support,
      rig,
      clipIds: clips.filter((c) => c.keys > 1).map((c) => c.id),
      triangles,
    },
    report: { bytes: bytes.length, triangles, vertices, joints: jointCount, textures, texturePixels: pixels, clips, notes },
  };
}

export type ExportGlb = {
  bytes: Uint8Array;
  /** Node name of each rig joint, in the order of the profile's rig joints (empty without a skin). */
  jointNodes: string[];
  /** Name of every node after renaming, by node index. */
  nodeNames: string[];
};

/**
 * Prepare an inspected GLB for the export adapter: every node, mesh and material gets a safe unique name built from
 * `prefix` (so names never collide across members and never carry text from the file), and imported clips are removed
 * (all motion comes from the evaluator). The binary chunk is kept byte for byte. Refuses anything inspectGlb refuses.
 */
export function rewriteForExport(bytes: Uint8Array, prefix: string, limits: Partial<GlbLimits> = {}): { ok: true; glb: ExportGlb } | { ok: false; errors: string[] } {
  if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(prefix)) return { ok: false, errors: ["the export name prefix is not a safe identifier"] };
  const checked = inspectGlb(bytes, limits);
  if (!checked.ok) return checked;
  const { json, bin } = readContainer(bytes, { ...DEFAULT_GLB_LIMITS, ...limits });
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
  return { ok: true, glb: { bytes: packGlb(out, bin), jointNodes, nodeNames } };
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
