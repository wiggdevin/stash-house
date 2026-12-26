// When a piece is scored over its video's length alone.
import { describe, expect, it } from "vitest";
import type { MotionStudioSpec } from "@stash/schema";
import { beforeStates, statesCut, statesNote } from "../../src/motion-studio/score/states";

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
    ["a timeline that runs on after the last state", 2000, [["load", 0, 900], ["hover", 900, 1500]], null], ["one that runs on by the tolerance", 1567, [["load", 0, 900], ["hover", 900, 1500]], 900],
    ["no state past the video", 3000, [["load", 0, 1000], ["click", 0, 200, ["knob"]]], null], ["states that end with the video, and a tail", 1100, [["load", 0, 500], ["hover", 500, 1040]], null],
    ["a loop that ends before the video", 2000, [["load", 0, 400], ["loop", 400, 800], ["hover", 900, 2000]], null], ["a loop that ends with the video", 2000, [["load", 0, 400], ["loop", 400, 940], ["hover", 940, 2000]], 940],
    ["later states that follow each other", 2400, [["load", 0, 900], ["hover", 900, 1200], ["press", 1300, 1700], ["click", 1900, 2400]], 900], ["later states with parts of their own", 2000, [["load", 0, 900], ["click", 900, 1300, ["a"]], ["click", 1400, 2000, ["b"]]], 900],
    ["a late state, and one with parts of its own from before the piece rests", 1800, [["load", 0, 900], ["click", 0, 200, ["knob"]], ["hover", 1500, 1800]], null],
    ["an entrance on view that starts later", 1500, [["inview", 100, 900], ["hover", 900, 1500]], 900], ["an entrance on view that is too long", 2000, [["inview", 100, 2000]], null],
    ["a view after a load, which is a state", 1500, [["load", 0, 900], ["inview", 900, 1500]], 900], ["a load that plays backwards", 2000, [["load", 800, 0], ["hover", 800, 2000]], 800], ["a state that plays backwards", 1500, [["load", 0, 900], ["hover", 1500, 900]], null],
  ])("with %s", (_, long, rows, rest) => { expect(statesCut(spec(long, rows), 1000)).toEqual(rest === null ? null : { untilMs: 1000, restMs: rest }); });

  it("keeps the moves of the entrance and leaves out those of the states", () => {
    const track = (id: string, ...keys: object[]) => ({ id, target: { part: id }, prop: "x", keys }), k = (t: number, v: number, ease?: string) => ({ t, v, ...(ease && { ease }) });
    const s = spec(2000, [], [track("in", k(0, 0), k(900, 5)), track("both", k(0, 0), k(500, 5), k(1000, 5), k(1500, 9)), track("state", k(1000, 1), k(1300, 2)), track("reset", k(200, 1), k(1400, 3, "hold")), track("across", k(800, 1), k(1200, 3))]);
    expect(beforeStates(s, { untilMs: 1000, restMs: 1000 }).tracks.map((t) => [t.id, t.keys.length])).toEqual([["in", 2], ["both", 3], ["across", 2]]);
  });
  it("leaves out words and an order that change in a state, which hold without an ease", () => {
    const track = (prop: string, a: unknown, b: unknown, t: number) => ({ id: prop + t, target: { part: "p" }, prop, keys: [{ t: 0, v: a }, { t, v: b }] });
    expect(beforeStates(spec(2000, [], [track("text", "0", "1", 1150), track("order", 1, 3, 1150), track("text", "0", "1", 900)]), { untilMs: 1000, restMs: 1000 }).tracks.map((t) => t.id)).toEqual(["text900"]);
  });
  it("asks for a look only at states that a frame can show", () => {
    const cut = { untilMs: 1000, restMs: 900 }, own: Row = ["click", 900, 1500, ["knob"]];
    expect(statesNote(spec(1500, [["load", 0, 900], own]), cut)).toBe("Only the video's length was measured, 0 to 1000 ms, with the piece at rest from 900 ms.");
    expect(statesNote(spec(1500, [["load", 0, 900], own, ["hover", 900, 1500]]), cut)).toMatch(/not measured: i2 \(hover, 900 to 1500 ms\)\. Look at each of them\.$/);
  });
});
