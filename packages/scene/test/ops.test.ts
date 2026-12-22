// Typed edits: expected revision, all or nothing, exact inverse. And the shot lifecycle (S2).
import { describe, expect, it } from "vitest";
import { check as checkReport } from "../src/check.ts";
import { evaluate, timelineOf } from "../src/evaluate.ts";
import { applyOps, type EditOp } from "../src/ops.ts";
import type { SceneV1, ShotInput, Snapshot } from "../src/types.ts";
import { build } from "./fixtures/build.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { pose } from "./fixtures/proof.ts";

const base = cleanScene();
const check = (input: Snapshot) => checkReport(input).issues;
const apply = (input: Snapshot, ops: EditOp[]) => {
  const r = applyOps(input, ops, input.revision);
  if (!r.ok) throw new Error(r.errors.join("; "));
  return { inverse: r.inverse, input: r.snapshot, scene: r.snapshot.scene, revision: r.snapshot.revision };
};
const withShots = (input: Snapshot, shots: ShotInput[], scene: SceneV1 = input.scene) => build({ scene, shots, assets: input.assets, motion: input.motion });
const at = (input: Snapshot, shotId: string, u: number) => { const b = timelineOf(input).beats.find((x) => x.shotId === shotId)!; return b.startS + u * b.durationS; };

describe("applyOps", () => {
  it("refuses a stale revision as a conflict and changes nothing", () => {
    const r = applyOps(base.input, [{ op: "setCard", card: { widthM: 0.3, heightM: 0.2 } }], "0".repeat(64));
    expect(r).toMatchObject({ ok: false, conflict: true });
  });

  it("is all or nothing: one bad edit refuses the batch", () => {
    const snapshot = structuredClone(base.input.scene);
    const r = applyOps(base.input, [
      { op: "setKey", shotId: "shot-b", memberId: "bo", key: { at: 0.5, ...pose([0.05, 0, 0], -90) } },
      { op: "removeKey", shotId: "shot-b", memberId: "bo", at: 0.25 },
    ], base.input.revision);
    expect(r).toMatchObject({ ok: false, conflict: false });
    expect(!r.ok && r.errors[0]).toMatch(/edit 2 \(removeKey\): no key at 0.25/);
    expect(base.input.scene).toEqual(snapshot);
  });

  it("validates the result: a character can't be held, a member can't reach itself", () => {
    const r1 = applyOps(base.input, [{ op: "addHold", shotId: "shot-a", hold: { from: 0, to: 1, objectId: "bo", holderId: "ava", hand: "right", offset: pose([0, 0, 0]) } }], base.input.revision);
    expect(!r1.ok && r1.errors.join()).toMatch(/characters cannot be held/);
    const r2 = applyOps(base.input, [{ op: "addMove", shotId: "shot-a", memberId: "bo", move: { from: 0, to: 1, kind: "reach", hand: "left", targetId: "bo" } }], base.input.revision);
    expect(!r2.ok && r2.errors.join()).toMatch(/reach for itself/);
    const r3 = applyOps(base.input, [{ op: "patchMember", id: "bo", patch: { heightM: -1 } }], base.input.revision);
    expect(r3.ok).toBe(false);
  });

  it("returns an inverse that restores the scene and its revision exactly", () => {
    const ops: EditOp[] = [
      { op: "setKey", shotId: "shot-b", memberId: "bo", key: { at: 0.5, ...pose([0.05, 0, 0.01], -90) } },
      { op: "patchMember", id: "cake", patch: { heightM: 0.03, shown: false } },
      { op: "setMember", id: "star", member: { name: "the star", role: "prop", source: { kind: "empty" }, heightM: 0.01, initial: pose([0, 0.1, 0]), shown: true } },
      { op: "addNeed", shotId: "shot-b", need: { from: 0, to: 1, kind: "visible", memberId: "star" } },
      { op: "setViewer", viewer: { ...base.scene.viewer, sweepDeg: 10 } },
      { op: "removeMove", shotId: "shot-a", memberId: "ava", index: 0 },
    ];
    const a = apply(base.input, ops);
    expect(a.revision).not.toBe(base.input.revision);
    expect(a.scene.members.star).toBeDefined();
    const back = apply(a.input, a.inverse);
    expect(back.scene).toEqual(base.input.scene);
    expect(back.revision).toBe(base.input.revision);
  });

  it("drops empty tracks so the scene does not grow from edits that cancel out", () => {
    const a = apply(base.input, [{ op: "setKey", shotId: "shot-b", memberId: "cake", key: { at: 0.5, ...pose([0, 0, 0.04]) } }]);
    const b = apply(a.input, [{ op: "removeKey", shotId: "shot-b", memberId: "cake", at: 0.5 }]);
    expect(b.scene.beats["shot-b"]!.tracks.cake).toBeUndefined();
  });

  it("refuses an empty batch or one that is too large", () => {
    expect(applyOps(base.input, [], base.input.revision).ok).toBe(false);
    const many = Array.from({ length: 300 }, (): EditOp => ({ op: "setViewer", viewer: base.scene.viewer }));
    expect(applyOps(base.input, many, base.input.revision).ok).toBe(false);
  });
});

