// What the snapshot constructor must refuse or normalise before evaluation sees it: damaged profiles and motion,
// names that collide with object built-ins, unnormalised numbers and a mutable cached timeline.
import { describe, expect, it } from "vitest";
import { check } from "../src/check.ts";
import { bake, evaluate, timelineOf } from "../src/evaluate.ts";
import { normNumber } from "../src/hash.ts";
import { buildSnapshot, type SnapshotSource } from "../src/snapshot.ts";
import type { AssetMotion, AssetProfile } from "../src/types.ts";
import { build } from "./fixtures/build.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { clipScene } from "./fixtures/clip.ts";

const tryBuild = (src: SnapshotSource) => {
  let r: ReturnType<typeof buildSnapshot> | undefined;
  expect(() => { r = buildSnapshot(src); }).not.toThrow();
  return r!;
};
const refusedWith = (src: SnapshotSource, re: RegExp) => {
  const r = tryBuild(src);
  expect(r.ok, `expected a refusal matching ${re}`).toBe(false);
  if (!r.ok) { expect(r.errors.every((e) => typeof e === "string")).toBe(true); expect(r.errors.join("\n")).toMatch(re); }
};

describe("the cached timeline cannot be changed (item 2)", () => {
  it("is frozen, so evaluation cannot drift from the revision", () => {
    const { input } = cleanScene();
    const tl = timelineOf(input) as any;
    const before = evaluate(input, 3);
    expect(() => { tl.totalS = 1; }).toThrow(TypeError);
    expect(() => { tl.beats[0].durationS = 9; }).toThrow(TypeError);
    expect(() => { tl.beats.pop(); }).toThrow(TypeError);
    expect(evaluate(input, 3)).toEqual(before);
  });
});

describe("profiles are validated in full (item 3)", () => {
  const base = cleanScene();
  const ava = base.assets.ava.profile.digest;
  const withProfile = (edit: (p: any) => void): SnapshotSource => {
    const p = structuredClone(base.profiles[ava]) as any;
    edit(p);
    return { scene: base.scene, shots: base.shots, assets: { ...base.profiles, [ava]: p } };
  };
  it("refuses a profile with parts missing or of the wrong shape, without throwing", () => {
    const cases: [string, (p: any) => void][] = [
      ["no rig", (p) => { delete p.rig; }],
      ["rig null", (p) => { p.rig = null; }],
      ["unknown rig status", (p) => { p.rig = { status: "maybe" }; }],
      ["ready rig without joints", (p) => { delete p.rig.rig.joints; }],
      ["joint null", (p) => { p.rig.rig.joints[1] = null; }],
      ["joint parent out of range", (p) => { p.rig.rig.joints[1].parent = 999; }],
      ["arms missing", (p) => { delete p.rig.rig.arms; }],
      ["bounds missing", (p) => { delete p.bounds; }],
      ["triangles not a number", (p) => { p.triangles = "many"; }],
      ["clip ids null", (p) => { p.clipIds = null; }],
      ["extra field", (p) => { p.surprise = 1; }],
      ["up not a vector", (p) => { p.up = [0, 1]; }],
    ];
    for (const [what, edit] of cases) refusedWith(withProfile(edit), new RegExp(`asset ${ava.slice(0, 12)}`));
  });
  it("refuses motion of the wrong shape, without throwing", () => {
    const { scene, shots, assets, motion, fig } = clipScene();
    const d = fig.profile.digest;
    const withMotion = (edit: (m: any) => void): SnapshotSource => {
      const m = structuredClone(motion[d]) as any;
      edit(m);
      return { scene, shots, assets, motion: { [d]: m } };
    };
    for (const edit of [
      (m: any) => { m.clips[0].joints[0] = null; },
      (m: any) => { m.clips[0] = null; },
      (m: any) => { m.clips = { raise: m.clips[0] }; },
      (m: any) => { m.clips[0].joints[0].rotation = "fast"; },
      (m: any) => { m.extra = true; },
    ]) refusedWith(withMotion(edit), /motion for asset/);
  });
});

