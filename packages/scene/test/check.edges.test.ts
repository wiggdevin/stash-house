// Check rules at their edges, review round 4: stationary members after an odd shot length (H), one half-open rule
// for every requirement kind (I), and changes shorter than a frame across shot boundaries (J).
import { describe, expect, it } from "vitest";
import { check, type CheckEvidence } from "../src/check.ts";
import { timelineOf } from "../src/evaluate.ts";
import { qangle } from "../src/math.ts";
import type { Quat, SceneV1, ShotInput, Snapshot } from "../src/types.ts";
import { build } from "./fixtures/build.ts";
import { variant } from "./fixtures/clean.ts";
import { pose, proofScene } from "./fixtures/proof.ts";

const issues = (input: Snapshot, ev?: CheckEvidence) => check(input, ev).issues;

describe("no false turns on stationary members (H)", () => {
  it("reports no teleport when the second shot lasts 1.500001 s", () => {
    const input = variant((_s, shots) => { shots[1]!.durationS = 1.500001; });
    expect(issues(input).filter((i) => i.rule === "teleport").map((i) => i.message)).toEqual([]);
  });
  it("measures the angle between nearly equal rotations stably, normalising both", () => {
    const q: Quat = [0.1, 0.7, -0.2, 0.68];
    const n = Math.hypot(...q);
    const unit = q.map((x) => x / n) as unknown as Quat;
    const scaled = unit.map((x) => x * (1 + 1e-9)) as unknown as Quat;
    expect(qangle(unit, scaled)).toBeLessThan(1e-12);
    expect(qangle(q, unit)).toBeLessThan(1e-12);
    const tiny = 1e-7, turned: Quat = [Math.sin(tiny / 2), 0, 0, Math.cos(tiny / 2)];
    expect(qangle([0, 0, 0, 1], turned)).toBeCloseTo(tiny, 15);
  });
});

describe("one half-open rule for every requirement kind (I)", () => {
  const handover = (to: number) => {
    const { scene, shots, assets } = proofScene();
    const s = structuredClone(scene) as any;
    s.beats["shot-hand"].needs[0].to = to;
    return build({ scene: s, shots, assets: Object.fromEntries(Object.values(assets).map((a) => [a.profile.digest, a.profile])) });
  };
  it("passes a handover inside its requirement and fails one that happens exactly at its end", () => {
    expect(issues(handover(0.8)).filter((i) => i.rule === "handover")).toEqual([]);
    expect(issues(handover(0.5)).filter((i) => i.rule === "handover")).toHaveLength(1);
  });

  it("does not excuse the instant a support requirement ends", () => {
    // The cake floats 1 cm up the whole time. Shot a says it rests on Bo, so only shot b, from its first instant
    // (2 s, where shot a's requirement ends), is floating.
    const input = variant((s) => {
      s.members.cake!.initial = pose([0, 0.01, 0.04]);
      (s.beats["shot-a"] as any).needs.push({ from: 0, to: 1, kind: "supported", memberId: "cake", support: { kind: "member", id: "bo" } });
    });
    const floating = issues(input).filter((i) => i.rule === "floating" && i.memberIds.includes("cake"));
    expect(floating.map((i) => i.shotId)).toEqual(["shot-b"]);
    expect(floating[0]!.startS).toBe(2);
  });

  it("uses evidence at the very start of a requirement shorter than the evidence tolerance", () => {
    const input = variant((s, shots) => {
      shots[1]!.durationS = 0.5;
      (s.beats["shot-b"] as any).needs = [{ from: 0, to: 1, kind: "visible", memberId: "bo" }, { from: 0.2, to: 0.200001, kind: "visible", memberId: "cake" }];
    });
    const b = timelineOf(input).beats[1]!, start = b.startS + 0.2 * b.durationS;
    const ev: CheckEvidence = { revision: input.revision, observations: [{ memberId: "cake", shotId: "shot-b", timeS: start, view: "the front", kind: "visibleFraction", value: 0 }] };
    expect(issues(input, ev).some((i) => i.rule === "occluded" && i.confidence === "confirmed" && i.memberIds.includes("cake"))).toBe(true);
  });
});

describe("changes shorter than a frame across shots and from the start (J)", () => {
  const sub = (edit: (s: SceneV1, shots: ShotInput[]) => void) => issues(variant(edit)).filter((i) => i.rule === "shorter-than-frame" && i.memberIds.includes("cake"));
  it("warns when a member is hidden at the end of one shot and shown at the start of the next", () => {
    expect(sub((s) => {
      (s.beats["shot-a"] as any).tracks.cake = { visibility: [{ at: 0.994, shown: false }] };
      (s.beats["shot-b"] as any).tracks.cake = { visibility: [{ at: 0, shown: true }] };
    })).toHaveLength(1);
  });
  it("warns when a pose lasts less than a frame before the next shot's first pose", () => {
    expect(sub((s) => {
      (s.beats["shot-a"] as any).tracks.cake = { poses: [{ at: 0.995, ...pose([0.02, 0, 0.04]) }] };
      (s.beats["shot-b"] as any).tracks.cake = { poses: [{ at: 0, ...pose([-0.02, 0, 0.04]) }] };
    })).toHaveLength(1);
  });
  it("warns when the first pose comes less than a frame after the member's starting pose", () => {
    expect(sub((s) => {
      (s.beats["shot-a"] as any).tracks.cake = { poses: [{ at: 0.005, ...pose([0.02, 0, 0.04]) }] };
    })).toHaveLength(1);
  });
  it("stays quiet when the change across the boundary lasts a frame or more", () => {
    expect(sub((s) => {
      (s.beats["shot-a"] as any).tracks.cake = { visibility: [{ at: 0.9, shown: false }], poses: [{ at: 0.5, ...pose([0.02, 0, 0.04]) }] };
      (s.beats["shot-b"] as any).tracks.cake = { visibility: [{ at: 0, shown: true }], poses: [{ at: 0.1, ...pose([-0.02, 0, 0.04]) }] };
    })).toEqual([]);
  });
});
