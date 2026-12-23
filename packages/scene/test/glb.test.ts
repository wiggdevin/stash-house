// The GLB gate treats every file as hostile: bounded, self-contained, every range checked, nothing executed or fetched.
import { describe, expect, it } from "vitest";
import { checkMotion, checkProfile } from "../src/assets.ts";
import { sha256 } from "../src/hash.ts";
import { inspectGlb, rewriteForExport } from "../src/glb/index.ts";
import { GlbBuilder, makeFigureGlb, makePropGlb, makeNoAreaGlb, makeTopologyGlb, NO_AREA, packGlb, png, TOPOLOGY, type ClipDef } from "./fixtures/glb-writer.ts";
import { mfromTRS, minvert } from "../src/math.ts";

type Json = Record<string, any>;
function unpack(bytes: Uint8Array): { json: Json; bin: Uint8Array } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jl = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jl)));
  const o = 20 + jl;
  const bin = o < bytes.length ? bytes.slice(o + 8, o + 8 + dv.getUint32(o, true)) : new Uint8Array(0);
  return { json, bin };
}
const prop = () => makePropGlb([0.1, 0.4, 0.05], [0.9, 0.7, 0.1], true);
function mutate(edit: (j: Json, bin: Uint8Array) => Uint8Array | void, src = prop()): Uint8Array {
  const { json, bin } = unpack(src);
  const b = edit(json, bin);
  return packGlb(json, b ?? bin);
}
function refused(bytes: Uint8Array, re: RegExp, limits = {}) {
  const r = inspectGlb(bytes, limits);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.errors.join(" ")).toMatch(re);
}

describe("accepts well-formed GLBs and profiles them", () => {
  it("profiles a textured prop", () => {
    const r = inspectGlb(prop());
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.profile.nativeHeight).toBeCloseTo(0.4, 6);
    expect(r.profile.bounds.min[1]).toBeCloseTo(0, 9);
    expect(r.profile.rig.status).toBe("none");
    expect(r.profile.triangles).toBe(12);
    expect(r.report.textures).toEqual([{ width: 16, height: 16, mime: "image/png" }]);
    expect(r.profile.digest).toMatch(/^[0-9a-f]{64}$/);
  });
  it("profiles a skinned figure as ready to animate", () => {
    const r = inspectGlb(makeFigureGlb({ rest: "arms-out", naming: "mixamo", rollDeg: 0, color: [1, 0, 0] }));
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.profile.rig.status).toBe("ready");
    expect(r.report.joints).toBe(23);
  });
  it("rewrites for export: safe names, no clips, same geometry, joints in rig order", () => {
    const fig = makeFigureGlb({ rest: "arms-down", naming: "rigify", rollDeg: 90, color: [0, 0, 1] });
    const withClip = mutate((j) => { j.animations = [{ name: "evil<script>", channels: [], samplers: [] }]; j.nodes[0].name = "../../etc/passwd"; }, fig);
    const r = rewriteForExport(withClip, "member_3");
    if (!r.ok) throw new Error(r.errors.join());
    const { json } = unpack(r.glb.bytes);
    expect(json.animations).toBeUndefined();
    expect(json.nodes.every((n: Json, i: number) => n.name === `member_3_n${i}`)).toBe(true);
    expect(r.glb.jointNodes.length).toBe(23);
    const before = inspectGlb(fig), after = inspectGlb(r.glb.bytes);
    if (!before.ok || !after.ok) throw new Error();
    expect(after.profile.bounds).toEqual(before.profile.bounds);
    expect(after.profile.rig.status).toBe("ready");
    expect(rewriteForExport(fig, "../x").ok).toBe(false);
  });
});

