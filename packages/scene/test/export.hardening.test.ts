// Export hardening (review round 3): refusals before Blender, the package report, the readback of the written
// package, and intake calibration against the given profile.
import { existsSync, readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { exportStage, expectedReadback, READBACK_MAX_FRAMES, planExport, readbackQuery, verifyReadback, type Readback } from "../src/export/index.ts";
import { inspectGlb, scaleFloor } from "../src/glb/index.ts";
import { qaxis, qmul } from "../src/math.ts";
import { build, MAKE_ID } from "./fixtures/build.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { clipScene } from "./fixtures/clip.ts";
import { fakeTools } from "./fixtures/fake-blender.ts";
import { makeFigureGlb, twice, withShrunkBetween, type FigureOptions } from "./fixtures/glb-writer.ts";
import { pose, proofAssets } from "./fixtures/proof.ts";

const { cleanup, fakeBlender, fakeChecker } = fakeTools();
afterAll(cleanup);

const base = cleanScene();
const bytes = Object.fromEntries(Object.values(base.assets).map((a) => [a.profile.digest, a.bytes]));
const run = (blender: string, extra: Record<string, unknown> = {}) =>
  exportStage(base.input, bytes, { assetsTrusted: true, blenderPath: blender, usdcheckerPath: fakeChecker(0), timeoutMs: 20_000, ...extra });

describe("refusals before Blender runs (17, trusted assets)", () => {
  it("checks the snapshot before looking for Blender", async () => {
    await expect(exportStage({ ...base.input } as any, bytes, { assetsTrusted: true, blenderPath: "/nonexistent/blender" })).rejects.toThrow(/buildSnapshot/);
  });

  it("refuses unless the caller says the model files are the owner's own", async () => {
    for (const assetsTrusted of [undefined, false, "yes"]) {
      const fake = fakeBlender("ok", base.input, bytes);
      const r = await exportStage(base.input, bytes, { blenderPath: fake.bin, usdcheckerPath: fakeChecker(0), ...(assetsTrusted === undefined ? {} : { assetsTrusted }) } as any);
      expect(r, String(assetsTrusted)).toMatchObject({ status: "failed", reason: "untrusted", message: expect.stringMatching(/isolated worker/) });
      expect(existsSync(fake.rec), "Blender ran").toBe(false);
    }
  });
});

describe("a joint shrunk to nothing (Blender cannot write its motion)", () => {
  const fig = (o: Partial<FigureOptions>) => makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.7, 0.4], unitScale: 0.01, ...o });
  const walker = (o: Partial<FigureOptions> | Uint8Array, walk = true) => {
    const file = o instanceof Uint8Array ? o : fig(o), r = inspectGlb(file);
    if (!r.ok) throw new Error(r.errors.join("; "));
    const input = build({
      scene: {
        version: 1, storyboardMakeId: MAKE_ID(5), card: { widthM: 0.127, heightM: 0.178 },
        viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
        members: { bo: { name: "Bo", role: "character", source: { kind: "model", asset: { itemId: "bo", digest: r.profile.digest } }, heightM: 0.06, initial: pose([0, 0, 0]), shown: true } },
        beats: { a: { needs: [], holds: [], tracks: walk ? { bo: { moves: [{ from: 0, to: 1, kind: "walk" }], poses: [{ at: 1, ...pose([0, 0, 0.04]) }] } } : {} } },
      },
      shots: [{ id: "a", title: "Bo walks", caption: "Bo walks.", durationS: 1, transition: "cut" }],
      assets: { [r.profile.digest]: r.profile },
    });
    return planExport(input, { [r.profile.digest]: file });
  };
  const floors = (p: ReturnType<typeof walker>) => { if (!p.ok) throw new Error(p.message); const m = p.plan.data.members[0]!; return m.kind === "model" ? m.joints!.minScale : null; };

  it("keeps a hidden part's joint at a scale Blender can write", () => {
    for (const o of [{ tinyLeaf: true }, { through: { part: "below", scale: 1e-7 } }, { through: { part: "below", scale: 1e-4 } }] as const) expect(Object.values(floors(walker(o))!)).toEqual([5e-4]);
  });
  it("leaves every other joint alone", () => {
    expect(floors(walker({}))).toEqual({});
    expect(floors(walker({ jointScales: { head: 5e-4 } }))).toEqual({});
  });
  it("refuses when a part drawn at full size hangs on it, however it is attached", () => {
    for (const part of ["full", "child", "rigid"] as const) for (const scale of [2.5e-4, 1e-4, 4.9e-4])
      expect(walker({ through: { part, scale } }), `${part} ${scale}`).toMatchObject({ ok: false, reason: "error", message: expect.stringMatching(/Bo .*visible part.*joint/) });
  });
  it("bounds a moving joint under a shrunk node between joints, however the node is written", () => {
    const base = fig({ unitScale: 1, through: { part: "full", scale: 1 } }), s = 1e-5, moved = 3e-5;
    const nodes = (JSON.parse(new TextDecoder().decode(base.subarray(20, 20 + new DataView(base.buffer, base.byteOffset).getUint32(12, true)))) as { nodes: { name: string }[]; skins: { joints: number[] }[] });
    const pin = nodes.skins[0]!.joints.findIndex((n) => nodes.nodes[n]!.name === "Pin_pin"), travel = nodes.skins[0]!.joints.map((_, j) => (j === pin ? moved : 0));
    const reach = (as: "matrix" | "scale" | "sheared", t = travel) => scaleFloor(withShrunkBetween(base, s, as), 5e-4, t)!;
    const still = reach("scale", []);
    expect(reach("scale").nodes).toHaveLength(1);
    // The joint's own travel grows 50 times once the node above it is kept at 0.0005.
    expect(reach("scale").reach - still.reach).toBeGreaterThanOrEqual(moved * (5e-4 / s) * (1 - 1e-6));
    expect(reach("matrix").reach).toBeCloseTo(reach("scale").reach, 9);
    expect(reach("sheared").reach).toBeGreaterThanOrEqual(reach("scale").reach);
  });
  it("does not take a small armature above a skeleton for a joint, also when the file has two skeletons", () => {
    expect(floors(walker({ unitScale: 0.00025 }))).toEqual({});
    expect(floors(walker(twice(fig({ unitScale: 0.00025 }))))).toEqual({});
  });
  it("refuses it standing still too: the standing pose is not the model's rest pose", () => {
    expect(walker({ through: { part: "full", scale: 1e-4 } }, false)).toMatchObject({ ok: false, message: expect.stringMatching(/visible part/) });
  });
});

