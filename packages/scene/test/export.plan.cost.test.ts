// What one export may cost the planner: motion refused before it is built when it cannot fit the data file, a bound on
// the model bytes written, and per-file work (hash, inspection, floor) done once however many members share the file.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ sha: [] as Uint8Array[], bake: 0, floor: 0, fail: false }));
vi.mock("../src/hash.ts", async (orig) => {
  const m = await orig<typeof import("../src/hash.ts")>();
  return { ...m, sha256: (b: Uint8Array) => { calls.sha.push(b); return m.sha256(b); } };
});
vi.mock("../src/evaluate.ts", async (orig) => {
  const m = await orig<typeof import("../src/evaluate.ts")>();
  // The planner builds motion with bakeIn (bake is a wrapper the planner never calls), so that is what is counted.
  return { ...m, bakeIn: (...a: Parameters<typeof m.bakeIn>) => { calls.bake++; if (calls.fail) throw new RangeError("Maximum call stack size exceeded"); return m.bakeIn(...a); } };
});
vi.mock("../src/glb/index.ts", async (orig) => {
  const m = await orig<typeof import("../src/glb/index.ts")>();
  return { ...m, scaleFloor: (...a: Parameters<typeof m.scaleFloor>) => { calls.floor++; return m.scaleFloor(...a); } };
});

const { lowerLimit, MAX_DATA_BYTES, MAX_JOINT_FRAMES, planExport } = await import("../src/export/plan.ts");
const { castScene, clipFigure, clipScene } = await import("./fixtures/clip.ts");
const { build } = await import("./fixtures/build.ts");
const { packGlb } = await import("./fixtures/glb-writer.ts");
const { inspectGlb } = await import("../src/glb/index.ts");
beforeEach(() => { calls.sha.length = 0; calls.bake = 0; calls.floor = 0; calls.fail = false; });