describe("shot lifecycle", () => {
  const shots = base.shots;

  it("delete: the beat is excluded but kept; restoring the shot brings the action back", () => {
    const deleted = withShots(base.input, [shots[1]!]);
    expect(timelineOf(deleted).orphans).toEqual(["shot-a"]);
    expect(deleted.scene.beats["shot-a"]).toBeDefined();
    // Ava no longer walks: she stays at her initial pose.
    expect(evaluate(deleted, 1).members.ava!.world.positionM).toEqual(base.scene.members.ava!.initial.positionM);
    const restored = withShots(deleted, shots);
    expect(restored.revision).toBe(base.input.revision);
    expect(evaluate(restored, 1.5)).toEqual(evaluate(base.input, 1.5));
  });

  it("duplicate: the new shot gets a copy of the beat in the same transaction; undo removes it", () => {
    const dupShots = [shots[0]!, { ...shots[0]!, id: "shot-a2", title: "Ava walks again" }, shots[1]!];
    const r = apply(withShots(base.input, dupShots), [{ op: "cloneBeat", fromShotId: "shot-a", toShotId: "shot-a2" }]);
    expect(r.scene.beats["shot-a2"]).toEqual(r.scene.beats["shot-a"]);
    const inp = r.input;
    // Ava's key at the end of the copy is the same place, so she arrives there again (from where she already is).
    expect(evaluate(inp, at(inp, "shot-a2", 1)).members.ava!.world.positionM).toEqual(evaluate(inp, at(inp, "shot-a", 1)).members.ava!.world.positionM);
    expect(applyOps(r.input, [{ op: "cloneBeat", fromShotId: "shot-a", toShotId: "shot-a2" }], r.input.revision).ok).toBe(false);
    const undone = apply(r.input, r.inverse);
    expect(undone.scene.beats["shot-a2"]).toBeUndefined();
  });

  it("blank shot: inherits the previous end pose and is flagged for missing intent", () => {
    const blankShots = [shots[0]!, { id: "shot-x", title: "", caption: "", durationS: 1, transition: "cut" as const }, shots[1]!];
    const inp = withShots(base.input, blankShots);
    const end = evaluate(inp, at(inp, "shot-a", 1)).members.ava!.world;
    for (const u of [0, 0.5, 1]) expect(evaluate(inp, at(inp, "shot-x", u) - (u === 1 ? 1e-6 : 0)).members.ava!.world.positionM).toEqual(end.positionM);
    expect(check(inp).find((i) => i.rule === "blank-shot")).toMatchObject({ shotId: "shot-x", message: expect.stringContaining("Shot 2") });
  });

  it("reorder: the action moves with its shot", () => {
    const re = withShots(base.input, [shots[1]!, shots[0]!]);
    // Bo now waves first; Ava's walk now ends the show, at her keyed spot.
    expect(timelineOf(re).beats.map((b) => b.shotId)).toEqual(["shot-b", "shot-a"]);
    expect(evaluate(re, 0.5).members.ava!.world.positionM).toEqual(base.scene.members.ava!.initial.positionM);
    expect(evaluate(re, timelineOf(re).totalS).members.ava!.world.positionM[0]).toBeCloseTo(-0.035, 9);
    expect(re.revision).not.toBe(base.input.revision);
  });

  it("undo: inverses of a chain of edits restore the scene step by step", () => {
    const e1 = apply(base.input, [{ op: "patchMember", id: "bo", patch: { name: "Bob" } }]);
    const e2 = apply(e1.input, [{ op: "setKey", shotId: "shot-b", memberId: "bo", key: { at: 1, ...pose([0.07, 0, 0], -90) } }]);
    const u2 = apply(e2.input, e2.inverse);
    expect(u2.scene).toEqual(e1.scene);
    const u1 = apply(u2.input, e1.inverse);
    expect(u1.scene).toEqual(base.input.scene);
  });
});

describe("undo after removing the last member of an asset (item 1)", () => {
  /** Remove a member and everything in the beats that refers to it, in one batch. */
  const removal = (input: Snapshot, id: string): EditOp[] => {
    const ops: EditOp[] = [];
    for (const [shotId, b] of Object.entries(input.scene.beats)) {
      const beat = structuredClone(b) as any;
      const refs = (x: any) => [x.memberId, x.objectId, x.holderId, x.a, x.b].includes(id);
      beat.needs = beat.needs.filter((x: any) => !refs(x));
      beat.holds = beat.holds.filter((x: any) => !refs(x));
      if (beat.allowedContacts) beat.allowedContacts = beat.allowedContacts.filter((x: any) => !refs(x));
      delete beat.tracks[id];
      ops.push({ op: "setBeat", shotId, beat });
    }
    ops.push({ op: "setMember", id, member: null });
    return ops;
  };
  it("restores the revision and the profile for a prop", () => {
    const gone = apply(base.input, removal(base.input, "cake"));
    expect(Object.keys(gone.input.assets)).not.toContain(base.assets.cake.profile.digest);
    const back = apply(gone.input, gone.inverse);
    expect(back.revision).toBe(base.input.revision);
    expect(back.input.assets).toEqual(base.input.assets);
    expect(check(back.input).some((i) => i.rule === "missing-model")).toBe(false);
    expect(evaluate(back.input, 1)).toEqual(evaluate(base.input, 1));
  });
  it("restores the motion too, so clips still play after undo", async () => {
    const { clipScene } = await import("./fixtures/clip.ts");
    const cs = clipScene();
    const gone = apply(cs.input, removal(cs.input, "fig"));
    const back = apply(gone.input, gone.inverse);
    expect(back.revision).toBe(cs.input.revision);
    expect(back.input.motion).toEqual(cs.input.motion);
    expect(check(back.input).some((i) => i.rule === "clip-unsupported" || i.rule === "missing-model")).toBe(false);
    expect(evaluate(back.input, 0.6)).toEqual(evaluate(cs.input, 0.6));
  });
});