describe("the package report from Blender (14)", () => {
  it("turns a malformed report into a failed export, not an exception", async () => {
    for (const outcome of ["bad-stats", "null-stats"] as const) {
      const r = await run(fakeBlender(outcome, base.input, bytes).bin);
      expect(r, outcome).toMatchObject({ status: "failed", reason: "error" });
    }
  });
});

describe("reading the written package back (6)", () => {
  it("is ok only after the reopened package matches the bake, and runs the shipped reader in the job folder", async () => {
    const fake = fakeBlender("ok", base.input, bytes);
    expect(await run(fake.bin)).toMatchObject({ status: "ok" });
    expect(fake.read("readback-script")).toBe(readFileSync(new URL("../src/export/blender/readback_usd.py", import.meta.url), "utf8"));
    const args = fake.read("readback-argv").trim().split("\n");
    expect(args.at(-2)!.endsWith("/query.json") && args.at(-1)!.endsWith("/out.json")).toBe(true);
  });

  it("fails when the report does not say how wide Blender set the lettering", async () => {
    expect(await run(fakeBlender("no-text-width", base.input, bytes).bin)).toMatchObject({ status: "failed", reason: "readback", message: expect.stringMatching(/does not say how wide the sign/) });
  });

  it("refuses the 12-byte package when the reader cannot open it, and a reader that writes nonsense", async () => {
    // The fake writes a 12-byte stage.usdz with every member id in its report: before this check it was ok.
    expect(await run(fakeBlender("ok", base.input, bytes, "fail").bin)).toMatchObject({ status: "failed", reason: "readback", message: expect.stringMatching(/read back/) });
    expect(await run(fakeBlender("ok", base.input, bytes, "garbage").bin)).toMatchObject({ status: "failed", reason: "readback" });
  });

  const plan = (() => { const p = planExport(base.input, bytes); if (!p.ok) throw new Error(p.message); return p.plan; })();
  const q = readbackQuery(plan);
  const key = (id: string) => plan.keys[id]!;
  const perfect = expectedReadback(base.input, plan, q);
  const shownFrame = (id: string) => q.frames.find((k) => plan.baked.members[id]!.shown[k])!;
  const hiddenFrame = (id: string) => q.frames.find((k) => !plan.baked.members[id]!.shown[k]);
  const avaJoint = Object.keys(perfect.members[key("ava")]!.frames["0"]!.joints)[0]!;
  const breakers: [string, RegExp, (r: Readback) => void][] = [
    ["a member moved 1 mm", /mm from where the stage puts it/, (r) => { r.members[key("cake")]!.frames[String(shownFrame("cake"))]!.pos[0] += 0.001; }],
    ["a member turned 1 degree", /turned/, (r) => { const f = r.members[key("bo")]!.frames["10"]!; f.rot = [...qmul(f.rot, qaxis([0, 1, 0], Math.PI / 180))]; }],
    ["a joint moved 1 mm", /a joint of Ava/, (r) => { r.members[key("ava")]!.frames["20"]!.joints[avaJoint]![1] += 0.001; }],
    ["a member missing", /not in the package/, (r) => { delete r.members[key("cake")]; }],
    ["a member without faces", /no geometry/, (r) => { r.members[key("cake")]!.faces = 0; }],
    ["a member with other faces", /faces in the package/, (r) => { r.members[key("cake")]!.faces += 1; }],
    ["a cake half its size", /off its authored size/, (r) => { const b = r.members[key("cake")]!.shapes["0"]!; b.max = b.max.map((x) => x / 2) as typeof b.max; }],
    ["text the wrong height", /tall in the package/, (r) => { r.members[key("sign")]!.shapes["0"]!.max[2] *= 1.5; }],
    ["no geometry at all", /no measurable geometry/, (r) => { r.members[key("cake")]!.shapes["0"] = null; }],
    // B: the drawn shape is compared at the first, middle and last frame, skinned for a rig.
    ["a posed figure 1 cm off at the middle frame", /Ava is .* mm off its authored size, pose and placement in the package at frame [1-9]/, (r) => { r.members[key("ava")]!.shapes[String(q.shapeFrames[1])]!.max[1] += 0.01; }],
    ["the last frame's shape missing", /no measurable geometry/, (r) => { delete r.members[key("bo")]!.shapes[String(q.shapeFrames.at(-1))]; }],
    // C: the package is the stage it claims to be.
    ["another revision", /different version of the stage/, (r) => { r.meta.revision = "0".repeat(64); }],
    ["no revision", /does not say which version/, (r) => { r.meta.revision = null; }],
    ["an extra member root the query did not ask for", /1 member the stage does not/, (r) => { r.meta.roots.push("member_99"); }],
    ["a member root listed twice", /lists a member twice/, (r) => { r.meta.roots.push(key("cake")); }],
    ["a mesh outside every member", /1 mesh outside every member/, (r) => { r.meta.meshesOutside = 1; }],
    ["a member root that is not under the show", /the cake is not in the package/, (r) => { r.meta.roots = r.meta.roots.filter((k) => k !== key("cake")); }],
    ["two members swapped", /something else where the cake should be/, (r) => { r.members[key("cake")]!.memberId = "bo"; }],
    ["other lettering", /does not read/, (r) => { r.members[key("sign")]!.text = "GOODBYE"; }],
    ["a joint turned 1 degree in place", /a joint of Ava is turned/, (r) => { const j = r.members[key("ava")]!.frames["20"]!.joints[avaJoint]!; const t = qmul([j[3], j[4], j[5], j[6]], qaxis([1, 0, 0], Math.PI / 180)); j.splice(3, 4, ...t); }],
    ["a skin not bound", /bound to its skeleton/, (r) => { r.members[key("ava")]!.boundMeshes = 0; }],
    ["a frame missing", /missing from the readback/, (r) => { delete r.members[key("bo")]!.frames["5"]; }],
    ["a joint missing", /missing from the readback/, (r) => { delete r.members[key("ava")]!.frames["5"]!.joints[avaJoint]; }],
    ["shown while hidden", /shown or hidden at the wrong time/, (r) => { const k = hiddenFrame("cake") ?? 0; r.members[key("cake")]!.frames[String(k)]!.scale = hiddenFrame("cake") === undefined ? 0.001 : 1; }],
    ["Z up", /Z up/, (r) => { r.meta.upAxis = "Z"; }],
    ["centimetres", /metres per unit/, (r) => { r.meta.metersPerUnit = 0.01; }],
    ["30 fps", /fps/, (r) => { r.meta.timeCodesPerSecond = 30; }],
    ["a short timeline", /runs from frame/, (r) => { r.meta.endTimeCode -= 1; }],
    ["no default prim", /default prim/, (r) => { r.meta.defaultPrim = null; }],
    ["an extra member", /plan does not/, (r) => { r.members.member_99 = structuredClone(r.members[key("cake")]!); }],
    ["a NaN smuggled in as a string", /malformed/, (r) => { (r.members[key("cake")]!.frames["0"]!.pos as unknown[])[0] = "NaN"; }],
  ];

  it("finds nothing wrong with a readback that matches", () => {
    expect(verifyReadback(base.input, plan, q, perfect)).toEqual([]);
    expect(q.shapeFrames).toEqual([0, Math.floor((plan.data.frames - 1) / 2), plan.data.frames - 1]);
  });

  it("holds lettering to the width Blender set it at, not only to its height (C)", () => {
    const sign = plan.data.members.find((m) => m.id === "sign")!;
    expect(sign.kind).toBe("text");
    expect(verifyReadback(base.input, plan, q, expectedReadback(base.input, plan, q, { sign: 0.5 }), { textWidthM: { sign: 0.5 } })).toEqual([]);
    // GOODBYE drawn where HELLO was set: same height, the wrong width.
    expect(verifyReadback(base.input, plan, q, expectedReadback(base.input, plan, q, { sign: 0.8 }), { textWidthM: { sign: 0.5 } }).join(" | ")).toMatch(/mm wide in the package at frame 0, not the 500.00 mm its lettering was set at/);
  });

  it("checks joint turns on a rig whose whole skeleton is scaled small, by scale relative to its root", () => {
    // A rig drawn in tenths of a millimetre: every joint's accumulated scale is 0.0005, none is a hidden part.
    const fig = makeFigureGlb({ rest: "arms-out", naming: "mixamo", rollDeg: 0, color: [0.85, 0.35, 0.25], jointScales: { hips: 0.0005 } });
    const r = inspectGlb(fig);
    if (!r.ok) throw new Error(r.errors.join("; "));
    const small = cleanScene({ ...proofAssets(), ava: { bytes: fig, profile: r.profile } });
    const sb = Object.fromEntries(Object.values(small.assets).map((a) => [a.profile.digest, a.bytes]));
    const pl = planExport(small.input, sb);
    if (!pl.ok) throw new Error(pl.message);
    const sq = readbackQuery(pl.plan), ok = expectedReadback(small.input, pl.plan, sq);
    expect(verifyReadback(small.input, pl.plan, sq, ok)).toEqual([]);
    const k = pl.plan.keys.ava!, j = Object.keys(ok.members[k]!.frames["20"]!.joints)[0]!;
    const turned = structuredClone(ok), t = turned.members[k]!.frames["20"]!.joints[j]!;
    t.splice(3, 4, ...qmul([t[3], t[4], t[5], t[6]], qaxis([1, 0, 0], Math.PI / 180)));
    expect(verifyReadback(small.input, pl.plan, sq, turned).join(" | ")).toMatch(/a joint of Ava is turned/);
  });

  it("names each way a package can differ from its bake", () => {
    for (const [what, why, breakIt] of breakers) {
      const r = structuredClone(perfect);
      breakIt(r);
      expect(verifyReadback(base.input, plan, q, r).join(" | "), what).toMatch(why);
    }
  });

  it("fails the export, never ok, when the readback differs", async () => {
    for (const [what, , breakIt] of breakers.slice(0, 4)) {
      const r = await run(fakeBlender("ok", base.input, bytes, (p) => { const c = structuredClone(p); breakIt(c); return c; }).bin);
      expect(r, what).toMatchObject({ status: "failed", reason: "readback" });
    }
  });

  it("reads back an even spread of a long show's frames, first and last included", () => {
    const long = build({ scene: base.scene, shots: [{ ...base.shots[0]!, durationS: 7 }, { ...base.shots[1]!, durationS: 6.3 }], assets: base.profiles });
    const p = planExport(long, bytes);
    if (!p.ok) throw new Error(p.message);
    const lq = readbackQuery(p.plan);
    expect(p.plan.data.frames).toBeGreaterThan(READBACK_MAX_FRAMES);
    expect(lq.frames.length).toBe(READBACK_MAX_FRAMES);
    expect([lq.frames[0], lq.frames.at(-1)]).toEqual([0, p.plan.data.frames - 1]);
    expect(lq.frames.every((k, i) => i === 0 || k > lq.frames[i - 1]!)).toBe(true);
    expect(Math.max(...lq.frames.slice(1).map((k, i) => k - lq.frames[i]!))).toBeLessThanOrEqual(2);
  });

  it("reads back every frame of a short show and every exported joint", () => {
    expect(q.frames).toEqual(Array.from({ length: plan.data.frames }, (_, i) => i));
    const ava = plan.data.members.find((m) => m.id === "ava")!;
    expect(ava.kind === "model" && q.members[key("ava")]).toEqual(ava.kind === "model" ? ava.joints!.names : null);
  });
});