describe("clip samples match the rig and the intake rules (item 4)", () => {
  const { scene, shots, assets, motion, fig } = clipScene();
  const d = fig.profile.digest;
  const raise = (edit: (c: any) => void): SnapshotSource => {
    const m = structuredClone(motion[d]) as AssetMotion as any;
    edit(m.clips.find((c: any) => c.id === "raise"));
    return { scene, shots, assets, motion: { [d]: m } };
  };
  it("refuses empty, unknown, repeated or broken channels", () => {
    refusedWith(raise((c) => { c.joints = []; }), /moves no joint/);
    refusedWith(raise((c) => { c.joints[0].joint = "no-such-bone"; }), /no-such-bone.*not a joint/);
    refusedWith(raise((c) => { c.joints.push(structuredClone(c.joints[0])); }), /twice/);
    refusedWith(raise((c) => { c.joints.push({ joint: "mixamorig:Head" }); }), /no samples/);
    refusedWith(raise((c) => { const r = c.joints.find((j: any) => j.rotation).rotation; r.fill(0, 0, 4); }), /unit rotation/);
    refusedWith(raise((c) => { const r = c.joints.find((j: any) => j.rotation).rotation; for (let k = 0; k < 4; k++) r[k] *= 2; }), /unit rotation/);
    refusedWith(raise((c) => { c.loops = "yes"; }), /loops/);
  });
  it("uses the exact intake frame count", () => {
    // Intake: frames = ceil(duration × 24) + 1. One frame short or long is refused, even with matching sample arrays.
    for (const delta of [-1, 1]) {
      refusedWith(raise((c) => {
        const n = c.frames + delta;
        for (const j of c.joints) {
          if (j.rotation) j.rotation = Array.from({ length: 4 * n }, (_, k) => j.rotation[k % j.rotation.length]);
          if (j.translation) j.translation = Array.from({ length: 3 * n }, (_, k) => j.translation[k % j.translation.length]);
        }
        c.frames = n;
      }), /frame count/);
    }
  });
});

describe("names that are also object built-ins (item 5)", () => {
  const NAMES = ["toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "toLocaleString", "__defineGetter__", "propertyIsEnumerable"];
  it("builds, evaluates, bakes and checks with shots, members and clips named like built-ins", () => {
    const base = cleanScene();
    for (const name of NAMES) {
      const scene = structuredClone(base.scene) as any;
      // A member and a shot with the name; the shot has no beat, so its lookup must not find an inherited value.
      scene.members[name] = { ...scene.members.cake, name: "the other cake", initial: { ...scene.members.cake.initial, positionM: [0.05, 0, 0.05] } };
      scene.beats["shot-a"].tracks.ava.moves = [...scene.beats["shot-a"].tracks.ava.moves];
      scene.beats["shot-b"].tracks.bo.moves = [{ from: 0.1, to: 0.9, kind: "clip", clipId: name }];
      scene.beats["shot-b"].needs = [...scene.beats["shot-b"].needs, { from: 0, to: 1, kind: "visible", memberId: name }];
      const shots = [...base.shots, { id: name, title: "built-in", caption: "", durationS: 1, transition: "cut" }];
      const input = build({ scene, shots, assets: base.profiles });
      expect(() => { evaluate(input, 4); evaluate(input, 4.5); bake(input); }, name).not.toThrow();
      const issues = check(input).issues;
      expect(issues.some((i) => i.rule === "blank-shot" && i.shotId === name), name).toBe(true);
      expect(issues.some((i) => i.rule === "clip-unsupported"), name).toBe(true);
    }
  });
  it("does not find a profile or motion through an inherited name", () => {
    const base = cleanScene();
    const r = tryBuild({ scene: base.scene, shots: [{ id: "toString", title: "t", caption: "", durationS: 1, transition: "cut" }], assets: base.profiles });
    expect(r.ok).toBe(true);
    if (r.ok) expect(() => check(r.snapshot)).not.toThrow();
  });
});

describe("the values evaluated are the values hashed (item 13)", () => {
  it("normalises profiles and motion, so equal revisions evaluate equally", () => {
    const base = cleanScene();
    const ava = base.assets.ava.profile.digest;
    const nudged = structuredClone(base.profiles[ava]) as any as AssetProfile & { nativeHeight: number };
    (nudged as any).nativeHeight = base.profiles[ava]!.nativeHeight + 3e-11;
    const a = base.input, b = build({ scene: base.scene, shots: base.shots, assets: { ...base.profiles, [ava]: nudged } });
    expect(b.revision).toBe(a.revision);
    for (const t of [0.5, 1.7, 3.2]) expect(evaluate(b, t)).toEqual(evaluate(a, t));
    expect(b.assets[ava]!.nativeHeight).toBe(a.assets[ava]!.nativeHeight);
  });
  it("normalises clip samples too", () => {
    const { scene, shots, assets, motion, fig } = clipScene();
    const d = fig.profile.digest;
    // Start on the 1e-9 hash grid, then move every sample of every channel by less than half a grid step: the
    // revision cannot see the change, so evaluation must not either.
    const onGrid = structuredClone(motion[d]) as any, m = structuredClone(motion[d]) as any;
    const each = (mo: any, f: (x: number) => number) => { for (const c of mo.clips) for (const j of c.joints) for (const k of ["rotation", "translation"]) if (j[k]) j[k] = j[k].map(f); };
    each(onGrid, normNumber);
    each(m, (x) => normNumber(x) + 3e-11);
    const a = build({ scene, shots, assets, motion: { [d]: onGrid } }), b = build({ scene, shots, assets, motion: { [d]: m } });
    expect(b.revision).toBe(a.revision);
    expect(evaluate(b, 0.3)).toEqual(evaluate(a, 0.3));
  });
});

describe("rotations are stored normalised (item 18)", () => {
  it("stores a unit quaternion for an accepted, nearly unit rotation", () => {
    const base = cleanScene();
    const scene = structuredClone(base.scene) as any;
    scene.members.cake.initial.rotation = [0, 0, 0, 1.0004];
    scene.beats["shot-a"].tracks.cake = { poses: [{ at: 0.5, positionM: [0, 0, 0.04], rotation: [0, 0.6002, 0, 0.8] }] };
    const input = build({ scene, shots: base.shots, assets: base.profiles });
    const unit = (q: readonly number[]) => Math.abs(Math.hypot(...q) - 1);
    expect(unit(input.scene.members.cake!.initial.rotation)).toBeLessThan(1e-9);
    expect(unit(input.scene.beats["shot-a"]!.tracks.cake!.poses![0]!.rotation)).toBeLessThan(1e-9);
    expect(JSON.parse(input.sceneJson).members.cake.initial.rotation).toEqual([0, 0, 0, 1]);
  });
});

describe("the stored form is a fixed point", () => {
  it("rebuilding from the stored scene gives the same bytes and revision, for many nearly unit rotations", () => {
    const base = cleanScene();
    let seed = 11;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31 - 0.5;
    for (let n = 0; n < 300; n++) {
      const scene = structuredClone(base.scene) as any;
      const q = [rnd(), rnd(), rnd(), rnd()], l = Math.hypot(...q) * (1 + rnd() * 1e-3);
      scene.members.cake.initial.rotation = q.map((x) => x / l);
      const a = build({ scene, shots: base.shots, assets: base.profiles });
      const b = build({ scene: JSON.parse(a.sceneJson), shots: base.shots, assets: base.profiles });
      expect(b.sceneJson, `rotation ${n}`).toBe(a.sceneJson);
      expect(b.revision, `rotation ${n}`).toBe(a.revision);
    }
  });
});

describe("the catalog keeps supplied profiles the scene does not use yet", () => {
  it("keeps valid unused profiles and motion, and ignores damaged ones", () => {
    const base = cleanScene();
    const { fig, assets, motion } = clipScene();
    const d = fig.profile.digest;
    const broken = { ...structuredClone(fig.profile), nativeHeight: -1 } as AssetProfile;
    const r = tryBuild({ scene: base.scene, shots: base.shots, assets: { ...base.profiles, ...assets }, motion });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(Object.keys(r.snapshot.assets)).not.toContain(d);
      expect(r.snapshot.catalog.assets[d]?.digest).toBe(d);
      expect(r.snapshot.catalog.motion[d]?.clips.map((c) => c.id)).toEqual(fig.profile.clipIds);
    }
    const bad = tryBuild({ scene: base.scene, shots: base.shots, assets: { ...base.profiles, [d]: broken } });
    expect(bad.ok).toBe(true);
    if (bad.ok) expect(Object.keys(bad.snapshot.catalog.assets)).not.toContain(d);
  });
});

