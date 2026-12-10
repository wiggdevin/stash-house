/** Canvas audit #2 and #10: marquee hit testing, and one undo step per gesture even with a slow drag. */
import { createCanvasDoc, createUndoManager, get, LOCAL, ops } from "@stash/doc";
import { describe, expect, it, vi } from "vitest";
import { beginGesture, beginMoveGesture, marqueeHits, rectFrom, unionIds } from "@/canvas/gesture";

// Yjs reads the clock through lib0's `getUnixTime = Date.now`, bound at import, so fake timers do not reach it: the
// pause is real.
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const leftOf = (doc: ReturnType<typeof createCanvasDoc>, id: string) => get<{ left: number }>(doc, "artboards", id)!.left;

describe("beginGesture", () => {
  const drag = async (withGesture: boolean) => {
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, cache: { width: 400, height: 500 } }, LOCAL);
    const um = createUndoManager(doc, LOCAL); // the place is not tracked: it happened before
    const end = withGesture ? beginGesture(um) : () => {};
    ops.moveNodes(doc, [id], 10, 0, LOCAL);
    await pause(700); // a pause mid-drag, longer than captureTimeout (500ms)
    ops.moveNodes(doc, [id], 10, 0, LOCAL);
    end();
    um.undo();
    return leftOf(doc, id);
  };

  it("makes a slow drag with a pause one undo step", async () => {
    expect(await drag(true)).toBe(0);
  });

  it("(control) without it the pause splits the drag into two steps", async () => {
    expect(await drag(false)).toBe(10);
  });

  it("restores the capture timeout and starts a fresh step for the next edit", () => {
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, cache: { width: 400, height: 500 } }, LOCAL);
    const um = createUndoManager(doc, LOCAL);
    const end = beginGesture(um);
    ops.moveNodes(doc, [id], 5, 0, LOCAL);
    end();
    end(); // idempotent
    expect(um.captureTimeout).toBe(500);
    ops.moveNodes(doc, [id], 5, 0, LOCAL); // right after the gesture: its own step
    um.undo();
    expect(leftOf(doc, id)).toBe(5);
  });

  it("is a no-op without an undo manager", () => {
    expect(() => beginGesture(null)()).not.toThrow();
  });
});

describe("beginMoveGesture", () => {
  it("takes back and ends without a Yjs error (each stops observing once)", () => {
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, cache: { width: 400, height: 500 } }, LOCAL);
    const um = createUndoManager(doc, LOCAL);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const g = beginMoveGesture(doc, um, LOCAL, [doc.getMap("artboards"), doc.getMap("sections")]);
    ops.moveNodes(doc, [id], 10, 0, LOCAL);
    g.takeBack();
    g.end();
    expect(leftOf(doc, id)).toBe(0);
    expect(um.undoStack.length).toBe(0);
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("marqueeHits", () => {
  const boxes = [
    { id: "a", left: 0, top: 0, width: 100, height: 100 }, // spans -50..50
    { id: "b", left: 300, top: 0, width: 100, height: 100, scaleX: 2 }, // spans 200..400
    { id: "hidden", left: 0, top: 0, width: 100, height: 100, visible: false },
    { id: "locked", left: 0, top: 0, width: 100, height: 100, locked: true },
  ];

  it("picks every box the rectangle touches, from centre-based boxes and scale", () => {
    expect(marqueeHits(rectFrom({ x: 40, y: 40 }, { x: 210, y: 60 }), boxes)).toEqual(["a", "b"]);
    expect(marqueeHits(rectFrom({ x: 60, y: -10 }, { x: 190, y: 10 }), boxes)).toEqual([]);
    // Drawn right to left and bottom to top: same rectangle.
    expect(marqueeHits(rectFrom({ x: 210, y: 60 }, { x: 40, y: 40 }), boxes)).toEqual(["a", "b"]);
  });

  it("never picks hidden or locked boxes", () => {
    expect(marqueeHits(rectFrom({ x: -10, y: -10 }, { x: 10, y: 10 }), boxes)).toEqual(["a"]);
  });

  it("unionIds keeps order and drops repeats (Shift adds to the selection)", () => {
    expect(unionIds(["a", "b"], ["b", "c"])).toEqual(["a", "b", "c"]);
  });
});
