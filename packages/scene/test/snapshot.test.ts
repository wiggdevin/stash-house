// The one snapshot constructor (D1): validated, normalised, quantised (D2), measured as stored (D6), frozen and
// never aliasing its input (W9). evaluate, check and export accept nothing else.
import { describe, expect, it } from "vitest";
import { check } from "../src/check.ts";
import { bake, evaluate } from "../src/evaluate.ts";
import { exportStage, planExport } from "../src/export/index.ts";
import { utf8 } from "../src/hash.ts";
import { applyOps } from "../src/ops.ts";
import { LIMITS, serializeScene } from "../src/schema.ts";
import { buildSnapshot, isSnapshot } from "../src/snapshot.ts";
import { build, MAKE_ID, refusal } from "./fixtures/build.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { clipScene } from "./fixtures/clip.ts";
import { pose } from "./fixtures/proof.ts";

const base = cleanScene();
const edit = (f: (s: any) => void) => { const s = structuredClone(base.scene) as any; f(s); return s; };
const withCakeKey = (at: number) => build({ scene: edit((s) => { s.members.cake.shown = false; s.beats["shot-a"].tracks.cake = { visibility: [{ at, shown: true }] }; }), shots: base.shots, assets: base.profiles });

describe("time quantisation (B2, D2)", () => {
  it("stores, hashes and evaluates the same instant: keys that differ below the grid are one scene", () => {
    const a = withCakeKey(0.5), b = withCakeKey(0.5000000001);
    expect(b.scene.beats["shot-a"]!.tracks.cake!.visibility![0]!.at).toBe(0.5);
    expect(b.revision).toBe(a.revision);
    // At 8c00bde these two had one revision but disagreed here (true vs false).
    expect(evaluate(b, 1).members.cake!.shown).toBe(evaluate(a, 1).members.cake!.shown);
    expect(evaluate(a, 1).members.cake!.shown).toBe(true);
  });

  it("lands a query on the stored key: a key at 1/3 is reached at 1/3 of the shot", () => {
    const s = withCakeKey(1 / 3);
    expect(s.scene.beats["shot-a"]!.tracks.cake!.visibility![0]!.at).toBe(0.333333);
    // Shot a lasts 2 s, so the key is at 2/3 s. At 8c00bde this read false.
    expect(evaluate(s, 2 / 3).members.cake!.shown).toBe(true);
    // The key's tick is round(0.333333 * 48,000) = 16,000, frame 16. A time is read as its nearest tick: 0.66665 s is
    // tick 16,000 and the key has happened; 0.66664 s is tick 15,999, before it.
    expect(evaluate(s, 0.66665).members.cake!.shown).toBe(true);
    expect(evaluate(s, 0.66664).members.cake!.shown).toBe(false);
    expect(evaluate(s, 0.6666).members.cake!.shown).toBe(false);
  });

  it("keys that collapse onto one instant are refused, not silently merged", () => {
    const errors = refusal({ scene: edit((s) => { s.beats["shot-b"].tracks.bo = { poses: [{ at: 0.5, ...pose([0, 0, 0]) }, { at: 0.5000000001, ...pose([0.01, 0, 0]) }] }; }), shots: base.shots, assets: base.profiles });
    expect(errors.join(" ")).toMatch(/shot-b/);
  });
});

