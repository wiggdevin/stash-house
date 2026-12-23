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

describe("one clock for checks and evaluator (ticks of 1/24,000 s)", () => {
  const cakeHiddenAtHalf = (durationS: number) => variant((s, shots) => {
    shots[0]!.durationS = durationS;
    (s.beats["shot-a"] as any).needs = [{ from: 0, to: 0.5, kind: "visible", memberId: "cake" }];
    (s.beats["shot-a"] as any).tracks.cake = { visibility: [{ at: 0.5, shown: false }] };
    (s.beats["shot-b"] as any).needs = [{ from: 0, to: 1, kind: "visible", memberId: "bo" }];
  });
  it("does not call a member hidden inside a span that ends where it hides, whatever the shot's length", () => {
    for (const d of [2, 2.000001, 2.0000004, 1.999999, 2.1000003]) expect(issues(cakeHiddenAtHalf(d)).filter((i) => i.rule === "needed-hidden"), `${d} s`).toEqual([]);
  });
  it("does not call a supported member floating at the first instant of the next shot", () => {
    const input = variant((s, shots) => {
      shots[0]!.durationS = 2.0000004;
      s.members.cake!.initial = pose([0.06, 0.075, 0]);
      (s.beats["shot-b"] as any).needs = [{ from: 0, to: 1, kind: "supported", memberId: "cake", support: { kind: "member", id: "bo" } }];
    });
    // Shot a does not say what holds the cake up, so it floats there; shot b does, from its own first instant.
    expect(issues(input).filter((i) => i.rule === "floating").map((i) => i.shotId)).toEqual(["shot-a"]);
  });
  it("counts evidence only at the local times the span owns", () => {
    const input = variant((s, shots) => {
      shots[1]!.durationS = 0.5;
      (s.beats["shot-b"] as any).needs = [{ from: 0.5, to: 1, kind: "visible", memberId: "cake" }];
    });
    const b = shotB(input);
    const occluded = (at: number, value: number, shotId = "shot-b") => check(input, { revision: input.revision, observations: [{ memberId: "cake", shotId, timeS: at, view: "the front", kind: "visibleFraction", value }] })
      .issues.some((i) => i.rule === "occluded" && i.confidence === "confirmed" && i.memberIds.includes("cake"));
    // The span starts at tick 6,000 of the shot; a time is read as its nearest tick.
    expect(occluded(b.startS + 0.24997, 0)).toBe(false);
    expect(occluded(b.startS + 0.24999, 0)).toBe(true);
    expect(occluded(b.startS + 0.25, 0)).toBe(true);
    expect(occluded(b.endS, 0)).toBe(true);
    // Outside the show, or filed under a shot that does not own the instant: not evidence for this span.
    expect(occluded(b.endS + 5, 0)).toBe(false);
    expect(occluded(b.startS - 0.1, 0)).toBe(false);
    // Not even by a hair, and never a time that is not a number.
    for (const t of [b.endS + 5e-7, Number.NaN, Infinity]) expect(occluded(t, 0), String(t)).toBe(false);
    const first = shotB(input) && timelineOf(input).beats[0]!;
    const early = (at: number) => check(input, { revision: input.revision, observations: [{ memberId: "bo", shotId: first.shotId, timeS: at, view: "the front", kind: "visibleFraction", value: 0 }] })
      .issues.some((i) => i.rule === "occluded" && i.confidence === "confirmed" && i.memberIds.includes("bo"));
    expect([early(0), early(-5e-7)]).toEqual([true, false]);
  });
  it("lets an allowed contact keep its last instant and no more", () => {
    const at = (to: number) => issues(variant((s, shots) => {
      shots[0]!.durationS = 2.000001;
      s.members.cake!.initial = pose([0.06, 0, 0]);
      for (const b of Object.values(s.beats) as any[]) b.allowedContacts = [{ a: "cake", b: "bo", from: 0, to }];
    })).some((i) => i.rule === "passing-through" && i.memberIds.includes("cake") && i.memberIds.includes("bo"));
    expect(at(1)).toBe(false);
    expect(at(0.5)).toBe(true);
  });
});

describe("pose changes from what a shot starts with", () => {
  const lateKey = (at: number) => variant((s) => { (s.beats["shot-b"] as any).tracks.cake = { poses: [{ at, ...pose([0.02, 0, 0.04], 0) }] }; });
  const short = (input: Snapshot) => issues(input).filter((i) => i.rule === "shorter-than-frame" && i.memberIds.includes("cake"));
  it("warns when a shot's first key follows its inherited pose by less than a frame", () => {
    // 0.005 of 1.5 s is 7.5 ms.
    expect(short(lateKey(0.005))).toMatchObject([{ shotId: "shot-b", startS: 2, message: expect.stringMatching(/pose change/) }]);
  });
  it("stays quiet when the first key comes a frame or more later, or changes nothing", () => {
    expect(short(lateKey(0.1))).toEqual([]);
    expect(short(variant((s) => { (s.beats["shot-b"] as any).tracks.cake = { poses: [{ at: 0.005, ...pose([0, 0, 0.04], 0) }] }; }))).toEqual([]);
  });
});

describe("turn speed at the limit", () => {
  /** A steady turn of `degPerS`, keyed every 0.1 s over 4 s of a 10 s shot, where one step of the time grid is 10 µs. */
  const fast = (degPerS: number) => issues(variant((s, shots) => {
    shots[0]!.durationS = 10;
    (s.beats["shot-a"] as any).tracks.cake = { poses: Array.from({ length: 41 }, (_, i) => ({ at: 0.1 + i * 0.01, ...pose([0, 0, 0.04], (i * degPerS * 0.1) % 360) })) };
  })).some((i) => i.rule === "teleport" && i.memberIds.includes("cake"));
  it("does not take the time grid's own rounding for speed", () => {
    expect(fast(700)).toBe(false);
    expect(fast(719.992)).toBe(false);
    expect(fast(722)).toBe(true);
  });
});
