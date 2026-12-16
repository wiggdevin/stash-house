/** Storyboard model, audit wave 3 (2026-12-15): a shot in a locked group, and a merged board past 60 s. */
import { createCanvasDoc, createFrame, groupNodes, joinMake, LOCAL, makeFrames, setFrameMake, setLocked, setShot } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { addShot, editShot, readShots } from "@/maker/storyboard/model";

const MAKE = "m_" + "e".repeat(32);
const STEP = 1920 + 80;

function board(n: number, durations: number[] = []) {
  const doc = createCanvasDoc();
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * STEP, y: 0, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    if (durations[i]) setShot(doc, id, { shotDurationS: durations[i] }, LOCAL);
    ids.push(id);
  }
  return { doc, ids };
}

describe("storyboard model (audit wave 3)", () => {
  it("refuses to duplicate a shot in a locked group with a reason, instead of throwing (neon-maker-media-r1-4)", () => {
    const { doc, ids } = board(2);
    const group = groupNodes(doc, ids, "Board", LOCAL);
    setLocked(doc, [group], true, LOCAL);
    let r: ReturnType<typeof addShot> | undefined;
    expect(() => (r = addShot(doc, MAKE, ids[0]!, "duplicate"))).not.toThrow();
    expect(r).toEqual({ ok: false, reason: "This shot is in a locked group. Unlock it first." });
    expect(makeFrames(doc, MAKE)).toHaveLength(2);
  });

  it("lets a board merged past 60 s shorten a shot, and still refuses a longer one (astra-maker-media-r1-3)", () => {
    const { doc, ids } = board(5, [15, 15, 15, 15, 10]);
    expect(readShots(doc, MAKE).reduce((s, x) => s + x.durationS, 0)).toBe(70);
    expect(editShot(doc, MAKE, ids[0]!, { shotDurationS: 10 })).toEqual({ ok: true, ids: [ids[0]] });
    expect(editShot(doc, MAKE, ids[4]!, { shotDurationS: 12 }).ok).toBe(false);
    expect(readShots(doc, MAKE).map((s) => s.durationS)).toEqual([10, 15, 15, 15, 10]);
  });
});