describe("refuses hostile or broken files with plain reasons", () => {
  it("not a GLB, truncated, wrong length, wrong version", () => {
    refused(new TextEncoder().encode("<html>not a model</html>"), /not a GLB/);
    refused(prop().slice(0, 40), /length|cut off|past the end/);
    refused(new Uint8Array(8), /too small/);
    const v1 = prop(); new DataView(v1.buffer).setUint32(4, 1, true);
    refused(v1, /glTF 2\.0/);
  });
  it("a description that is not UTF-8 or not JSON", () => {
    const { bin } = unpack(prop());
    refused(packGlb(null, bin, "{\"asset\":1}\udfff"), /UTF-8|JSON/);
    const bad = packGlb(null, bin, "{\"asset\": ");
    refused(bad, /not valid JSON/);
    const raw = prop(); raw[22] = 0xff; raw[23] = 0xfe;
    refused(raw, /UTF-8|JSON/);
  });
  it("external files and data URIs", () => {
    refused(mutate((j) => { j.buffers[0].uri = "https://example.invalid/payload.bin"; }), /self-contained|uri|external/i);
    refused(mutate((j) => { j.images[0] = { uri: "file:///etc/hosts" }; }), /self-contained|uri|external|image/i);
    refused(mutate((j) => { j.images[0] = { uri: "data:image/png;base64,AAAA" }; }), /self-contained|uri|external|image/i);
    refused(mutate((j) => { j.buffers.push({ byteLength: 4, uri: "x.bin" }); }), /more than one buffer|self-contained/);
  });
  it("required extensions it cannot honour", () => {
    refused(mutate((j) => { j.extensionsRequired = ["KHR_draco_mesh_compression"]; j.extensionsUsed = ["KHR_draco_mesh_compression"]; }), /KHR_draco_mesh_compression/);
    expect(inspectGlb(mutate((j) => { j.extensionsRequired = ["KHR_materials_unlit"]; j.extensionsUsed = ["KHR_materials_unlit"]; })).ok).toBe(true);
  });
  it("ranges that point outside the file", () => {
    refused(mutate((j) => { j.bufferViews[0].byteLength = 1e9; }), /past|range|outside|buffer/i);
    refused(mutate((j) => { j.accessors[0].count = 1e6; }), /past|range|outside|accessor/i);
    refused(mutate((j) => { j.accessors[0].bufferView = 99; }), /does not exist/);
    refused(mutate((j) => { j.meshes[0].primitives[0].attributes.POSITION = -1; }), /does not exist/);
    refused(mutate((j) => { j.accessors[0].sparse = { count: 1, indices: {}, values: {} }; }), /sparse/i);
  });
  it("indices pointing past the vertices", () => {
    refused(mutate((j, bin) => {
      const idx = j.meshes[0].primitives[0].indices;
      const a = j.accessors[idx], v = j.bufferViews[a.bufferView];
      const out = bin.slice();
      new DataView(out.buffer).setUint16(v.byteOffset ?? 0, 60000, true);
      return out;
    }), /vert|index|range/i);
  });
  it("node cycles and shared children", () => {
    refused(mutate((j) => { j.nodes.push({ children: [2] }, { children: [1] }); j.nodes[0].children = [1]; }), /cycle|parent|twice/i);
  });
  it("textures over the pixel budget, by their headers alone", () => {
    const huge = mutate((j, bin) => {
      const v = j.bufferViews[j.images[0].bufferView];
      const out = bin.slice(), dv = new DataView(out.buffer);
      dv.setUint32((v.byteOffset ?? 0) + 16, 60000); dv.setUint32((v.byteOffset ?? 0) + 20, 60000);
      return out;
    });
    refused(huge, /texture|pixel|8192/i);
    refused(mutate((j) => { j.images[0].mimeType = "image/svg+xml"; }), /not supported|PNG or JPEG/);
    void png;
  });
  it("size and count limits", () => {
    refused(prop(), /byte limit/, { maxBytes: 100 });
    refused(prop(), /nodes|limit/, { maxNodes: 0 });
    refused(makeFigureGlb({ rest: "arms-out", naming: "generic", rollDeg: 0, color: [1, 1, 1] }), /joints|limit/, { maxJoints: 4 });
    refused(prop(), /triangles|limit/, { maxTriangles: 2 });
  });
  it("one vertex buffer shared by many primitives (a mesh split by material) is counted and measured once", () => {
    const whole = inspectGlb(prop());
    if (!whole.ok) throw new Error(whole.errors.join("; "));
    // The same faces, dealt out over six primitives that all point at the one vertex buffer.
    const split = mutate((j) => {
      const p = j.meshes[0].primitives[0], a = j.accessors[p.indices], each = a.count / 6;
      const size = a.componentType === 5125 ? 4 : 2;
      j.meshes[0].primitives = Array.from({ length: 6 }, (_, i) => {
        j.accessors.push({ ...a, count: each, byteOffset: (a.byteOffset ?? 0) + i * each * size, min: undefined, max: undefined });
        return { ...p, indices: j.accessors.length - 1 };
      });
    });
    const r = inspectGlb(split, { maxVertices: whole.report.vertices });
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.report.vertices).toBe(whole.report.vertices);
    expect(r.profile.triangles).toBe(whole.profile.triangles);
    expect(r.profile.bounds).toEqual(whole.profile.bounds);
  });
  it("vertices no primitive draws do not stretch the model", () => {
    // Only what is drawn is measured, which is also all that Blender imports.
    const r = inspectGlb(mutate((j, bin) => {
      const p = j.meshes[0].primitives[0], a = j.accessors[p.attributes.POSITION], v = j.bufferViews[a.bufferView];
      const ia = j.accessors[p.indices], iv = j.bufferViews[ia.bufferView];
      const out = bin.slice(), dv = new DataView(out.buffer);
      const at = (v.byteOffset ?? 0) + (a.byteOffset ?? 0), ix = (iv.byteOffset ?? 0) + (ia.byteOffset ?? 0);
      const spare = dv.getUint16(ix, true); // this vertex is moved far away and every face using it is pointed elsewhere
      dv.setFloat32(at + spare * (v.byteStride ?? 12), 500, true);
      delete a.min; delete a.max;
      const other = dv.getUint16(ix + 2, true);
      for (let k = 0; k < ia.count; k++) if (dv.getUint16(ix + k * 2, true) === spare) dv.setUint16(ix + k * 2, other, true);
      return out;
    }));
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.profile.bounds.max[0]).toBeLessThan(1);
  });
  it("many primitives over one buffer cannot multiply the work, whatever they draw", () => {
    const many = (mode: number) => mutate((j) => { const p = j.meshes[0].primitives[0]; j.meshes[0].primitives = Array.from({ length: 500 }, () => ({ ...p, mode })); });
    refused(many(4), /triangles/, { maxTriangles: 1000 });
    for (const mode of [0, 1]) refused(many(mode), /draws more than/, { maxTriangles: 1000 });
  });
  it("never throws on random bytes", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const good = prop();
    for (let n = 0; n < 300; n++) {
      const b = good.slice();
      for (let k = 0; k < 6; k++) b[Math.floor(rnd() * b.length)] = Math.floor(rnd() * 256);
      let r: ReturnType<typeof inspectGlb> | undefined;
      expect(() => { r = inspectGlb(b); }).not.toThrow();
      // An accepted mutant still yields a profile and motion a snapshot accepts, filed under the mutant's own digest.
      if (r?.ok) {
        expect(r.profile.digest).toBe(sha256(b));
        const p = checkProfile(r.profile.digest, r.profile);
        expect(p, `mutant ${n}`).toMatchObject({ ok: true });
        if (p.ok) expect(checkMotion(r.profile.digest, r.motion, p.value), `mutant ${n}`).toMatchObject({ ok: true });
      }
    }
  });
});

