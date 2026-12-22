// The check contract: a pure report for one revision (B4, D4), faults owned by the shot they happen in (B7), handovers
// compared as whole transforms (B6), fixes that are proven safe (W8), unique ids (W11) and sub-frame spans (D10).
import { describe, expect, it } from "vitest";
import { check } from "../src/check.ts";
import { bakeIn, evaluate, newContext, timelineOf } from "../src/evaluate.ts";
import { qaxis, qmul } from "../src/math.ts";
import type { SceneIssue, Snapshot } from "../src/types.ts";
import { build } from "./fixtures/build.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { evidence } from "./fixtures/evidence.ts";
import { pose, proofScene } from "./fixtures/proof.ts";

const base = cleanScene();
const make = (f: (s: any) => void, shots: any = base.shots) => { const s = structuredClone(base.scene) as any; f(s); return build({ scene: s, shots, assets: base.profiles }); };
const rule = (input: Snapshot, r: string) => check(input).issues.filter((i) => i.rule === r);

describe("a report is a pure function of the snapshot (B4, D4)", () => {
  it("does not depend on what was evaluated before", () => {
    const fresh = () => make((s) => { s.beats["shot-b"].tracks.ava = { moves: [{ from: 0, to: 1, kind: "reach", hand: "right", targetId: "bo" }] }; });
    const a = fresh(), b = fresh();
    expect(b.revision).toBe(a.revision);
    // Seek around b first, at times that are not frames; at 8c00bde this filled shared diagnostics that check read.
    for (const t of [2.013, 2.41, 3.07, 0.5]) evaluate(b, t);
    const ra = check(a), rb = check(b);
    expect(rb).toEqual(ra);
    expect(check(a)).toEqual(ra);
    expect(ra.issues.some((i) => i.rule === "reach-out-of-range")).toBe(true);
  });

  it("names its revision, also when clean, and refuses evidence from another revision", () => {
    const clean = check(base.input, evidence(base.input, { colors: { ava: [0.85, 0.35, 0.25], bo: [0.2, 0.45, 0.85] }, text: { sign: "HELLO" }, visible: { ava: 1, bo: 1, cake: 1, sign: 1 } }));
    expect(clean).toEqual({ revision: base.input.revision, issues: [] });
    const moved = make((s) => { s.members.cake.initial = pose([0.01, 0, 0.04]); });
    expect(() => check(moved, evidence(base.input, { text: { sign: "HELLO" } }))).toThrow(/another version of the stage/);
  });

  it("evidence counts only for its shot, time and view", () => {
    const seen = evidence(base.input, { text: { sign: "HFLL0" } });
    const issue = check(base.input, seen).issues.find((i) => i.rule === "lettering")!;
    expect(issue.message).toMatch(/from the front at 1\.0 s in shot 1/);
    // Moved to a time outside every need span it is no longer evidence for that shot.
    const elsewhere = { ...seen, observations: seen.observations.map((o) => ({ ...o, shotId: "shot-b", timeS: 0.5 })) };
    expect(check(base.input, elsewhere).issues.filter((i) => i.rule === "lettering" && i.severity === "error")).toEqual([]);
  });
});

describe("faults belong to the shot they happen in (B7, D10)", () => {
  it("does not blame the earlier shot for the first frame of the next", () => {
    // The cake is needed through shot a and hidden from the first instant of shot b, which owns that instant.
    const input = make((s) => {
      s.beats["shot-a"].needs = [{ from: 0, to: 1, kind: "visible", memberId: "cake" }];
      s.beats["shot-b"].needs = [{ from: 0.5, to: 1, kind: "visible", memberId: "bo" }];
      s.beats["shot-b"].tracks.cake = { visibility: [{ at: 0, shown: false }] };
    });
    expect(rule(input, "needed-hidden")).toEqual([]);
  });

  it("catches a need shorter than a frame, and says it is shorter than a frame", () => {
    // 13.5 ms of shot b (2.7965 s to 2.81 s) holds no 24 fps frame at all.
    const input = make((s) => {
      s.beats["shot-b"].tracks.cake = { visibility: [{ at: 0, shown: false }] };
      s.beats["shot-b"].needs = [{ from: 0, to: 1, kind: "visible", memberId: "bo" }, { from: 0.531, to: 0.54, kind: "visible", memberId: "cake" }];
    });
    const hidden = rule(input, "needed-hidden");
    expect(hidden.map((i) => i.shotId)).toEqual(["shot-b"]);
    const short = rule(input, "shorter-than-frame");
    expect(short).toHaveLength(1);
    expect(short[0]).toMatchObject({ shotId: "shot-b", severity: "warning" });
    expect(short[0]!.message).toMatch(/requirement \(visible\) in shot 2 .* lasts 14 ms, less than one frame/);
  });

  it("warns about a move shorter than a frame too, naming the shot (D10)", () => {
    // A wave of 0.012 of a 1.5 s shot is 18 ms.
    const input = make((s) => { s.beats["shot-b"].tracks.bo = { moves: [{ from: 0.5, to: 0.512, kind: "wave", hand: "right" }] }; });
    const short = rule(input, "shorter-than-frame");
    expect(short).toHaveLength(1);
    expect(short[0]).toMatchObject({ shotId: "shot-b", memberIds: ["bo"] });
    expect(short[0]!.message).toMatch(/A wave in shot 2 .* lasts 18 ms, less than one frame/);
  });
});