describe("motion that cannot fit the data file is refused before it is built (3a)", () => {
  it("refuses 32 figures of 23 joints for 60 s with a plain sentence, without building any motion", () => {
    const c = castScene(32, 23, 60);
    calls.bake = 0;
    const p = planExport(c.input, { [c.digest]: c.bytes });
    expect(p.ok).toBe(false);
    expect(!p.ok && p.message).toMatch(/too much motion for one AR file: 736 figure joints over 1441 frames is more than the 520000 joint-frames/);
    expect(!p.ok && p.message).toMatch(/Shorten the show to at most 29 s, or use fewer figures or figures with fewer joints/);
    expect(calls.bake).toBe(0);
  });

  it("carries a cast of five with 70 joints each, every joint turning about an axis of its own, for 60 s", () => {
    // General axes fill every entry of a joint's matrix, so this is what real motion weighs: over the old 64 MB.
    const q = (i: number, k: number) => {
      const a = [Math.sin(i + 1.3), Math.cos(i * 2.1 + 0.4), Math.sin(i * 0.7 + 2)], l = Math.hypot(...a), t = (k * (4 + (i % 6)) * Math.PI) / 360;
      return [...a.map((x) => (x / l) * Math.sin(t)), Math.cos(t)];
    };
    const keys = ["hips", "spine", "chest", "neck", "head", ...["L", "R"].flatMap((x) => ["clav", "upper", "lower", "hand", "tip", "thigh", "shin", "foot", "toe"].map((y) => `${x}.${y}`)), ...Array.from({ length: 47 }, (_, i) => `x${i}`)];
    const clips = [{ name: "wave", channels: keys.map((joint, i) => ({ joint, path: "rotation" as const, times: [0, 0.37, 0.71, 1], values: [1, 3, -2, 1].flatMap((n) => q(i, n)) })) }];
    const c = castScene(5, 70, 60, { clips });
    expect(5 * 70 * 1441).toBeLessThanOrEqual(MAX_JOINT_FRAMES);
    calls.bake = 0;
    const p = planExport(c.input, { [c.digest]: c.bytes });
    if (!p.ok) throw new Error(p.message);
    // The count above is a real one: a show that fits is built through it.
    expect(calls.bake).toBeGreaterThan(0);
    expect(p.plan.dataJson).toBe(JSON.stringify(p.plan.data));
    expect(p.plan.dataJson.length).toBeGreaterThan(64 * 1024 * 1024);
    expect(p.plan.dataJson.length).toBeLessThan(MAX_DATA_BYTES);
  }, 60_000);

  it("turns an exception while planning into a plain refusal instead of letting it escape", () => {
    const c = castScene(1, 23, 2);
    calls.fail = true;
    expect(planExport(c.input, { [c.digest]: c.bytes })).toEqual({ ok: false, reason: "error", message: "The stage could not be planned for export (Maximum call stack size exceeded), so nothing was exported." });
  });

  it("lets an option lower a limit, never raise it or switch it off", () => {
    expect([undefined, Number.NaN, Number.POSITIVE_INFINITY, 101, "5" as unknown as number].map((v) => lowerLimit(v, 100))).toEqual([100, 100, 100, 100, 100]);
    expect([99, 0, -1].map((v) => lowerLimit(v, 100))).toEqual([99, 0, -1]);
  });

  it("measures the data file against the script's own limit, which is the same number", () => {
    const py = readFileSync(new URL("../src/export/blender/export_stage.py", import.meta.url), "utf8");
    const m = /^MAX_DATA_BYTES = (\d+) \* (\d+) \* (\d+)$/m.exec(py);
    expect(m && Number(m[1]) * Number(m[2]) * Number(m[3])).toBe(MAX_DATA_BYTES);
    const c = castScene(2, 23, 2);
    const p = planExport(c.input, { [c.digest]: c.bytes }, { maxDataBytes: 50_000 });
    expect(!p.ok && p.message).toMatch(/more than the 0 MB an AR file's data can hold\. Shorten the show/);
  });
});

describe("model bytes for one export are bounded (3b)", () => {
  it("refuses copies of a model that add up past the limit", () => {
    const c = castScene(3, 23, 2);
    const p = planExport(c.input, { [c.digest]: c.bytes }, { maxModelBytes: Math.floor(c.bytes.length * 2.5) });
    expect(!p.ok && p.message).toMatch(/models add up to more than/);
    expect(planExport(c.input, { [c.digest]: c.bytes }, { maxModelBytes: c.bytes.length * 4 }).ok).toBe(true);
  });

  it("counts the files as given, so the order of the members never changes the answer", () => {
    // Files of different sizes, whose export copies differ again by a few bytes with the member's number, and enough members that their numbers have two digits.
    const moving = clipFigure(), still = clipFigure([]), { scene, shots } = clipScene();
    expect(moving.bytes.length).toBeGreaterThan(still.bytes.length);
    const plan = (order: (typeof moving)[], maxModelBytes: number) => {
      const members = Object.fromEntries(order.map((f, i) => [`m${String(i).padStart(2, "0")}`, { ...scene.members.fig!, source: { kind: "model" as const, asset: { itemId: "item-x", digest: f.profile.digest } } }]));
      const beats = Object.fromEntries(shots.map((x) => [x.id, { needs: [], holds: [], tracks: {} }]));
      const input = build({ scene: { ...scene, members, beats }, shots, assets: Object.fromEntries(order.map((f) => [f.profile.digest, f.profile])), motion: {} });
      return planExport(input, Object.fromEntries(order.map((f) => [f.profile.digest, f.bytes])), { maxModelBytes });
    };
    const rest = Array.from({ length: 10 }, () => still), given = moving.bytes.length + 10 * still.bytes.length;
    for (const order of [[moving, ...rest], [...rest, moving]]) {
      const p = plan(order, given);
      if (!p.ok) throw new Error(p.message);
      expect(plan(order, given - 1).ok).toBe(false);
    }
  });

  it("keeps the built-in limit when the option is not a number", () => {
    // One 60 MB file (a small figure and unused bytes) for five members: 300 MB in all, over the built-in 256 MB.
    const small = clipFigure([]).bytes, view = new DataView(small.buffer, small.byteOffset, small.byteLength), jsonLength = view.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(small.subarray(20, 20 + jsonLength))), bin = new Uint8Array(60 * 1024 * 1024);
    bin.set(small.subarray(28 + jsonLength));
    json.buffers[0].byteLength = bin.length;
    const bytes = packGlb(json, bin), r = inspectGlb(bytes), { scene, shots } = clipScene();
    if (!r.ok) throw new Error(r.errors.join("; "));
    const digest = r.profile.digest;
    const members = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`m${i}`, { ...scene.members.fig!, source: { kind: "model" as const, asset: { itemId: "item-x", digest } } }]));
    const beats = Object.fromEntries(shots.map((x) => [x.id, { needs: [], holds: [], tracks: {} }]));
    const p = planExport(build({ scene: { ...scene, members, beats }, shots, assets: { [digest]: r.profile }, motion: {} }), { [digest]: bytes }, { maxModelBytes: Number.NaN, maxDataBytes: Number.NaN });
    expect(!p.ok && p.message).toMatch(/models add up to more than the 256 MB/);
  }, 60_000);
});

describe("per-file work is done once (3c)", () => {
  for (const n of [1, 4]) {
    it(`hashes, inspects and floors a file once for ${n} member(s) sharing it`, () => {
      const c = castScene(n, 23, 2, { tinyLeaf: true });
      calls.sha.length = 0; calls.floor = 0;
      const p = planExport(c.input, { [c.digest]: c.bytes });
      if (!p.ok) throw new Error(p.message);
      // One hash of the file in all: the inspection takes the digest the planner has just computed.
      expect(calls.sha.filter((b) => b === c.bytes).length).toBe(1);
      expect(calls.floor).toBe(1);
      expect(p.plan.data.members.every((m) => m.kind === "model" && Object.keys(m.joints!.minScale).length === 1)).toBe(true);
    });
  }
});