describe("hostile structure is refused quickly and never throws", () => {
  const within = (ms: number, fn: () => void) => { const t0 = performance.now(); fn(); expect(performance.now() - t0).toBeLessThan(ms); };
  it("oversized counts and offsets outside the file", () => {
    refused(mutate((j) => { j.accessors[0].count = 2 ** 31; }), /unreasonable count|not a valid number|past|range|outside/i);
    refused(mutate((j) => { j.bufferViews[0].byteOffset = 2 ** 40; }), /past|range|outside|buffer/i);
    refused(mutate((j) => { j.bufferViews[0].byteOffset = -4; }), /offset|malformed|number/i);
    refused(mutate((j) => { j.accessors[0].byteOffset = 1e9; }), /past|range|outside|accessor/i);
    refused(mutate((j) => { j.buffers[0].byteLength = 1e12; }), /longer than|buffer/i);
    refused(mutate((j) => { j.nodes = Array.from({ length: 5000 }, () => ({})); }), /5000 nodes, over the 4096 limit/);
  });
  it("external links in every place a link can hide", () => {
    for (const uri of ["https://example.invalid/a.bin", "file:///etc/passwd", "data:application/octet-stream;base64,AAAA", "../../outside.bin"])
      refused(mutate((j) => { j.buffers[0].uri = uri; }), /self-contained/);
  });
  it("unknown required extensions, including odd values", () => {
    for (const ext of ["EXT_meshopt_compression", "KHR_texture_basisu", "x".repeat(10_000), 42])
      refused(mutate((j) => { j.extensionsRequired = [ext]; }), /extension|malformed|array/i);
  });
  it("a node chain at the node limit and one that loops, in well under a second", () => {
    const chain = (n: number, loop: boolean) => mutate((j) => {
      const base = j.nodes.length;
      for (let i = 0; i < n; i++) j.nodes.push(i < n - 1 ? { children: [base + i + 1] } : loop ? { children: [base] } : {});
      if (!loop) j.scenes[j.scene ?? 0].nodes.push(base);
    });
    within(1000, () => {
      const r = inspectGlb(chain(4096 - 8, false));
      if (!r.ok) { expect(r.errors.join()).toMatch(/limit|nodes/); return; }
      // Accepted: the profile must still hold everything a snapshot relies on, and the model must be unchanged.
      expect(checkProfile(r.profile.digest, r.profile)).toMatchObject({ ok: true });
      const plain = inspectGlb(prop());
      if (!plain.ok) throw new Error(plain.errors.join());
      expect(r.profile.nativeHeight).toBeCloseTo(plain.profile.nativeHeight, 9);
      expect(r.profile.triangles).toBe(plain.profile.triangles);
      expect(r.profile.bounds).toEqual(plain.profile.bounds);
    });
    within(1000, () => refused(chain(4000, true), /loops|parent/));
  });
  it("a description nested far too deep", () => {
    const deep = "[".repeat(200_000) + "]".repeat(200_000);
    const json = `{"asset":{"version":"2.0"},"extras":${deep}}`;
    // Refused outright, wherever the nesting is: no part of a glTF description needs more than a few dozen levels.
    within(2000, () => refused(packGlb(null, null, json), /nested more than 64 levels deep/));
    const nodesDeep = `{"asset":{"version":"2.0"},"nodes":${deep}}`;
    within(2000, () => refused(packGlb(null, null, nodesDeep), /nested more than 64 levels deep/));
    // A string full of brackets is not nesting.
    expect(inspectGlb(mutate((j) => { j.asset.extras = { note: "[".repeat(1000) }; })).ok).toBe(true);
  });
});