describe("intake calibration against the given profile (7)", () => {
  it("refuses a profile whose size was changed, though the file and its digest are right", () => {
    const profiles = structuredClone(base.profiles);
    const cake = base.assets.cake.profile.digest;
    (profiles[cake] as any).nativeHeight *= 2;
    const input = build({ scene: base.scene, shots: base.shots, assets: profiles });
    expect(planExport(input, bytes)).toMatchObject({ ok: false, reason: "asset-mismatch", message: expect.stringContaining("the cake") });
  });

  it("refuses changed support points, and clip samples that are not the file's", () => {
    const profiles = structuredClone(base.profiles);
    (profiles[base.assets.bo.profile.digest] as any).supportPoints[0][0] += 0.01;
    expect(planExport(build({ scene: base.scene, shots: base.shots, assets: profiles }), bytes)).toMatchObject({ ok: false, reason: "asset-mismatch" });
    const { scene, shots, assets, motion, fig, cup } = clipScene();
    const clipBytes = { [fig.profile.digest]: fig.bytes, [cup.profile.digest]: cup.bytes };
    expect(planExport(build({ scene, shots, assets, motion }), clipBytes).ok).toBe(true);
    const moved = structuredClone(motion) as any;
    const j = moved[fig.profile.digest].clips[0].joints.find((x: any) => x.rotation);
    // A different unit rotation at the second sample (the first is the rest pose).
    expect(j.rotation.slice(4, 8)).not.toEqual([0, 0, 0, 1]);
    j.rotation.splice(4, 4, 0, 0, 0, 1);
    expect(planExport(build({ scene, shots, assets, motion: moved }), clipBytes)).toMatchObject({ ok: false, reason: "asset-mismatch" });
  });

  it("accepts motion for only some of the file's clips, or none, when no shot plays the missing ones", () => {
    const { scene, shots, assets, motion, fig, cup } = clipScene();
    const d = fig.profile.digest, clipBytes = { [d]: fig.bytes, [cup.profile.digest]: cup.bytes };
    expect(motion[d]!.clips.map((c) => c.id).sort()).toEqual(["raise", "sway"]);
    const only = (...ids: string[]) => ({ ...motion, [d]: { digest: d, clips: motion[d]!.clips.filter((c) => ids.includes(c.id)) } });
    // Only "raise" plays: "sway" may be left out.
    const raising = structuredClone(scene) as any;
    raising.beats["shot-sway"].tracks.fig = {};
    expect(planExport(build({ scene: raising, shots, assets, motion: only("raise") }), clipBytes).ok).toBe(true);
    // No clip plays: an empty catalog is not a mismatch.
    const idle = structuredClone(raising);
    idle.beats["shot-raise"].tracks.fig = {};
    expect(planExport(build({ scene: idle, shots, assets, motion: only() }), clipBytes).ok).toBe(true);
    // A clip a shot plays is still required, and one that is supplied must still be the file's own.
    expect(planExport(build({ scene, shots, assets, motion: only("raise") }), clipBytes)).toMatchObject({ ok: false, reason: "missing-motion" });
    const wrong = structuredClone(only("sway")) as any;
    wrong[d].clips[0].joints.find((x: any) => x.rotation).rotation.splice(4, 4, 1, 0, 0, 0);
    expect(planExport(build({ scene: idle, shots, assets, motion: wrong }), clipBytes)).toMatchObject({ ok: false, reason: "asset-mismatch" });
  });

  it("keeps the owner's calibrated up axis, which intake never sets", () => {
    const profiles = structuredClone(base.profiles);
    (profiles[base.assets.cake.profile.digest] as any).up = [0, 1, 0];
    expect(planExport(build({ scene: base.scene, shots: base.shots, assets: profiles }), bytes).ok).toBe(true);
  });
});
