/** ShotStillPicker → storyboard.setStill: a canvas pick replaces the shot's `sb.still` layer, one LOCAL undo step. */
import { addLayer, addText, createCanvasDoc, createFrame, createUndoManager, frameChildren, getFrame, joinMake, LOCAL, setFrameMake, setLocked, type LayerSourceItem } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { storyboardIntents as I, type StoryboardIntentCtx } from "@/maker/storyboard/intents";
import { STILL_SLOT } from "@/maker/storyboard/model";

const MAKE = "m_" + "5".repeat(32);
const image = (id: string, path: string): LayerSourceItem => ({ id, kind: "image", title: id, payload: { media: { root: "store", path }, width: 1600, height: 900 } });
const A = image("it_a", "a/a.png");
const B = image("it_b", "b/b.png");

/** Two shots; shot 1 has the agent's cover still (make_storyboard writes it as `sb.still`) and a caption text on top. */
function board(picks: StoryboardIntentCtx["picks"] = [{ item: B, part: null }]) {
  const doc = createCanvasDoc();
  const ids = [0, 1].map((i) => {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2000, y: 0, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    return id;
  });
  addLayer(doc, { frameId: ids[0]!, itemId: A.id, itemKind: "image", part: null, media: { root: "store", path: "a/a.png" }, mediaKind: "image", item: A, fit: "cover", role: "background", x: 0, y: 0, width: 1920, height: 1080, name: STILL_SLOT }, LOCAL);
  addText(doc, { frameId: ids[0]!, x: 100, y: 800, width: 1600, height: 120, text: "Caption" }, LOCAL);
  return { c: { doc, makeId: MAKE, picks } as StoryboardIntentCtx, ids };
}
const stills = (c: StoryboardIntentCtx, id: string) => frameChildren(c.doc, id).filter((n) => n.name === STILL_SLOT);

describe("storyboard.setStill", () => {
  it("replaces the agent's still with the picked item: one still, at the back, covering the frame, background kept, one undo", () => {
    const { c, ids } = board();
    const before = getFrame(c.doc, ids[0]!)!.background;
    const undo = createUndoManager(c.doc);
    expect(I["storyboard.setStill"]({ frameId: ids[0], itemId: B.id }, c)).toEqual({ ok: true, status: "Still set on shot 1" });
    const s = stills(c, ids[0]!);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ type: "layer", itemId: B.id, fit: "cover", role: "background", width: 1920, height: 1080 });
    const kids = frameChildren(c.doc, ids[0]!);
    expect(kids[0]!.id).toBe(s[0]!.id);
    expect(kids.map((n) => n.type)).toEqual(["layer", "text"]);
    expect(getFrame(c.doc, ids[0]!)!.background).toBe(before);
    // Again on the same shot: still one still (stable slot id), now on shot 2 as well (a shot with no still gets one).
    expect(I["storyboard.setStill"]({ frameId: ids[0], itemId: B.id }, c).ok).toBe(true);
    expect(stills(c, ids[0]!)).toHaveLength(1);
    expect(I["storyboard.setStill"]({ frameId: ids[1], itemId: B.id }, c)).toEqual({ ok: true, status: "Still set on shot 2" });
    expect(stills(c, ids[1]!)).toHaveLength(1);
    undo.undo();
    undo.undo();
    undo.undo();
    expect(stills(c, ids[0]!).map((n) => (n as { itemId?: string }).itemId)).toEqual([A.id]);
    expect(stills(c, ids[1]!)).toHaveLength(0);
  });

  it("refuses an item that is not a canvas pick, a locked still, a locked shot and remote media, and writes nothing", () => {
    const { c, ids } = board();
    const snap = () => JSON.stringify(frameChildren(c.doc, ids[0]!));
    const at = snap();
    expect(I["storyboard.setStill"]({ frameId: ids[0], itemId: A.id }, c)).toEqual({ ok: false, reason: "Pick that item on the canvas first." });
    expect(I["storyboard.setStill"]({ frameId: "f_gone", itemId: B.id }, c)).toEqual({ ok: false, reason: "That shot is no longer on the board." });
    expect(I["storyboard.setStill"]({ frameId: ids[0] }, c).ok).toBe(false);
    setLocked(c.doc, [stills(c, ids[0]!)[0]!.id], true, LOCAL);
    expect(I["storyboard.setStill"]({ frameId: ids[0], itemId: B.id }, c)).toEqual({ ok: false, reason: "This shot's still is locked. Unlock it first." });
    setLocked(c.doc, [stills(c, ids[0]!)[0]!.id], false, LOCAL);
    setLocked(c.doc, [ids[0]!], true, LOCAL);
    expect(I["storyboard.setStill"]({ frameId: ids[0], itemId: B.id }, c)).toEqual({ ok: false, reason: "This shot is locked. Unlock it first." });
    setLocked(c.doc, [ids[0]!], false, LOCAL);
    expect(snap()).toBe(at);
    const remote: LayerSourceItem = { id: "it_r", kind: "image", payload: { media: { root: "remote", url: "https://example.com/r.png" } } };
    const r = board([{ item: remote, part: null }]);
    expect(I["storyboard.setStill"]({ frameId: r.ids[0], itemId: "it_r" }, r.c).ok).toBe(false);
    expect(stills(r.c, r.ids[0]!).map((n) => (n as { itemId?: string }).itemId)).toEqual([A.id]);
  });
});
