/**
 * 3z BLOCK 2: a storyboard edit never covers other work. Adding, duplicating or reordering shots on a mixed canvas
 * keeps every shot and the caption band under it clear of other makes; other work never moves; when the row has no
 * room it moves down to free space as a whole. A pinned strip sits below the caption band, and the shot cards never
 * reach past that band at any zoom. Before the fix the row grew into the phones next to it.
 */
import { createCanvasDoc, createFrame, createUndoManager, getFrame, joinMake, LOCAL, makeFrames, obstacles, setFrameMake, setShot } from "@stash/doc";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import * as model from "@/maker/storyboard/model";
import { Overlay } from "@/maker/storyboard/overlay";
const StoryboardOverlay = Overlay!;
import { pinStoryboardPanel } from "@/maker/storyboard/pin";

const { addShot, reorderShots } = model;
const BAND = (model as { SHOT_CAPTION_BAND?: number }).SHOT_CAPTION_BAND ?? 180;
const MAKE = "m_" + "f".repeat(32);
const STEP = 1920 + 80;
afterEach(cleanup);

function board(n: number) {
  const doc = createCanvasDoc();
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * STEP, y: 0, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    setShot(doc, id, { shotCaption: `Caption ${i + 1}` }, LOCAL);
    ids.push(id);
  }
  return { doc, ids };
}
const phone = (doc: Y.Doc, x: number, y: number) => createFrame(doc, { makeType: "ad", presetId: "custom", width: 390, height: 844, x, y, name: "Cart" }, LOCAL);
const box = (doc: Y.Doc, id: string) => obstacles(doc).find((b) => b.id === id)!;
/** Each shot with its caption band, against another box (20 px gap). */
function clear(doc: Y.Doc, otherId: string) {
  const o = box(doc, otherId);
  return makeFrames(doc, MAKE).every((f) => {
    const l = f.left - f.width / 2, t = f.top - f.height / 2, h = f.height + BAND;
    return !(o.left < l + f.width + 20 && o.left + o.width > l - 20 && o.top < t + h + 20 && o.top + o.height > t - 20);
  });
}
const pos = (doc: Y.Doc, id: string) => ({ x: getFrame(doc, id)!.left, y: getFrame(doc, id)!.top });

describe("3z BLOCK 2: storyboard edits keep clear of other work", () => {
  it("adding a shot where a phone stands: the phone stays, no shot or caption touches it, the row stays in order", () => {
    const { doc, ids } = board(3);
    const cart = phone(doc, 3 * STEP + 200, 0);
    const at = pos(doc, cart);
    expect(addShot(doc, MAKE, ids[2]!, "blank").ok).toBe(true);
    expect(pos(doc, cart)).toEqual(at);
    expect(clear(doc, cart)).toBe(true);
    const shots = makeFrames(doc, MAKE);
    expect(shots).toHaveLength(4);
    expect(new Set(shots.map((f) => f.top)).size).toBe(1);
    expect(shots.map((f) => f.left)).toEqual([...shots.map((f) => f.left)].sort((a, b) => a - b));
    expect(model.framesOverlap(shots)).toBe(false);
  });

  it("duplicating with a phone in the caption band below the row, then undo: the phone never moves", () => {
    const { doc, ids } = board(2);
    const cart = phone(doc, 0, 540 + 40 + 422);
    const at = pos(doc, cart);
    const before = makeFrames(doc, MAKE).map((f) => ({ x: f.left, y: f.top }));
    const undo = createUndoManager(doc);
    expect(addShot(doc, MAKE, ids[0]!, "duplicate").ok).toBe(true);
    expect(pos(doc, cart)).toEqual(at);
    expect(clear(doc, cart)).toBe(true);
    undo.undo();
    expect(makeFrames(doc, MAKE).map((f) => ({ x: f.left, y: f.top }))).toEqual(before);
    expect(pos(doc, cart)).toEqual(at);
  });

  it("a reorder plans the same way: other work stays put and clear", () => {
    const { doc, ids } = board(3);
    const cart = phone(doc, STEP, 540 + 60 + 422);
    const at = pos(doc, cart);
    expect(reorderShots(doc, MAKE, [ids[2]!, ids[0]!, ids[1]!]).ok).toBe(true);
    expect(pos(doc, cart)).toEqual(at);
    expect(clear(doc, cart)).toBe(true);
  });

  it("a board with nothing near keeps its usual slots", () => {
    const { doc, ids } = board(2);
    expect(addShot(doc, MAKE, ids[1]!, "blank").ok).toBe(true);
    expect(makeFrames(doc, MAKE).map((f) => [f.left, f.top])).toEqual([[0, 0], [STEP, 0], [2 * STEP, 0]]);
  });

  it("a pinned strip sits below the caption band", () => {
    const { doc, ids } = board(3);
    const r = pinStoryboardPanel(doc, `root = StoryboardStrip("Night ride", ${JSON.stringify(ids)})`, { near: { x: 0, y: 0 } });
    const strip = box(doc, (r as { id: string }).id);
    expect((model as { SHOT_CAPTION_BAND?: number }).SHOT_CAPTION_BAND).toBe(BAND);
    expect(strip.top).toBeGreaterThanOrEqual(540 + BAND);
  });

  it("shot cards stay inside the band: full at 100%, number only at 40% and 17%, none at 12%", () => {
    const { doc } = board(2);
    const frames = makeFrames(doc, MAKE);
    const at = (zoom: number) => render(<StoryboardOverlay canvasId="c" doc={doc} frames={frames} childrenOf={new Map()} selected={new Set()} zoom={zoom} />);
    at(1);
    expect(screen.getByTestId("sb-card-1").textContent).toContain("Caption 1");
    cleanup();
    at(0.4);
    expect(screen.getByTestId("sb-card-1").textContent).toContain("Shot 1");
    expect(screen.getByTestId("sb-card-1").textContent).not.toContain("Caption 1");
    cleanup();
    at(0.17);
    expect(screen.getByTestId("sb-card-1").textContent).not.toContain("Caption 1");
    cleanup();
    at(0.12);
    expect(screen.queryByTestId("sb-card-1")).toBeNull();
  });
});
