import { describe, expect, it } from "vitest";
import { detectRig } from "../src/rig.ts";
import { unpackReadback } from "../src/export/readback.ts";
import { M_IDENTITY } from "../src/math.ts";

describe("scene audit regressions", () => {
  it("C3: unpackReadback rejects non-finite NaN and Infinity entries in Float32Array", () => {
    const query = { frames: [0], shapeFrames: [0], members: { A: [] } };
    const base = {
      meta: {
        upAxis: "Y", metersPerUnit: 1, timeCodesPerSecond: 24, startTimeCode: 0, endTimeCode: 0,
        defaultPrim: "Show", revision: "r1", roots: ["A"], meshesOutside: 0,
      },
      members: {
        A: {
          meshes: 1, faces: 1, boundMeshes: 0, memberId: "m1", text: null, flips: 0, eulers: 0,
          shapes: [null],
          packed: { width: 7 as const, joints: [], frames: 0, between: 0, points: [[0, 0] as [number, number]] },
        },
      },
      floats: 11,
    };
    const nanRes = unpackReadback({ ...base, data: new Float32Array([0, Number.NaN, 0, 0, 0, 0, 1, 1, 1, 1, 0]) }, query);
    expect(nanRes.ok).toBe(false);
    if (!nanRes.ok) expect(nanRes.message).toMatch(/non-finite/i);
    const infRes = unpackReadback({ ...base, data: new Float32Array([Number.POSITIVE_INFINITY, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0]) }, query);
    expect(infRes.ok).toBe(false);
    if (!infRes.ok) expect(infRes.message).toMatch(/non-finite/i);
  });

  it("C13: detectRig does not crash on fractional joint parent index", () => {
    const skeleton = {
      joints: [{
        name: "Hips",
        parent: 0.5,
        translation: [0, 0, 0] as [number, number, number],
        rotation: [0, 0, 0, 1] as [number, number, number, number],
        scale: [1, 1, 1] as [number, number, number],
        inverseBind: M_IDENTITY,
      }],
    };
    const res = detectRig(skeleton, { modelToMember: { positionM: [0, 0, 0], rotation: [0, 0, 0, 1] }, nativeHeight: 1.8 });
    expect(res.status).toBe("detected");
  });
});
