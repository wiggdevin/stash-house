// Check rules at their edges: half-open requirement spans, turns between frames, separate reaches and changes that
// last less than one frame.
import { describe, expect, it } from "vitest";
import { check, type CheckEvidence } from "../src/check.ts";
import { timelineOf } from "../src/evaluate.ts";
import type { Snapshot } from "../src/types.ts";
import { variant } from "./fixtures/clean.ts";
import { pose } from "./fixtures/proof.ts";

const issues = (input: Snapshot, ev?: CheckEvidence) => check(input, ev).issues;
const shotB = (input: Snapshot) => timelineOf(input).beats.find((b) => b.shotId === "shot-b")!;

describe("requirement spans are half-open (item 8)", () => {
  // Shot b runs 2 s to 3.5 s. A need on [0, 0.5] ends at 2.75 s, a whole frame (66 / 24). The cake is hidden from that
  // instant on: it was shown for the whole requirement, so nothing is wrong.
  const input = variant((s) => {
    const b = s.beats["shot-b"] as any;
    b.needs = [{ from: 0, to: 1, kind: "visible", memberId: "bo" }, { from: 0, to: 0.5, kind: "visible", memberId: "cake" }];
    b.tracks.cake = { visibility: [{ at: 0.5, shown: false }] };
  });
  it("does not count the frame at the end of a span", () => {
    const end = shotB(input).startS + 0.5 * shotB(input).durationS;
    expect(end * 24).toBeCloseTo(66, 9);
    expect(issues(input).filter((i) => i.rule === "needed-hidden")).toEqual([]);
  });
  it("does not count evidence gathered at the end of a span", () => {
    const b = shotB(input), end = b.startS + 0.5 * b.durationS;
    const at = (timeS: number, value: number) => ({ memberId: "cake", shotId: "shot-b", timeS, view: "the front", kind: "visibleFraction" as const, value });
    const ev: CheckEvidence = { revision: input.revision, observations: [at(b.startS + 0.2, 1), at(end, 0)] };
    const r = check(input, ev);
    expect(r.issues.filter((i) => i.rule === "occluded" && i.memberIds.includes("cake") && i.confidence === "confirmed")).toEqual([]);
  });
  it("still counts the final instant of the show", () => {
    const last = variant((s) => {
      const b = s.beats["shot-b"] as any;
      b.tracks.cake = { visibility: [{ at: 1, shown: false }] };
    });
    expect(issues(last).some((i) => i.rule === "needed-hidden" && i.memberIds.includes("cake"))).toBe(true);
  });
});

describe("turns between frames (item 9)", () => {
  it("reports a half turn between u = 0.5 and 0.51 of a 2 s shot", () => {
    const input = variant((s) => {
      (s.beats["shot-a"] as any).tracks.cake = { poses: [{ at: 0.5, ...pose([0, 0, 0.04], 0) }, { at: 0.51, ...pose([0, 0, 0.04], 179) }] };
    });
    const jump = issues(input).find((i) => i.rule === "teleport" && i.memberIds.includes("cake"));
    expect(jump?.message).toMatch(/turns/);
  });
  it("lets a steady quarter turn over a second pass", () => {
    const input = variant((s) => {
      (s.beats["shot-a"] as any).tracks.cake = { poses: [{ at: 0.25, ...pose([0, 0, 0.04], 0) }, { at: 0.75, ...pose([0, 0, 0.04], 90) }] };
    });
    expect(issues(input).some((i) => i.rule === "teleport" && i.memberIds.includes("cake"))).toBe(false);
  });
});

describe("separate reaches keep separate issues (item 10)", () => {
  it("reports both of two reaches that fall short", () => {
    const input = variant((s) => {
      (s.beats["shot-b"] as any).tracks.ava = { moves: [{ from: 0, to: 0.4, kind: "reach", hand: "right", targetId: "bo" }, { from: 0.6, to: 1, kind: "reach", hand: "right", targetId: "bo" }] };
    });
    const reach = issues(input).filter((i) => i.rule === "reach-out-of-range");
    expect(reach).toHaveLength(2);
    expect(new Set(reach.map((i) => i.id)).size).toBe(2);
  });
});

describe("changes shorter than a frame (item 11)", () => {
  it("warns about a member hidden for less than a frame", () => {
    const input = variant((s) => {
      (s.beats["shot-b"] as any).tracks.cake = { visibility: [{ at: 0.1, shown: false }, { at: 0.101, shown: true }] };
    });
    expect(issues(input).some((i) => i.rule === "shorter-than-frame" && i.memberIds.includes("cake"))).toBe(true);
  });
  it("warns about two different poses less than a frame apart", () => {
    const input = variant((s) => {
      (s.beats["shot-a"] as any).tracks.cake = { poses: [{ at: 0.5, ...pose([0, 0, 0.04], 0) }, { at: 0.51, ...pose([0.02, 0, 0.04], 0) }] };
    });
    expect(issues(input).some((i) => i.rule === "shorter-than-frame" && i.memberIds.includes("cake"))).toBe(true);
  });
  it("stays quiet for visibility and poses a frame or more apart", () => {
    const input = variant((s) => {
      (s.beats["shot-b"] as any).tracks.cake = { visibility: [{ at: 0.1, shown: false }, { at: 0.2, shown: true }] };
      (s.beats["shot-a"] as any).tracks.cake = { poses: [{ at: 0.5, ...pose([0, 0, 0.04], 0) }, { at: 0.6, ...pose([0.002, 0, 0.04], 0) }] };
      (s.beats["shot-b"] as any).needs = [{ from: 0, to: 1, kind: "visible", memberId: "bo" }];
    });
    expect(issues(input).some((i) => i.rule === "shorter-than-frame")).toBe(false);
  });
});
