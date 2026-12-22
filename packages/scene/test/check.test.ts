// One scene per fault from the failure this package must prevent, plus the clean scene, evidence and fixes.
import { describe, expect, it } from "vitest";
import { check as checkReport, type CheckEvidence, type Rgb } from "../src/check.ts";
import { qaxis } from "../src/math.ts";
import { applyOps } from "../src/ops.ts";
import type { SceneIssue, Snapshot } from "../src/types.ts";
import { cleanScene, variant } from "./fixtures/clean.ts";
import { evidence } from "./fixtures/evidence.ts";
import { pose } from "./fixtures/proof.ts";

const base = cleanScene();
const check = (input: Snapshot, ev?: CheckEvidence) => checkReport(input, ev).issues;
type Seen = { colors?: Record<string, Rgb>; text?: Record<string, string>; visible?: Record<string, number> };
const FULL_SEEN: Required<Seen> = {
  colors: { ava: [0.85, 0.35, 0.25], bo: [0.2, 0.45, 0.85] },
  text: { sign: "HELLO" },
  visible: { ava: 0.9, bo: 0.95, cake: 0.8, sign: 1 },
};
const full = (input: Snapshot, over: Seen = {}) => evidence(input, { ...FULL_SEEN, ...over });
const problems = (issues: readonly SceneIssue[]) => issues.filter((i) => i.severity !== "info");
const byRule = (issues: readonly SceneIssue[], rule: string) => issues.filter((i) => i.rule === rule);
const keyMember = { name: "the key", role: "prop" as const, source: { kind: "model" as const, asset: { itemId: "item-key", digest: base.assets.key.profile.digest } }, heightM: 0.02, initial: pose([-0.05, 0, 0.03]), shown: true };
const grip = { positionM: [0, 0, 0] as const, rotation: qaxis([1, 0, 0], Math.PI / 2) };

function expectOne(issues: readonly SceneIssue[], rule: string, severity: SceneIssue["severity"], confidence: SceneIssue["confidence"], memberName: string) {
  const hits = byRule(issues, rule);
  expect(hits.length, `${rule} in ${JSON.stringify(issues.map((i) => i.id))}`).toBeGreaterThan(0);
  const i = hits[0]!;
  expect(i.severity).toBe(severity);
  expect(i.confidence).toBe(confidence);
  // One plain sentence naming the member and the moment.
  expect(i.message.toLowerCase()).toContain(memberName.toLowerCase());
  expect(i.message).toMatch(/shot \d|\d\.\d s/);
  expect(i.message.split(/[.;] /).length).toBeLessThanOrEqual(3);
  expect(i.message).not.toMatch(/socket|quaternion|OBB|bounding|NaN|undefined/i);
  return i;
}

function applyFix(input: Snapshot, issue: SceneIssue): Snapshot {
  const r = applyOps(input, issue.fix!, issue.revision);
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.snapshot;
}

describe("clean scene", () => {
  it("has no errors or warnings, and only unverified notes without evidence", () => {
    const issues = check(base.input);
    console.log("clean without evidence:", issues.map((i) => `${i.confidence} ${i.id}`).join(", "));
    expect(problems(issues)).toEqual([]);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every((i) => i.confidence === "unverified")).toBe(true);
  });
  it("has zero issues with full evidence", () => {
    const report = checkReport(base.input, full(base.input));
    expect(report).toEqual({ revision: base.input.revision, issues: [] });
  });
  it("gives stable ids: the same problem keeps its id across unrelated edits", () => {
    const broken = variant((s) => { (s.members.sign!.source as { text: string }).text = "HELO"; });
    const moved = variant((s) => { (s.members.sign!.source as { text: string }).text = "HELO"; s.members.cake!.initial = pose([0.01, 0, 0.04]); });
    const a = byRule(check(broken), "lettering"), b = byRule(check(moved), "lettering");
    expect(a.map((i) => i.id)).toEqual(b.map((i) => i.id));
    expect(a[0]!.revision).not.toBe(b[0]!.revision);
  });
});