describe("clip loops (W2)", () => {
  it("does not call a clip looping when the hips end at another height", () => {
    const I = [0, 0, 0, 1];
    const bob = (end: number): ClipDef => ({ name: "bob", channels: [
      { joint: "hips", path: "translation", times: [0, 0.5, 1], values: [0, 95, 0, 0, 90, 0, 0, end, 0] },
      { joint: "head", path: "rotation", times: [0, 1], values: [...I, ...I] },
    ] });
    const clip = (end: number) => {
      const r = inspectGlb(makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.7, 0.4], unitScale: 0.01, clips: [bob(end)] }));
      if (!r.ok) throw new Error(r.errors.join("; "));
      return r.motion.clips[0];
    };
    expect(clip(95)).toMatchObject({ id: "bob", loops: true });
    // Ends 5 units lower (about 3% of the figure's height): played as a loop it would drop the figure every cycle.
    expect(clip(90)).toMatchObject({ id: "bob", loops: false });
  });
});

describe("animation on nodes that are not joints (item 12)", () => {
  const figure = () => makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.7, 0.4], clips: [
    { name: "raise", channels: [{ joint: "R.upper", path: "rotation", times: [0, 1], values: [0, 0, 0, 1, 0, 0, -0.7071068, 0.7071068] }] },
    { name: "still", channels: [{ joint: "head", path: "rotation", times: [0, 1], values: [0, 0, 0, 1, 0, 0, 0, 1] }] },
  ] });
  const armature = (j: Json) => j.nodes.findIndex((n: Json) => n.name === "Armature");
  it("refuses a clip that moves the Armature node, saying so", () => {
    // The raise clip's own rotation sampler, also driving the Armature: the whole figure would turn, which the stage drops.
    const bytes = mutate((j) => { const a = j.animations.find((x: Json) => x.name === "raise"); a.channels.push({ sampler: a.channels[0].sampler, target: { node: armature(j), path: "rotation" } }); }, figure());
    const r = inspectGlb(bytes);
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.profile.clipIds).not.toContain("raise");
    expect(r.motion.clips.map((c) => c.id)).not.toContain("raise");
    expect(r.report.clips.find((c) => c.id === "raise")?.usable).toBe(false);
    expect(r.report.notes.join(" ")).toMatch(/"raise" moves "Armature", which is not a joint/);
  });
  it("refuses a clip that scales the Armature node", () => {
    const bytes = mutate((j, bin) => {
      // A scale channel on the Armature: keys at 0 s and 1 s, scale 1 then 2. Times and values appended to the buffer.
      const a = j.animations.find((x: Json) => x.name === "raise");
      const extra = new Float32Array([0, 1, 1, 1, 1, 2, 2, 2]);
      const out = new Uint8Array(bin.length + extra.byteLength);
      out.set(bin); out.set(new Uint8Array(extra.buffer), bin.length);
      j.buffers[0].byteLength = out.length;
      j.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: 8 }, { buffer: 0, byteOffset: bin.length + 8, byteLength: 24 });
      j.accessors.push({ bufferView: j.bufferViews.length - 2, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1] }, { bufferView: j.bufferViews.length - 1, componentType: 5126, count: 2, type: "VEC3" });
      a.samplers.push({ input: j.accessors.length - 2, output: j.accessors.length - 1 });
      a.channels.push({ sampler: a.samplers.length - 1, target: { node: armature(j), path: "scale" } });
      return out;
    }, figure());
    const r = inspectGlb(bytes);
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.profile.clipIds).not.toContain("raise");
    expect(r.profile.clipIds).toContain("still");
    expect(r.report.notes.join(" ")).toMatch(/"raise" moves "Armature"/);
  });
  /** The figure with "raise" also moving nodes that are not joints through one appended output of xyz keys. */
  const driven = (keys: number[][], targets: (j: Json) => number[]) => mutate((j, bin) => {
    const n = keys.length, extra = new Float32Array([...keys.map((_, i) => i / (n - 1)), ...keys.flat()]);
    const out = new Uint8Array(bin.length + extra.byteLength);
    out.set(bin); out.set(new Uint8Array(extra.buffer), bin.length);
    j.buffers[0].byteLength = out.length;
    j.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: 4 * n }, { buffer: 0, byteOffset: bin.length + 4 * n, byteLength: 12 * n });
    j.accessors.push({ bufferView: j.bufferViews.length - 2, componentType: 5126, count: n, type: "SCALAR", min: [0], max: [1] }, { bufferView: j.bufferViews.length - 1, componentType: 5126, count: n, type: "VEC3" });
    const a = j.animations.find((x: Json) => x.name === "raise");
    a.samplers.push({ input: j.accessors.length - 2, output: j.accessors.length - 1 });
    for (const node of targets(j)) a.channels.push({ sampler: a.samplers.length - 1, target: { node, path: "translation" } });
    return out;
  }, figure());
  it("holds every key to the rest value's own tolerance, so a drift a large parent scale makes visible is a move", () => {
    // The Armature under a parent scaled 100000 and scaled back itself: a key 1.9e-6 off rest moves the figure 19 cm.
    const under = (y: number) => driven([[0, 0, 0], [0, y, 0], [0, 0, 0]], (j) => {
      const a = armature(j);
      j.nodes[a].scale = [1e-5, 1e-5, 1e-5];
      j.nodes.push({ name: "Big", scale: [1e5, 1e5, 1e5], children: [a] });
      j.scenes[0].nodes = j.scenes[0].nodes.map((n: number) => (n === a ? j.nodes.length - 1 : n));
      return [a];
    });
    const r = inspectGlb(under(1.9e-6)), still = inspectGlb(under(0.9e-6));
    if (!r.ok || !still.ok) throw new Error("refused");
    expect(r.profile.rig.status).toBe("ready");
    expect(r.profile.clipIds).not.toContain("raise");
    expect(r.report.notes.join(" ")).toMatch(/"raise" moves "Armature"/);
    expect(still.profile.clipIds).toContain("raise");
  });
  it("bounds the keys compared when many parts with rest values of their own share one output", () => {
    const keys = Array.from({ length: 20_000 }, (_, i) => [0, (i % 2) * 1e-7, 0]);
    const parts = (count: number) => driven(keys, (j) => Array.from({ length: count }, (_, i) => {
      j.nodes.push({ name: `Part ${i}`, translation: [i * 1e-9, 0, 0] });
      j.scenes[0].nodes.push(j.nodes.length - 1);
      return j.nodes.length - 1;
    }));
    const few = inspectGlb(parts(3), { maxDecodedValues: 500_000 }), many = inspectGlb(parts(20), { maxDecodedValues: 500_000 });
    expect(few.ok && few.profile.clipIds.includes("raise")).toBe(true);
    expect(!many.ok && many.errors.join(" ")).toMatch(/numbers compared to check the parts that are not joints/);
  });
  it("compares a shared output once for all the parts that rest at the same value", () => {
    // One comparison of the output is 60,000 numbers. Twenty of them would pass the limit; one answer is kept for all.
    const keys = Array.from({ length: 20_000 }, (_, i) => [0, (i % 2) * 1e-7, 0]);
    const r = inspectGlb(driven(keys, (j) => Array.from({ length: 20 }, (_, i) => {
      j.nodes.push({ name: `Part ${i}` });
      j.scenes[0].nodes.push(j.nodes.length - 1);
      return j.nodes.length - 1;
    })), { maxDecodedValues: 500_000 });
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.profile.clipIds).toContain("raise");
  });
  it("keeps a clip whose Armature channel holds the rest pose", () => {
    const bytes = mutate((j) => { const a = j.animations.find((x: Json) => x.name === "raise"), s = j.animations.find((x: Json) => x.name === "still"); a.samplers.push(s.samplers[0]); a.channels.push({ sampler: a.samplers.length - 1, target: { node: armature(j), path: "rotation" } }); }, figure());
    const r = inspectGlb(bytes);
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.profile.clipIds).toContain("raise");
  });
});

