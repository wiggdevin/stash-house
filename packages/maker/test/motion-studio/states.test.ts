// When a piece is scored over its video's length alone.
import { describe, expect, it } from "vitest";
import type { MotionStudioSpec } from "@stash/schema";
import { beforeStates, statesCut } from "../../src/motion-studio/score/states";

type Row = [trigger: string, from: number, to: number, owns?: string[]];
const spec = (durationMs: number, rows: Row[], tracks: object[] = []) => ({ durationMs, tracks, markers: rows.flatMap(([, a, b], i) => [{ id: `a${i}`, t: a, label: "a" }, { id: `b${i}`, t: b, label: "b" }]), interactions: rows.map(([trigger, , , owns], i) => ({ id: `i${i}`, trigger, from: `a${i}`, to: `b${i}`, ...(owns && { owns }) })) }) as unknown as MotionStudioSpec;

describe("a piece longer than its video", () => {
  it.each<[string, number, Row[], number | null]>([
    ["a state after the entrance", 1500, [["load", 0, 900], ["hover", 900, 1500]], 900],
    ["no load, so it rests where the first state starts", 1500, [["click", 1200, 1500], ["hover", 1000, 1200]], 1000],
    ["states with parts of their own, on another clock", 1500, [["load", 0, 1000], ["click", 0, 300, ["knob"]], ["click", 1000, 1500]], 1000],
    ["an entrance on view", 1500, [["inview", 0, 1000], ["press", 1000, 1500]], 1000],
    ["no load, and a hover from the very start, which is then the piece itself", 1500, [["hover", 0, 1000], ["press", 1000, 1500]], 1000],
    ["no longer than the tolerance", 1050, [["load", 0, 900], ["hover", 900, 1050]], null],
    ["no interactions", 1500, [], null], ["only a loop", 1500, [["loop", 0, 1500]], null], ["a loop that runs on beside a state", 2000, [["load", 0, 900], ["loop", 900, 1800], ["hover", 900, 2000]], null],
    ["an entrance that is too long", 2000, [["load", 0, 1500], ["hover", 1500, 2000]], null], ["one too long that a state starts inside", 2000, [["load", 0, 1500], ["hover", 800, 2000]], null],
    ["a hover that plays the piece from its start", 1500, [["hover", 0, 1500]], null], ["states that start long after the end", 2000, [["load", 0, 900], ["hover", 1400, 2000]], null],
  ])("with %s", (_, long, rows, rest) => { expect(statesCut(spec(long, rows), 1000)).toEqual(rest === null ? null : { untilMs: 1000, restMs: rest }); });

  it("keeps the moves of the entrance and leaves out those of the states", () => {
    const track = (id: string, ...keys: object[]) => ({ id, target: { part: id }, prop: "x", keys }), k = (t: number, v: number, ease?: string) => ({ t, v, ...(ease && { ease }) });
    const s = spec(2000, [], [track("in", k(0, 0), k(900, 5)), track("both", k(0, 0), k(500, 5), k(1000, 5), k(1500, 9)), track("state", k(1000, 1), k(1300, 2)), track("reset", k(200, 1), k(1400, 3, "hold")), track("across", k(800, 1), k(1200, 3))]);
    expect(beforeStates(s, { untilMs: 1000, restMs: 1000 }).tracks.map((t) => [t.id, t.keys.length])).toEqual([["in", 2], ["both", 3], ["across", 2]]);
  });
});
