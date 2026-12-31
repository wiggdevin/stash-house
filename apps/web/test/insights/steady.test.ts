// @vitest-environment node
import { describe, expect, it } from "vitest";
import { IN_A_ROW, steadyWithin, TRIES } from "./steady";

describe("steadyWithin: a speed limit on a busy machine", () => {
  const run = async (figure: (i: number) => number) => { let i = 0; const ms = await steadyWithin(50, () => figure(i++), 0); return { ms, times: i }; };
  it("measures once when the first figure is within the limit", async () => {
    expect(await run(() => 30)).toEqual({ ms: 30, times: 1 });
  });
  it("passes once a busy moment is over, with the slowest of the figures it passed on", async () => {
    expect(await run((i) => [348, 90, 28, 31, 29][i]!)).toEqual({ ms: 31, times: 2 + IN_A_ROW });
  });
  it("fails code that is over the limit every time", async () => {
    expect(await run(() => 70)).toEqual({ ms: 70, times: 1 + TRIES });
  });
  it("fails a slowdown that comes and goes", async () => {
    expect(await run((i) => (i % 3 === 0 ? 85 : 30))).toEqual({ ms: 85, times: 1 + TRIES });
  });
});