describe("the size limit measures the stored bytes (B3, D6)", () => {
  // Long decimals and near-duplicate instants: the stored form, not the measured draft, is what must fit.
  const heavy = (beats: number) => edit((s) => {
    const keys = Array.from({ length: 40 }, (_, i) => ({ at: i / 41, ...pose([0.0123456789123, 0, -0.0123456789123], 12.3456789) }));
    for (let k = 0; k < beats; k++) s.beats[`s${k}`] = { needs: [], holds: [], tracks: { ava: { poses: keys }, bo: { poses: keys } } };
  });

  it("reports the exact UTF-8 size of the canonical JSON it stores", () => {
    const snap = base.input;
    expect(snap.sceneJson).toBe(serializeScene(snap.scene));
    expect(snap.sceneBytes).toBe(utf8(snap.sceneJson).length);
    expect(JSON.parse(snap.sceneJson)).toEqual(snap.scene);
  });

  it("refuses a scene whose stored form is over the limit, and accepts one under it", () => {
    let n = 1;
    while (buildSnapshot({ scene: heavy(n), shots: base.shots, assets: base.profiles }).ok) n++;
    const errors = refusal({ scene: heavy(n), shots: base.shots, assets: base.profiles });
    expect(errors.join(" ")).toMatch(new RegExp(`over the ${LIMITS.serializedBytes} byte limit`));
    const under = build({ scene: heavy(n - 1), shots: base.shots, assets: base.profiles });
    expect(under.sceneBytes).toBeLessThanOrEqual(LIMITS.serializedBytes);
    expect(utf8(under.sceneJson).length).toBe(under.sceneBytes);
  });

  it("counts multi-byte text in bytes, not characters", () => {
    const s = build({ scene: edit((x) => { x.members.sign.source.text = "ÉTÉ ☀"; }), shots: base.shots, assets: base.profiles });
    expect(s.sceneBytes).toBe(Buffer.byteLength(s.sceneJson, "utf8"));
    expect(s.sceneBytes).toBeGreaterThan(s.sceneJson.length);
  });
});

describe("external ids follow the storyboard's limits (D6)", () => {
  it("accepts storyboard ids, long shot ids and item ids up to their limits; member ids stay strict", () => {
    const shotId = "s".repeat(100), itemId = "i".repeat(200);
    const ok = build({
      scene: edit((s) => { s.beats[shotId] = s.beats["shot-b"]; delete s.beats["shot-b"]; s.members.cake.source.asset.itemId = itemId; }),
      shots: [base.shots[0]!, { ...base.shots[1]!, id: shotId }], assets: base.profiles,
    });
    expect(ok.shots[1]!.id).toBe(shotId);
    expect(refusal({ scene: edit((s) => { s.storyboardMakeId = "make-1"; }), shots: base.shots, assets: base.profiles }).join(" ")).toMatch(/m_ followed by 32 hex/);
    expect(refusal({ scene: edit((s) => { s.members.cake.source.asset.itemId = "i".repeat(201); }), shots: base.shots, assets: base.profiles }).join(" ")).toMatch(/item ids are at most 200/);
    expect(refusal({ scene: base.scene, shots: [{ ...base.shots[0]!, id: "s".repeat(101) }, base.shots[1]!], assets: base.profiles }).join(" ")).toMatch(/shot ids are at most 100/);
    expect(refusal({ scene: edit((s) => { s.members["a b"] = s.members.cake; }), shots: base.shots, assets: base.profiles }).join(" ")).toMatch(/members\.a b/);
    expect(refusal({ scene: base.scene, shots: [{ ...base.shots[0]!, durationS: 0.4 }, base.shots[1]!], assets: base.profiles }).join(" ")).toMatch(/at least 0.5 s/);
    expect(refusal({ scene: base.scene, shots: [{ ...base.shots[0]!, durationS: 16 }, base.shots[1]!], assets: base.profiles }).join(" ")).toMatch(/at most 15 s/);
    expect(refusal({ scene: base.scene, shots: [{ ...base.shots[0]!, extra: 1 }, base.shots[1]!], assets: base.profiles })).not.toEqual([]);
    // An own "__proto__" key, as JSON.parse makes it: refused, not silently turned into a prototype and dropped.
    const proto = JSON.parse(JSON.stringify(base.scene).replace('"members":{', `"members":{"__proto__":${JSON.stringify(base.scene.members.cake)},`));
    expect(Object.keys(proto.members)).toContain("__proto__");
    expect(refusal({ scene: proto, shots: base.shots, assets: base.profiles }).join(" ")).toMatch(/members\.__proto__: this name is reserved/);
  });
});