describe("triangles are counted as the importer keeps them (L)", () => {
  // The expected counts were measured with Blender 5.3's glTF importer; the export proof checks them again.
  const kept: Record<keyof typeof TOPOLOGY, number> = { duplicate: 2, duplicateTurned: 2, degenerate: 2, stripConnectors: 4, fan: 2, loose: 2, twoPrimitives: 3 };
  for (const [name, want] of Object.entries(kept)) {
    it(`${name}: ${want} triangles`, () => {
      const r = inspectGlb(makeTopologyGlb(TOPOLOGY[name]!));
      if (!r.ok) throw new Error(r.errors.join("; "));
      expect(r.profile.triangles).toBe(want);
      expect(r.report.triangles).toBe(want);
    });
  }
  it("measures only the corners of kept faces: a far vertex drawn by a collapsed triangle, a point or a line has no size", () => {
    const square = inspectGlb(makeTopologyGlb([{ mode: 4, idx: [0, 1, 2, 0, 2, 3] }]));
    if (!square.ok) throw new Error(square.errors.join("; "));
    const [w] = [square.profile.bounds.max[0] - square.profile.bounds.min[0]];
    expect(w).toBeCloseTo(1, 9);
    for (const extra of [[{ mode: 4, idx: [0, 1, 2, 0, 2, 3, 7, 7, 7] }], [{ mode: 4, idx: [0, 1, 2, 0, 2, 3] }, { mode: 0, idx: [7] }], [{ mode: 4, idx: [0, 1, 2, 0, 2, 3] }, { mode: 1, idx: [6, 7] }], [{ mode: 4, idx: [0, 1, 2, 0, 2, 3, 7] }]]) {
      const r = inspectGlb(makeTopologyGlb(extra));
      if (!r.ok) throw new Error(r.errors.join("; "));
      expect(r.profile.bounds).toEqual(square.profile.bounds);
      expect(r.profile.supportPoints).toEqual(square.profile.supportPoints);
      expect(r.profile.nativeHeight).toBe(square.profile.nativeHeight);
    }
  });
  for (const kind of Object.keys(NO_AREA)) it(`does not measure a face with no area (${kind}), and refuses a model with nothing else`, () => {
    const plain = inspectGlb(makeTopologyGlb([{ mode: 4, idx: [0, 1, 2, 0, 2, 3] }]));
    if (!plain.ok) throw new Error(plain.errors.join("; "));
    for (const far of [99, -99, 3]) {
      const r = inspectGlb(makeNoAreaGlb(kind, far));
      if (!r.ok) throw new Error(r.errors.join("; "));
      expect(r.profile.bounds).toEqual(plain.profile.bounds);
      expect(r.profile.supportPoints).toEqual(plain.profile.supportPoints);
      expect(r.profile.triangles).toBe(3); // still counted as the importer keeps it
    }
    expect(inspectGlb(makeNoAreaGlb(kind, 1, false))).toMatchObject({ ok: false, errors: [expect.stringMatching(/no visible geometry/)] });
  });
  it("does not let a part shrunk to nothing under the feet set the size, and measures a small real face", () => {
    const o = { rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.6, 0.8] } as const;
    const plain = inspectGlb(makeFigureGlb({ ...o, color: [...o.color] })), hid = inspectGlb(makeFigureGlb({ ...o, color: [...o.color], through: { part: "below", scale: 1e-7 } }));
    if (!plain.ok || !hid.ok) throw new Error("refused");
    expect(hid.profile.bounds).toEqual(plain.profile.bounds);
    const speck = inspectGlb(makeFigureGlb({ ...o, color: [...o.color], through: { part: "below", scale: 0.01 } }));
    if (!speck.ok) throw new Error("refused");
    expect(speck.profile.nativeHeight).toBeGreaterThan(plain.profile.nativeHeight + 0.19);
  });
  it("refuses a model that draws no face at all", () => {
    for (const none of [[{ mode: 0, idx: [0, 1, 2] }], [{ mode: 1, idx: [0, 1] }], [{ mode: 4, idx: [3, 3, 3] }]])
      expect(inspectGlb(makeTopologyGlb(none))).toMatchObject({ ok: false, errors: [expect.stringMatching(/no visible geometry/)] });
  });
  it("still refuses an index past the vertices in a triangle that would be dropped", () => {
    expect(inspectGlb(makeTopologyGlb([{ mode: 4, idx: [0, 1, 2, 9, 9, 9] }]))).toMatchObject({ ok: false, errors: [expect.stringMatching(/past its vertices/)] });
  });
});