describe("the ten faults", () => {
  it("1. required lettering absent (missing member, wrong words, wrong on screen)", () => {
    const gone = variant((s) => { delete (s.members as Record<string, unknown>).sign; });
    expectOne(check(gone), "missing-member", "error", "confirmed", "sign");
    const typo = variant((s) => { (s.members.sign!.source as { text: string }).text = "HELO"; });
    const i = expectOne(check(typo), "lettering", "error", "confirmed", "sign");
    expect(i.message).toContain("HELO");
    expect(byRule(check(applyFix(typo, i)), "lettering").filter((x) => x.severity === "error")).toEqual([]);
    const unreadable = check(base.input, full(base.input, { text: { sign: "HFLL0" } }));
    expectOne(unreadable, "lettering", "error", "confirmed", "sign");
  });

  it("2. an object teleporting (a jump at a shot boundary)", () => {
    const input = variant((s) => { (s.beats["shot-b"]!.tracks as Record<string, unknown>).ava = { poses: [{ at: 0, ...pose([0.05, 0, 0.06], 90) }] }; });
    const i = expectOne(check(input), "teleport", "error", "confirmed", "Ava");
    expect(i.shotId).toBe("shot-b");
    expect(i.message).toMatch(/doesn't follow on/);
  });

  it("3. a handover that never happens", () => {
    const input = variant((s) => {
      (s.members as Record<string, unknown>).key = keyMember;
      (s.beats["shot-a"]!.holds as unknown[]).push({ from: 0, to: 1, objectId: "key", holderId: "ava", hand: "right", offset: grip });
      (s.beats["shot-b"]!.needs as unknown[]).push({ from: 0, to: 1, kind: "handover", objectId: "key", giverId: "ava", receiverId: "bo" });
    });
    const i = expectOne(check(input), "handover", "error", "confirmed", "the key");
    expect(i.message).toMatch(/never (holds|passed)/);
  });

  it("4. a tool floating, and upside down", () => {
    const floating = variant((s) => { s.members.cake!.initial = pose([0, 0.012, 0.04]); });
    expectOne(check(floating), "floating", "warning", "possible", "the cake");
    const flipped = variant((s, _shots, profiles) => {
      profiles[base.assets.cake.profile.digest]!.up = [0, 1, 0];
      s.members.cake!.initial = { positionM: [0, 0.02, 0.04], rotation: qaxis([1, 0, 0], Math.PI) };
    });
    const i = expectOne(check(flipped), "upright", "error", "confirmed", "the cake");
    expect(i.message).toMatch(/upside down/);
    // Without a calibrated up axis the answer is unverified, never a pass.
    const unknownUp = variant((s) => { (s.beats["shot-a"]!.needs as unknown[]).push({ from: 0, to: 1, kind: "upright", memberId: "cake" }); });
    expect(byRule(check(unknownUp), "upright")[0]).toMatchObject({ confidence: "unverified", severity: "info" });
  });

  it("5. a set piece sinking into the table, with a safe fix", () => {
    const input = variant((s) => { s.members.cake!.initial = pose([0, -0.006, 0.04]); });
    const i = expectOne(check(input), "sinking", "error", "confirmed", "the cake");
    expect(i.message).toMatch(/6\.0 mm/);
    expect(byRule(check(applyFix(input, i)), "sinking")).toEqual([]);
  });

  it("6. figures passing through props", () => {
    const input = variant((s) => { s.members.cake!.initial = pose([-0.035, 0, 0]); });
    // Overlapping boxes prove nothing about the meshes inside them: a possible problem, never a confirmed one.
    const i = expectOne(check(input), "passing-through", "warning", "possible", "the cake");
    expect(i.memberIds).toEqual(["ava", "cake"]);
    // An authored contact for that moment is allowed.
    const allowed = variant((s) => {
      s.members.cake!.initial = pose([-0.035, 0, 0]);
      (s.beats["shot-a"] as { allowedContacts?: unknown[] }).allowedContacts = [{ from: 0, to: 1, a: "ava", b: "cake" }];
      (s.beats["shot-b"] as { allowedContacts?: unknown[] }).allowedContacts = [{ from: 0, to: 1, a: "ava", b: "cake" }];
    });
    expect(byRule(check(allowed), "passing-through")).toEqual([]);
  });

  it("7. wrong framing across the viewer sweep", () => {
    // A prop's box holds its whole mesh, so a box wholly past one edge of the view proves it is out.
    const prop = variant((s) => { s.members.cake!.initial = pose([0.4, 0, 0.04]); });
    const p = expectOne(check(prop), "framing", "error", "confirmed", "the cake");
    expect(p.message).toMatch(/is out of the picture/);
    // A posed figure's box is an estimate around its joints: probably out, never confirmed.
    const input = variant((s) => { s.members.bo!.initial = pose([0.3, 0, 0], -90); });
    const i = expectOne(check(input), "framing", "warning", "possible", "Bo");
    expect(i.message).toMatch(/probably out of the picture/);
    const edge = variant((s) => { s.members.bo!.initial = pose([0.115, 0, 0], -90); });
    expect(byRule(check(edge), "framing")[0]).toMatchObject({ severity: "warning", confidence: "possible" });
  });

  it("8. missing props", () => {
    const input = variant((s) => { (s.beats["shot-b"]!.needs as unknown[]).push({ from: 0, to: 1, kind: "visible", memberId: "key" }); });
    const i = expectOne(check(input), "missing-member", "error", "confirmed", "key");
    expect(i.shotId).toBe("shot-b");
    const hidden = variant((s) => { s.members.cake!.shown = false; });
    const h = expectOne(check(hidden), "needed-hidden", "error", "confirmed", "the cake");
    expect(h.fix).toBeDefined();
    expect(byRule(check(applyFix(hidden, h)), "needed-hidden")).toEqual([]);
  });

  it("9. wrong cast", () => {
    const input = variant((s) => { s.members.bo!.source = { kind: "model", asset: { itemId: "item-ava", digest: base.assets.ava.profile.digest } }; });
    expectOne(check(input), "wrong-cast", "error", "confirmed", "Bo");
  });

  it("10. two figures too close in colour", () => {
    const close = check(base.input, full(base.input, { colors: { ava: [0.8, 0.3, 0.25], bo: [0.82, 0.31, 0.26] } }));
    expectOne(close, "distinguishable", "warning", "confirmed", "Ava");
    expect(byRule(check(base.input, full(base.input)), "distinguishable")).toEqual([]);
  });
});

describe("other rules", () => {
  it("reports a beat without needs and a blank shot", () => {
    const input = variant((s, shots) => {
      (s.beats["shot-b"] as unknown as { needs: unknown[] }).needs = [];
      shots.push({ id: "shot-c", title: "Later", caption: "", durationS: 1, transition: "cut" });
    });
    const issues = check(input);
    expect(byRule(issues, "no-needs")[0]).toMatchObject({ shotId: "shot-b", severity: "warning" });
    expect(byRule(issues, "blank-shot")[0]).toMatchObject({ shotId: "shot-c", severity: "warning" });
  });

  it("judges walking speed by the figure's own legs, not human size", () => {
    // 3.5 cm in 2 s for an 8 cm figure is an easy stroll: no warning (the earlier tool's false alarm).
    expect(byRule(check(base.input), "walk-too-fast")).toEqual([]);
    const sprint = variant((s) => { (s.beats["shot-a"]!.tracks.ava!.poses as unknown[])[0] = { at: 1, ...pose([0.5, 0, 0], 90) }; });
    expectOne(check(sprint), "walk-too-fast", "warning", "confirmed", "Ava");
  });

  it("says a rig that can't walk will glide, and that it can't hold", () => {
    const input = variant((s, _shots, profiles) => {
      profiles[base.assets.snake.profile.digest] = base.assets.snake.profile;
      (s.members as Record<string, unknown>).snake = { name: "the snake", role: "character", source: { kind: "model", asset: { itemId: "item-snake", digest: base.assets.snake.profile.digest } }, heightM: 0.02, initial: pose([0.04, 0, -0.05]), shown: true };
      (s.members as Record<string, unknown>).key = keyMember;
      (s.beats["shot-a"]!.tracks as Record<string, unknown>).snake = { poses: [{ at: 1, ...pose([0.03, 0, -0.05]) }], moves: [{ from: 0, to: 1, kind: "walk" }] };
      (s.beats["shot-a"]!.holds as unknown[]).push({ from: 0, to: 1, objectId: "key", holderId: "snake", hand: "left", offset: grip });
    });
    const issues = check(input);
    expectOne(issues, "cannot-animate", "warning", "confirmed", "the snake");
    expectOne(issues, "cannot-hold", "error", "confirmed", "the snake");
  });

  it("reports a reach that falls short", () => {
    const input = variant((s) => { (s.beats["shot-b"]!.tracks as Record<string, unknown>).ava = { moves: [{ from: 0, to: 1, kind: "reach", hand: "right", targetId: "bo" }] }; });
    expectOne(check(input), "reach-out-of-range", "warning", "confirmed", "Ava");
  });

  it("reports empty and picture-only members, and lettering too small to read", () => {
    const input = variant((s) => {
      (s.members as Record<string, unknown>).blank = { name: "the tree", role: "set", source: { kind: "empty" }, heightM: 0.05, initial: pose([0.08, 0, -0.06]), shown: true };
      (s.members as Record<string, unknown>).photo = { name: "the moon", role: "set", source: { kind: "picture", asset: { itemId: "item-moon", digest: "a".repeat(64) } }, heightM: 0.05, initial: pose([-0.08, 0, -0.06]), shown: true };
      s.members.sign!.heightM = 0.005;
    });
    const issues = check(input);
    expect(byRule(issues, "empty-member")[0]!.message).toContain("The tree");
    expect(byRule(issues, "picture-only")[0]!.message).toContain("The moon");
    const small = expectOne(issues, "lettering-small", "warning", "confirmed", "the sign");
    expect(byRule(check(applyFix(input, small)), "lettering-small")).toEqual([]);
  });
});