describe("numbers are put on the stored grid before they are checked (F)", () => {
  const { scene, shots, assets, motion, fig } = clipScene();
  const d = fig.profile.digest;
  const withClip = (id: string, edit: (c: any) => void): SnapshotSource => {
    const m = structuredClone(motion[d]) as AssetMotion as any;
    edit(m.clips.find((c: any) => c.id === id));
    return { scene, shots, assets, motion: { [d]: m } };
  };
  it("refuses a sample list with a missing element (a hole), not only a wrong value", () => {
    const src = withClip("raise", (c) => { const t = c.joints.find((j: any) => j.translation).translation; delete t[4]; });
    expect(4 in ((src.motion![d] as any).clips.find((c: any) => c.id === "raise").joints.find((j: any) => j.translation).translation)).toBe(false);
    refusedWith(src, /samples must be a list of finite numbers/);
  });
  it("checks the frame count against the stored duration: 25 frames of 0.9583333334 s round to a 24-frame clip", () => {
    refusedWith(withClip("sway", (c) => { c.durationS = 0.9583333334; }), /25 samples do not match the frame count of a 0\.958333333 s clip \(24\)/);
  });
  it("refuses a height that is stored as zero", () => {
    const p = structuredClone(assets[d]) as any;
    p.nativeHeight = 1e-10;
    refusedWith({ scene, shots, assets: { ...assets, [d]: p }, motion }, /nativeHeight/);
  });
  it("every accepted asset and motion entry rebuilds from its serialized form to the same revision", () => {
    const a = build({ scene, shots, assets, motion });
    const again = build({ scene: JSON.parse(a.sceneJson), shots: JSON.parse(JSON.stringify(a.shots)), assets: JSON.parse(JSON.stringify(a.assets)), motion: JSON.parse(JSON.stringify(a.motion)) });
    expect(again.revision).toBe(a.revision);
    // A near-grid duration that is accepted must also be accepted, unchanged, from what was stored.
    const nudged = withClip("sway", (c) => { c.durationS = 1 + 4e-10; });
    const b = build(nudged);
    const c = build({ scene, shots, assets, motion: JSON.parse(JSON.stringify(b.motion)) });
    expect(c.revision).toBe(b.revision);
  });
});