describe("every joint-weight set skins the shape (B, more than four influences)", () => {
  it("measures a vertex weighted half by JOINTS_0 and half by JOINTS_1 where both joints put it", () => {
    // Two joints: A at the origin, B bound at y = 1 but resting at y = 2, so B's weight moves its vertices up by 1.
    const g = new GlbBuilder();
    const a = g.node({ name: "A" }), b = g.node({ name: "B", translation: [0, 2, 0] });
    ((g.json.nodes as Json[])[a]!).children = [b];
    const pos = g.accessor(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), "VEC3");
    // Set 0: the first two corners all on A, the top corner half on A. Set 1: the top corner's other half on B.
    const j0 = g.accessor(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), "VEC4"), w0 = g.accessor(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 0.5, 0, 0, 0]), "VEC4");
    const j1 = g.accessor(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0]), "VEC4"), w1 = g.accessor(new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0.5, 0, 0, 0]), "VEC4");
    const mesh = g.mesh({ primitives: [{ attributes: { POSITION: pos, JOINTS_0: j0, WEIGHTS_0: w0, JOINTS_1: j1, WEIGHTS_1: w1 }, indices: g.accessor(new Uint16Array([0, 1, 2]), "SCALAR") }] });
    const ibm = [...(minvert(mfromTRS([0, 0, 0], [0, 0, 0, 1])) as number[]), ...(minvert(mfromTRS([0, 1, 0], [0, 0, 0, 1])) as number[])];
    g.json.skins = [{ joints: [a, b], inverseBindMatrices: g.accessor(new Float32Array(ibm), "MAT4") }];
    ((g.json.scenes as Json[])[0]!.nodes as number[]).push(a);
    g.node({ name: "Body", mesh, skin: 0 }, true);
    const r = inspectGlb(g.build());
    if (!r.ok) throw new Error(r.errors.join("; "));
    // Half at y = 1 (A) and half at y = 2 (B): 1.5. Reading set 0 alone gave 1.
    expect(r.profile.nativeHeight).toBeCloseTo(1.5, 6);
  });

  /** Two joints as above (B lifts what it carries by 1); the top corner weighted as given, the others whole on A. */
  const weightedTop = (joints: number[], weights: number[], only?: "JOINTS_0" | "WEIGHTS_0") => {
    const g = new GlbBuilder();
    const a = g.node({ name: "A" }), b = g.node({ name: "B", translation: [0, 2, 0] });
    ((g.json.nodes as Json[])[a]!).children = [b];
    const pos = g.accessor(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), "VEC3");
    const j0 = g.accessor(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, ...joints]), "VEC4"), w0 = g.accessor(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, ...weights]), "VEC4");
    const attributes: Json = only === "JOINTS_0" ? { POSITION: pos, JOINTS_0: j0 } : only === "WEIGHTS_0" ? { POSITION: pos, WEIGHTS_0: w0 } : { POSITION: pos, JOINTS_0: j0, WEIGHTS_0: w0 };
    const mesh = g.mesh({ primitives: [{ attributes, indices: g.accessor(new Uint16Array([0, 1, 2]), "SCALAR") }] });
    const ibm = [...(minvert(mfromTRS([0, 0, 0], [0, 0, 0, 1])) as number[]), ...(minvert(mfromTRS([0, 1, 0], [0, 0, 0, 1])) as number[])];
    g.json.skins = [{ joints: [a, b], inverseBindMatrices: g.accessor(new Float32Array(ibm), "MAT4") }];
    ((g.json.scenes as Json[])[0]!.nodes as number[]).push(a);
    g.node({ name: "Body", mesh, skin: 0 }, true);
    return inspectGlb(g.build());
  };

  it("scales weights that do not add up to 1 to 1, as the exporter's importer does (repaired)", () => {
    // 0.15 on A and 0.15 on B: half and half once scaled, so the corner sits at 1.5 as with 0.5 and 0.5.
    const r = weightedTop([0, 1, 0, 0], [0.15, 0.15, 0, 0]);
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.profile.nativeHeight).toBeCloseTo(1.5, 6);
  });

  it("refuses weights glTF does not allow, which the importer would change its own way, with a plain reason", () => {
    const why = (joints: number[], weights: number[]) => { const r = weightedTop(joints, weights); return r.ok ? "accepted" : r.errors.join("; "); };
    // Clamped to 0 by the importer: B would keep all of it.
    expect(why([0, 1, 0, 0], [-0.25, 1.25, 0, 0])).toMatch(/a vertex has a negative joint weight, which glTF does not allow/);
    // Clamped to 1: 1 and 0.5 would become two thirds and one third, not 0.75 and 0.25.
    expect(why([0, 1, 0, 0], [1.5, 0.5, 0, 0])).toMatch(/a vertex has a joint weight above 1, which glTF does not allow/);
    // Only the last kept: B's 0.5 against A's 0.25, not the 0.5 the two of A add up to.
    expect(why([0, 0, 1, 0], [0.25, 0.25, 0.5, 0])).toMatch(/a vertex is weighted to the same joint twice, which glTF does not allow/);
    // Given whole to its first joint by the importer; left where it was by the stage.
    expect(why([1, 0, 0, 0], [0, 0, 0, 0])).toMatch(/a vertex of a skinned mesh is weighted to no joint, so nothing says how it moves/);
    // An unused slot naming a joint again, at no weight, is how files pad a vertex: accepted.
    expect(why([1, 1, 1, 0], [1, 0, 0, 0])).toBe("accepted");
  });

  it("refuses weights that are not numbers, and joints without weights or weights without joints", () => {
    const why = (r: ReturnType<typeof weightedTop>) => (r.ok ? "accepted" : r.errors.join("; "));
    expect(why(weightedTop([0, 1, 0, 0], [Number.NaN, 1, 0, 0]))).toMatch(/holds a value that is not a number/);
    expect(why(weightedTop([0, 1, 0, 0], [Number.POSITIVE_INFINITY, 1, 0, 0]))).toMatch(/holds a value that is not a number/);
    // Read as unskinned by the stage, while the exporter's importer skins it its own way.
    expect(why(weightedTop([0, 1, 0, 0], [0.5, 0.5, 0, 0], "JOINTS_0"))).toMatch(/a shape has joints without weights, or weights without joints, which glTF does not allow/);
    expect(why(weightedTop([0, 1, 0, 0], [0.5, 0.5, 0, 0], "WEIGHTS_0"))).toMatch(/a shape has joints without weights, or weights without joints, which glTF does not allow/);
  });

  it("refuses more than eight joint-weight sets on one shape, which would multiply the work of reading it", () => {
    const g = new GlbBuilder();
    const a = g.node({ name: "A" });
    const pos = g.accessor(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), "VEC3");
    const j = g.accessor(new Uint8Array(12), "VEC4"), w = g.accessor(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), "VEC4");
    const attributes: Record<string, number> = { POSITION: pos };
    // Nine sets all naming the same two small accessors: a few bytes in the file, nine reads of every vertex.
    for (let s = 0; s < 9; s++) { attributes[`JOINTS_${s}`] = j; attributes[`WEIGHTS_${s}`] = w; }
    const mesh = g.mesh({ primitives: [{ attributes, indices: g.accessor(new Uint16Array([0, 1, 2]), "SCALAR") }] });
    g.json.skins = [{ joints: [a], inverseBindMatrices: g.accessor(new Float32Array(minvert(mfromTRS([0, 0, 0], [0, 0, 0, 1])) as number[]), "MAT4") }];
    ((g.json.scenes as Json[])[0]!.nodes as number[]).push(a);
    g.node({ name: "Body", mesh, skin: 0 }, true);
    const r = inspectGlb(g.build());
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.errors.join("; ")).toMatch(/more than 8 joint-weight sets/);
  });
});
