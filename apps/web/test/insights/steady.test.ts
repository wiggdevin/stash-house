// @vitest-environment node
import { describe, expect, it } from "vitest";
import { steadyWithin } from "./steady";

describe("steadyWithin: a speed limit that other work on the machine cannot fail", () => {
  const from = (figures: number[]) => { let i = 0; return { measure: () => figures[Math.min(i++, figures.length - 1)]!, times: () => i }; };
  it("measures once when the first figure is within the limit", async () => {
    const m = from([30, 10]);
    expect([await steadyWithin(50, m.measure, { waitMs: 1 }), m.times()]).toEqual([30, 1]);
  });
  it("measures again after a busy moment", async () => {
    const m = from([348, 90, 28]);
    expect([await steadyWithin(50, m.measure, { waitMs: 1 }), m.times()]).toEqual([28, 3]);
  });
  it("still reports code that is over the limit every time", async () => {
    const m = from([70, 64, 66]);
    expect(await steadyWithin(50, m.measure, { forMs: 60, waitMs: 1 })).toBe(64);
    expect(m.times()).toBeGreaterThan(2);
  });
});
