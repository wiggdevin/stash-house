/** Storyboard generated panels (S1): the closed source gate, coverage flags and pin-to-canvas (targets = named shots, state {}). */
import { createCanvasDoc, createFrame, getLivePanel, joinMake, LOCAL, makeFrames, setFrameMake, setShot } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { readStoryboardPanel, storyboardFrameIds, storyboardProgram } from "@/genui/lib/storyboard/source";
import { coverageFlags } from "@/maker/storyboard/coverage";
import { readShots } from "@/maker/storyboard/model";
import { pinStoryboardPanel } from "@/maker/storyboard/pin";

const MAKE = "m_" + "7".repeat(32);

function board(n: number, make = MAKE, x0 = 0) {
  const doc = createCanvasDoc();
  return { doc, ids: addBoard(doc, n, make, x0) };
}
function addBoard(doc: ReturnType<typeof createCanvasDoc>, n: number, make: string, x0: number) {
  return Array.from({ length: n }, (_, i) => {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: x0 + i * 2000, y: 0, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, make, LOCAL);
    else joinMake(doc, id, make, i, LOCAL);
    return id;
  });
}

describe("storyboard source gate", () => {
  it("accepts each root with positional JSON literals and writes it back the same", () => {
    const strip = 'root = StoryboardStrip("Night ride", ["f1","f2"])';
    const beats = 'root = BeatSheet("Night ride", "sb-wide", [{"caption":"Street at dusk","shotType":"wide","durationS":3},{"caption":"Hands on the bars","shotType":"insert"}])';
    const flags = 'root = CoverageFlags("Night ride", ["f1"])';
    const still = 'root = ShotStillPicker("Shot 2", "f2")';
    for (const s of [strip, beats, flags, still]) expect(storyboardProgram(s)).toBe(s);
    // Spaced JSON is read the same and written back in the one canonical form.
    expect(storyboardProgram('root = StoryboardStrip("Night ride", ["f1", "f2"])')).toBe(strip);
    expect(storyboardFrameIds(readStoryboardPanel(strip)!)).toEqual(["f1", "f2"]);
    expect(storyboardFrameIds(readStoryboardPanel(still)!)).toEqual(["f2"]);
    expect(storyboardFrameIds(readStoryboardPanel(beats)!)).toEqual([]);
  });

  it("refuses anything else: other roots, extra args, expressions, repeats, media in a beat sheet, too many shots", () => {
    const refused = [
      'root = Palette("x", ["#000000"])',
      'root = StoryboardStrip("x", ["f1"], 1)',
      'root = StoryboardStrip("x", ["f1", "f1"])',
      'root = StoryboardStrip("x", [])',
      'root = StoryboardStrip(" x", ["f1"])',
      "root = StoryboardStrip(title, [\"f1\"])",
      'root = BeatSheet("x", "ad-square", [{"caption": "a"}])',
      'root = BeatSheet("x", "sb-wide", [{"caption": "a", "itemId": "it_1"}])',
      'root = BeatSheet("x", "sb-wide", [{"caption": "a", "shotType": "drone"}])',
      `root = BeatSheet("x", "sb-wide", ${JSON.stringify(Array.from({ length: 25 }, () => ({ caption: "a", durationS: 1 })))})`,
      'root = ShotStillPicker("x", ["f1"])',
      'root = StoryboardStrip("x", ["f1"]); root = Palette()',
    ];
    for (const s of refused) expect(storyboardProgram(s), s).toBeNull();
  });
});

describe("coverageFlags", () => {
  it("flags a missing wide and close, a jump cut, a repeated caption and an empty one; a covered board has none", () => {
    const { doc, ids } = board(4);
    const keys = [
      { shotCaption: "Door opens", shotType: "medium", shotCamera: "static" },
      { shotCaption: "She looks up", shotType: "medium", shotCamera: "static" },
      { shotCaption: "Door opens", shotType: "ots", shotCamera: "pan" },
      { shotCaption: "", shotType: "pov", shotCamera: "handheld" },
    ] as const;
    keys.forEach((k, i) => setShot(doc, ids[i]!, k, LOCAL));
    const flags = coverageFlags(readShots(doc, MAKE));
    expect(flags.map((f) => [f.id.replace(/-f.*|-[0-9a-f-]{20,}$/, ""), f.frameId])).toEqual([
      ["missing-wide", null],
      ["missing-close", null],
      ["jump", ids[1]],
      ["same", ids[2]],
      ["empty", ids[3]],
    ]);
    expect(flags[2]!.text).toBe("Shots 1 and 2 are both medium, same camera: a jump cut.");
    setShot(doc, ids[0]!, { shotType: "wide" }, LOCAL);
    setShot(doc, ids[2]!, { shotCaption: "Door shuts", shotType: "close" }, LOCAL);
    setShot(doc, ids[3]!, { shotCaption: "Her view" }, LOCAL);
    expect(coverageFlags(readShots(doc, MAKE))).toEqual([]);
  });
});

describe("pinStoryboardPanel", () => {
  it("binds the named shots as targetIds, keeps state empty and sits under the board", () => {
    const { doc, ids } = board(3);
    const r = pinStoryboardPanel(doc, `root = StoryboardStrip("Night ride", ${JSON.stringify(ids)})`, { near: { x: 0, y: 0 } });
    expect(r.ok).toBe(true);
    const p = getLivePanel(doc, (r as { id: string }).id)!;
    expect(p).toMatchObject({ libraryId: "storyboard", version: 1, targetIds: ids, state: {}, name: "Night ride", width: 400, height: 340 });
    const f = makeFrames(doc, MAKE);
    expect(p.top - p.height / 2).toBeGreaterThanOrEqual(Math.max(...f.map((x) => x.top + x.height / 2)));
    const still = pinStoryboardPanel(doc, `root = ShotStillPicker("Shot 2", ${JSON.stringify(ids[1])})`, { near: { x: 0, y: 0 }, width: 360 });
    expect(getLivePanel(doc, (still as { id: string }).id)).toMatchObject({ targetIds: [ids[1]], state: {}, width: 360 });
    const beats = pinStoryboardPanel(doc, 'root = BeatSheet("Night ride", "sb-wide", [{"caption": "a"}])', { near: { x: 9000, y: 9000 } });
    expect(getLivePanel(doc, (beats as { id: string }).id)).toMatchObject({ targetIds: [], state: {} });
  });

  it("refuses a frame that is not a storyboard shot here, shots of two boards, and an unchecked source", () => {
    const { doc, ids } = board(2);
    const other = addBoard(doc, 1, "m_" + "8".repeat(32), 0);
    const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 5000, name: "Ad" }, LOCAL);
    expect(pinStoryboardPanel(doc, `root = StoryboardStrip("x", ${JSON.stringify([ids[0], "f_gone"])})`, { near: { x: 0, y: 0 } })).toEqual({ ok: false, message: "Shot 2 of this panel is not on this canvas." });
    expect(pinStoryboardPanel(doc, `root = CoverageFlags("x", ${JSON.stringify([ad])})`, { near: { x: 0, y: 0 } })).toEqual({ ok: false, message: "Shot 1 of this panel is not on this canvas." });
    expect(pinStoryboardPanel(doc, `root = StoryboardStrip("x", ${JSON.stringify([ids[0], other[0]])})`, { near: { x: 0, y: 0 } })).toEqual({ ok: false, message: "This panel names shots of two storyboards." });
    expect(pinStoryboardPanel(doc, 'root = Palette("x", ["#000000"])', { near: { x: 0, y: 0 } }).ok).toBe(false);
  });
});
