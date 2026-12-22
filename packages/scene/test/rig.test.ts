import { describe, expect, it } from "vitest";
import { inspectGlb } from "../src/glb/index.ts";
import { parseJointName } from "../src/rig.ts";
import { makeFigureGlb, makeSnakeGlb } from "./fixtures/glb-writer.ts";

describe("rig detection", () => {
  it("parses common naming schemes", () => {
    expect(parseJointName("mixamorig:LeftForeArm")).toEqual({ core: "forearm", side: "left" });
    expect(parseJointName("upper_arm.R")).toEqual({ core: "upperarm", side: "right" });
    expect(parseJointName("DEF-thigh.L")).toEqual({ core: "thigh", side: "left" });
    expect(parseJointName("calf_r")).toEqual({ core: "calf", side: "right" });
    expect(parseJointName("leftUpperLeg")).toEqual({ core: "upperleg", side: "left" });
    expect(parseJointName("Hips")).toEqual({ core: "hips", side: null });
  });
  for (const [rest, naming, roll] of [["arms-out", "mixamo", 0], ["arms-down", "rigify", 90], ["arms-down", "generic", 35], ["arms-out", "generic", 0]] as const) {
    it(`calibrates a ${rest} figure named ${naming} with ${roll} degree roll`, () => {
      const r = inspectGlb(makeFigureGlb({ rest, naming, rollDeg: roll, color: [0.8, 0.3, 0.2] }));
      if (!r.ok) throw new Error(r.errors.join("; "));
      const rig = r.profile.rig;
      if (rig.status !== "ready") throw new Error(JSON.stringify(rig));
      expect(rig.rig.scheme).toBe(naming === "generic" ? "shape" : "names");
      const name = (i: number) => rig.rig.joints[i]!.name;
      expect(name(rig.rig.arms.left.end)).toMatch(naming === "generic" ? /Bone/ : /Hand|hand\.L/);
      if (naming === "generic") expect(rig.rig.notes.join(" ")).toMatch(/shape/);
      expect(r.profile.nativeHeight).toBeCloseTo(1.8, 3);
    });
  }
  it("refuses a non-humanoid skeleton with plain reasons", () => {
    const r = inspectGlb(makeSnakeGlb());
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.profile.rig.status).toBe("detected");
    if (r.profile.rig.status === "detected") expect(r.profile.rig.reasons.join(" ")).toMatch(/hips|arm|leg/);
  });
});
