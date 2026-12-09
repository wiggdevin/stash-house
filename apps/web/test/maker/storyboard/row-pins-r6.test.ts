/**
 * Verify R6: a storyboard row that has to move down to free space takes its own pinned strip with it in the same
 * transaction, so the row never lands on its strip; and an edit whose plan would put a shot, a node on a shot or the
 * strip outside the world is refused before any write (the doc is byte-for-byte unchanged), never clamped node by node.
 * Before the fix the strip was left out of the plan and stayed behind under the moved row, and moveBy clamped each node
 * on its own (a copy's text left its frame) or createFrame threw on a blank shot past the edge.
 */
import { addText, createCanvasDoc, createFrame, getFrame, getLivePanel, joinMake, LOCAL, makeFrames, obstacles, setFrameMake } from "@stash/doc";
import { WORLD_LIMIT } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addShot, framesOverlap, reconcileBoard, reorderShots, SHOT_CAPTION_BAND } from "@/maker/storyboard/model";
import { pinStoryboardPanel } from "@/maker/storyboard/pin";

const MAKE = "m_" + "6".repeat(32);
const STEP = 1920 + 80;

function board(xs: number[], y = 0) {
  const doc = createCanvasDoc();
  const ids = xs.map((x, i) => {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x, y, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    return id;
  });
  return { doc, ids };
}
const phone = (doc: Y.Doc, x: number, y: number) => createFrame(doc, { makeType: "ad", presetId: "custom", width: 390, height: 844, x, y, name: "Cart" }, LOCAL);
const box = (doc: Y.Doc, id: string) => obstacles(doc).find((b) => b.id === id)!;
const bytes = (doc: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(doc)).toString("hex");
/** No shot or its caption band overlaps the box. */
function clearOfShots(doc: Y.Doc, id: string) {
  const o = box(doc, id);
  return makeFrames(doc, MAKE).every((f) => {
    const l = f.left - f.width / 2, t = f.top - f.height / 2, h = f.height + SHOT_CAPTION_BAND;
    return !(o.left < l + f.width && o.left + o.width > l && o.top < t + h && o.top + o.height > t);
  });
}

describe("verify R6: an existing pinned strip and a moved row", () => {
  it("a row forced down by other work takes its pinned strip with it; the strip never covers a shot or its caption band", () => {
    const { doc, ids } = board([0, STEP, 2 * STEP]);
    const pin = pinStoryboardPanel(doc, `root = StoryboardStrip("Night ride", ${JSON.stringify(ids)})`, { near: { x: 0, y: 0 } });
    expect(pin.ok).toBe(true);
    const strip = (pin as { id: string }).id;
    const stripBefore = getLivePanel(doc, strip)!;
    // A phone where the fourth slot goes: the longer row has to move down to free space.
    const cart = phone(doc, 3 * STEP + 200, 0);
    const shot1Before = getFrame(doc, ids[0]!)!.top;
    expect(addShot(doc, MAKE, ids[2]!, "blank").ok).toBe(true);
    const dy = getFrame(doc, ids[0]!)!.top - shot1Before;
    expect(dy).toBeGreaterThan(0);
    const stripAfter = getLivePanel(doc, strip)!;
    expect({ x: stripAfter.left, y: stripAfter.top }).toEqual({ x: stripBefore.left, y: stripBefore.top + dy });
    expect(clearOfShots(doc, strip)).toBe(true);
    expect(clearOfShots(doc, cart)).toBe(true);
    expect(framesOverlap(makeFrames(doc, MAKE))).toBe(false);
  });

  it("a reorder that needs no move leaves the strip where it is", () => {
    const { doc, ids } = board([0, STEP, 2 * STEP]);
    const strip = (pinStoryboardPanel(doc, `root = StoryboardStrip("Night ride", ${JSON.stringify(ids)})`, { near: { x: 0, y: 0 } }) as { id: string }).id;
    const before = getLivePanel(doc, strip)!;
    expect(reorderShots(doc, MAKE, [ids[2]!, ids[0]!, ids[1]!]).ok).toBe(true);
    expect(getLivePanel(doc, strip)!.top).toBe(before.top);
    expect(clearOfShots(doc, strip)).toBe(true);
  });
});

describe("verify R6: a plan outside the world is refused before any write", () => {
  const edge = WORLD_LIMIT - 500;

  it("a blank shot past the right edge: refused, nothing written", () => {
    const { doc, ids } = board([edge - STEP, edge]);
    const before = bytes(doc);
    const r = addShot(doc, MAKE, ids[1]!, "blank");
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/leave the canvas/) });
    expect(bytes(doc)).toBe(before);
  });

  it("a copy whose text would leave the world: refused, nothing written (no node clamped off its frame)", () => {
    const { doc, ids } = board([edge - STEP, edge]);
    addText(doc, { frameId: ids[1]!, text: "Title", width: 300, height: 60 }, LOCAL);
    const before = bytes(doc);
    const r = addShot(doc, MAKE, ids[1]!, "duplicate");
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/leave the canvas/) });
    expect(bytes(doc)).toBe(before);
  });

  it("a row pushed down past the bottom edge by other work: refused, nothing written", () => {
    const bottom = WORLD_LIMIT - 600;
    const { doc, ids } = board([0, STEP], bottom);
    phone(doc, 2 * STEP + 200, bottom);
    const before = bytes(doc);
    expect(addShot(doc, MAKE, ids[1]!, "blank")).toMatchObject({ ok: false });
    expect(bytes(doc)).toBe(before);
  });

  it("reconcile of a merged board whose row would leave the world writes nothing and answers false", () => {
    const { doc, ids } = board([edge, edge]);
    // Both shots on one page (two peers added after the same shot), on top of each other at the edge.
    joinMake(doc, ids[1]!, MAKE, 0, LOCAL);
    expect(makeFrames(doc, MAKE).map((f) => f.page)).toEqual([0, 0]);
    const before = bytes(doc);
    expect(reconcileBoard(doc, MAKE)).toBe(false);
    expect(bytes(doc)).toBe(before);
  });
});
