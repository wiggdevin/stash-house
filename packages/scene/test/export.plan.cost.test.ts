// What one export may cost the planner: motion refused before it is built when it cannot fit the data file, a bound on
// the model bytes written, and per-file work (hash, inspection, floor) done once however many members share the file.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ sha: [] as Uint8Array[], bake: 0, floor: 0 }));
vi.mock("../src/hash.ts", async (orig) => {
  const m = await orig<typeof import("../src/hash.ts")>();
  return { ...m, sha256: (b: Uint8Array) => { calls.sha.push(b); return m.sha256(b); } };
});
vi.mock("../src/evaluate.ts", async (orig) => {
  const m = await orig<typeof import("../src/evaluate.ts")>();
  return { ...m, bake: (...a: Parameters<typeof m.bake>) => { calls.bake++; return m.bake(...a); } };
});
vi.mock("../src/glb/index.ts", async (orig) => {
  const m = await orig<typeof import("../src/glb/index.ts")>();
  return { ...m, scaleFloor: (...a: Parameters<typeof m.scaleFloor>) => { calls.floor++; return m.scaleFloor(...a); } };
});

const { MAX_DATA_BYTES, MAX_JOINT_FRAMES, planExport } = await import("../src/export/plan.ts");
const { castScene, clipFigure, clipScene } = await import("./fixtures/clip.ts");
const { build } = await import("./fixtures/build.ts");
beforeEach(() => { calls.sha.length = 0; calls.bake = 0; calls.floor = 0; });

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

  it("carries a cast of five with 70 joints each, every joint moving, for 60 s", () => {
    const c = castScene(5, 70, 60);
    expect(5 * 70 * 1441).toBeLessThanOrEqual(MAX_JOINT_FRAMES);
    const p = planExport(c.input, { [c.digest]: c.bytes });
    if (!p.ok) throw new Error(p.message);
    expect(p.plan.dataJson).toBe(JSON.stringify(p.plan.data));
    expect(p.plan.dataJson.length).toBeLessThan(MAX_DATA_BYTES);
  }, 60_000);

  it("fits any motion the joint-frame limit lets through: a moving joint takes at most 175 bytes a frame", () => {
    // The longest a joint's matrix can be written: nine rotation numbers and three offsets at nine decimals.
    const worst = JSON.stringify([...Array.from({ length: 3 }, () => [-0.123456789, -0.123456789, -0.123456789, -12.123456789]).flat(), 0, 0, 0, 1]).length + 1;
    expect(worst).toBeLessThanOrEqual(175);
    expect(MAX_JOINT_FRAMES * 175).toBeLessThan(MAX_DATA_BYTES);
  });

  it("keeps its own limits when an option is not a number", () => {
    const c = castScene(1, 23, 2);
    expect(planExport(c.input, { [c.digest]: c.bytes }, { maxModelBytes: -1 }).ok).toBe(false);
    expect(planExport(c.input, { [c.digest]: c.bytes }, { maxDataBytes: -1 }).ok).toBe(false);
    expect(planExport(c.input, { [c.digest]: c.bytes }, { maxModelBytes: Number.NaN, maxDataBytes: Number.NaN }).ok).toBe(true);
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

  it("counts the copies Blender reads, so the order of the members never changes the answer", () => {
    // The same figure with and without its clips: two files of different sizes whose export copies are equal.
    const moving = clipFigure(), still = clipFigure([]), { scene, shots } = clipScene();
    expect(moving.bytes.length).toBeGreaterThan(still.bytes.length);
    const plan = (order: (typeof moving)[], maxModelBytes?: number) => {
      const members = Object.fromEntries(order.map((f, i) => [`m${i}`, { ...scene.members.fig!, source: { kind: "model" as const, asset: { itemId: `item-${i}`, digest: f.profile.digest } } }]));
      const beats = Object.fromEntries(shots.map((x) => [x.id, { needs: [], holds: [], tracks: {} }]));
      const input = build({ scene: { ...scene, members, beats }, shots, assets: Object.fromEntries(order.map((f) => [f.profile.digest, f.profile])), motion: {} });
      return planExport(input, Object.fromEntries(order.map((f) => [f.profile.digest, f.bytes])), maxModelBytes === undefined ? {} : { maxModelBytes });
    };
    const free = plan([moving, still]);
    if (!free.ok) throw new Error(free.message);
    const written = Object.values(free.plan.files).reduce((n, f) => n + f.length, 0);
    for (const order of [[moving, still], [still, moving]]) {
      expect(plan(order, written).ok).toBe(true);
      expect(plan(order, written - 1).ok).toBe(false);
    }
  });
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