describe("handovers and jumps compare whole transforms (B6)", () => {
  it("reports a handover whose receiving grip turns the object, and passes the derived grip", () => {
    const proof = proofScene();
    expect(rule(proof.input, "handover")).toEqual([]);
    expect(rule(proof.input, "teleport")).toEqual([]);
    // The receiver's own authored grip: the key would turn in the handover (150.8° at 8c00bde, with no issue).
    const s = structuredClone(proof.scene) as any;
    s.beats["shot-hand"].holds[1].offset = { positionM: [0, 0, 0], rotation: qaxis([1, 0, 0], Math.PI / 2) };
    const input = build({ scene: s, shots: proof.shots, assets: proof.input.assets });
    const issue = rule(input, "handover")[0]!;
    expect(issue).toMatchObject({ severity: "error", confidence: "confirmed", shotId: "shot-hand" });
    expect(issue.message).toMatch(/turns \d+° when Ava passes it to Bo/);
  });

  it("reports a member that turns at once at the start of a shot", () => {
    const end = evaluate(base.input, 2, "out").members.ava!.world;
    const input = make((s) => { s.beats["shot-b"].tracks.ava = { poses: [{ at: 0, positionM: end.positionM, rotation: qmul(end.rotation, qaxis([0, 1, 0], Math.PI / 2)) }] }; });
    const jump = rule(input, "teleport")[0]!;
    expect(jump).toMatchObject({ shotId: "shot-b", memberIds: ["ava"] });
    expect(jump.message).toMatch(/turns 90° at once at 2\.0 s in shot 2/);
  });
});

describe("fixes and ids (W8, W11, nits)", () => {
  it("offers a fix only when applying it creates no new problem anywhere", () => {
    const typo = (otherShot: string) => make((s) => {
      s.members.sign.source.text = "HELO";
      s.beats["shot-b"].needs.push({ from: 0, to: 1, kind: "lettering", memberId: "sign", text: otherShot });
    });
    // Shot b wants the sign to read "HELO" too: rewriting it to "HELLO" would break shot b, so no fix is offered.
    const unsafe = rule(typo("HELO"), "lettering").find((i) => i.shotId === "shot-a")!;
    expect(unsafe.severity).toBe("error");
    expect(unsafe.fix).toBeUndefined();
    // When shot b agrees with shot a, the fix is offered.
    const safe = rule(typo("HELLO"), "lettering").find((i) => i.shotId === "shot-a")!;
    expect(safe.fix).toBeDefined();
  });

  it("gives every problem its own id, with each part escaped", () => {
    const shots = [{ ...base.shots[0]!, id: "a:b%c" }, base.shots[1]!];
    const s = structuredClone(base.scene) as any;
    s.beats["a:b%c"] = s.beats["shot-a"]; delete s.beats["shot-a"];
    s.members.sign.source.text = "HELO";
    s.members.cake.initial = pose([0, -0.006, 0.04]);
    const input = build({ scene: s, shots, assets: base.profiles });
    const issues: readonly SceneIssue[] = check(input).issues;
    expect(new Set(issues.map((i) => i.id)).size).toBe(issues.length);
    const lettering = issues.find((i) => i.rule === "lettering")!;
    expect(lettering.id.split(":")[1]).toBe(encodeURIComponent("a:b%c"));
    expect(decodeURIComponent(lettering.id.split(":")[1]!)).toBe("a:b%c");
  });

  it("merges a problem that repeats in one shot into one issue with its times", () => {
    const input = make((s) => {
      s.beats["shot-b"].tracks.cake = { poses: [{ at: 0.2, ...pose([0.05, 0, 0.04]) }, { at: 0.21, ...pose([0.05, 0, 0.04]) }, { at: 0.6, ...pose([-0.05, 0, 0.04]) }, { at: 0.61, ...pose([-0.05, 0, 0.04]) }] };
    });
    const jumps = rule(input, "teleport");
    expect(jumps).toHaveLength(1);
    expect(jumps[0]!.message).toMatch(/\d times from/);
    expect(jumps[0]!.endS).toBeGreaterThan(jumps[0]!.startS);
  });

  it("says a shot has no written requirements, and counts steps as two per stride", () => {
    const input = make((s) => {
      s.beats["shot-b"].needs = [];
      s.beats["shot-a"].tracks.ava.poses[0] = { at: 1, ...pose([0.5, 0, 0], 90) };
    });
    expect(rule(input, "no-needs")[0]!.message).toBe("This shot has no written requirements, so nothing in shot 2 (“Bo waves”) can be checked.");
    const c = newContext(input);
    bakeIn(c, Array.from({ length: 400 }, (_, k) => (k / 399) * timelineOf(input).totalS));
    const cad = [...c.diagnostics.fastWalk.values()][0]!.cadenceHz;
    const walk = rule(input, "walk-too-fast")[0]!;
    expect(walk.message).toContain(`${(2 * cad).toFixed(1)} steps a second`);
  });

  it("orders ids by code unit, not by locale", () => {
    const issues = check(make((s) => { s.members.Zed = { ...s.members.cake, name: "Zed", initial: pose([0.02, -0.006, 0.04]) }; s.members.cake.initial = pose([0, -0.006, 0.04]); })).issues;
    const sinking = issues.filter((i) => i.rule === "sinking" && i.shotId === "shot-a").map((i) => i.memberIds[0]);
    expect(sinking).toEqual(["Zed", "cake"]);
  });
});