describe("snapshots are frozen private copies (W9)", () => {
  it("never aliases its input: later edits to the source change nothing", () => {
    const scene = structuredClone(base.scene) as any, shots = structuredClone(base.shots) as any, assets = structuredClone(base.profiles) as any;
    const snap = build({ scene, shots, assets });
    const before = { pose: evaluate(snap, 1), rev: snap.revision, json: snap.sceneJson };
    scene.members.ava.initial.positionM[0] = 5;
    shots[0].durationS = 9;
    Object.values(assets as Record<string, any>)[0].nativeHeight = 99;
    expect(snap.revision).toBe(before.rev);
    expect(snap.sceneJson).toBe(before.json);
    expect(evaluate(snap, 1)).toEqual(before.pose);
  });

  it("is deeply frozen, and what evaluate returns cannot be used to change it", () => {
    const snap = base.input;
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.scene.members.ava!.initial.positionM)).toBe(true);
    expect(Object.isFrozen(snap.shots[0])).toBe(true);
    const f = evaluate(snap, 1);
    const p = f.members.ava!.world.positionM;
    try { (p as unknown as number[])[0] = 42; } catch { /* frozen results throw in strict mode */ }
    expect(evaluate(snap, 1).members.ava!.world.positionM).toEqual(evaluate(build({ scene: base.scene, shots: base.shots, assets: base.profiles }), 1).members.ava!.world.positionM);
    const b = bake(snap);
    try { (b.times as number[])[0] = 42; } catch { /* ignore */ }
    expect(bake(snap).times[0]).toBe(0);
  });

  it("accepts only its own result in evaluate, check, ops and export", async () => {
    const fake = { ...base.input };
    expect(isSnapshot(fake)).toBe(false);
    expect(() => evaluate(fake as any, 0)).toThrow(/buildSnapshot/);
    expect(() => bake(fake as any)).toThrow(/buildSnapshot/);
    expect(() => check(fake as any)).toThrow(/buildSnapshot/);
    expect(() => applyOps(fake as any, [{ op: "setCard", card: { widthM: 0.3, heightM: 0.2 } }], fake.revision)).toThrow(/buildSnapshot/);
    expect(() => planExport(fake as any, {})).toThrow(/buildSnapshot/);
    await expect(exportStage(fake as any, {}, { assetsTrusted: true, blenderPath: "/bin/sh" })).rejects.toThrow(/buildSnapshot/);
  });

  it("refuses a profile filed under another file's digest, and keeps only the profiles it uses", () => {
    const [d1, d2] = [base.assets.ava.profile.digest, base.assets.bo.profile.digest];
    const swapped = { ...base.profiles, [d1]: base.profiles[d2]!, [d2]: base.profiles[d1]! };
    expect(refusal({ scene: base.scene, shots: base.shots, assets: swapped }).join(" ")).toMatch(/another file/);
    expect(Object.keys(base.input.assets).sort()).toEqual([base.assets.ava, base.assets.bo, base.assets.cake].map((a) => a.profile.digest).sort());
  });

  it("refuses broken clip samples at build time and drops clips the profile does not list", () => {
    const { scene, shots, assets, motion, fig } = clipScene();
    const extra = structuredClone(motion) as any;
    extra[fig.profile.digest].clips.push({ ...extra[fig.profile.digest].clips[0], id: "unlisted" });
    const snap = build({ scene, shots, assets, motion: extra });
    expect(snap.motion[fig.profile.digest]!.clips.map((c) => c.id)).toEqual(["raise", "sway"]);
    const dup = structuredClone(motion) as any;
    dup[fig.profile.digest].clips.push(dup[fig.profile.digest].clips[0]);
    expect(refusal({ scene, shots, assets, motion: dup }).join(" ")).toMatch(/two clips are called "raise"/);
  });

  it("builds the same revision whatever order the source objects list their keys in", () => {
    const reversed = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).reverse());
    const scene = { ...edit(() => {}), members: reversed(base.scene.members as any) };
    expect(build({ scene, shots: base.shots, assets: reversed(base.profiles) as any }).revision).toBe(base.input.revision);
    expect(build({ scene: edit((s) => { s.storyboardMakeId = MAKE_ID(9); }), shots: base.shots, assets: base.profiles }).revision).not.toBe(base.input.revision);
  });
});
