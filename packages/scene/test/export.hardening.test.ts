// Export hardening (review round 3): refusals before Blender, the package report, the readback of the written
// package, and intake calibration against the given profile.
import { existsSync, readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { exportStage, expectedReadback, READBACK_MAX_FRAMES, planExport, readbackQuery, verifyReadback, type Readback } from "../src/export/index.ts";
import { qaxis, qmul } from "../src/math.ts";
import { build } from "./fixtures/build.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { clipScene } from "./fixtures/clip.ts";
import { fakeTools } from "./fixtures/fake-blender.ts";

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
    ["a cake half its size", /off its authored size/, (r) => { const b = r.members[key("cake")]!.bounds!; b.max = b.max.map((x) => x / 2) as typeof b.max; }],
    ["text the wrong height", /tall in the package/, (r) => { r.members[key("sign")]!.bounds!.max[2] *= 1.5; }],
    ["no geometry at all", /no measurable geometry/, (r) => { r.members[key("cake")]!.bounds = null; }],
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

  it("keeps the owner's calibrated up axis, which intake never sets", () => {
    const profiles = structuredClone(base.profiles);
    (profiles[base.assets.cake.profile.digest] as any).up = [0, 1, 0];
    expect(planExport(build({ scene: base.scene, shots: base.shots, assets: profiles }), bytes).ok).toBe(true);
  });
});
