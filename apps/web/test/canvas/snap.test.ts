/** N5 snapping maths (maker-canvas/snap.ts): move, multi-move, resize, zoom threshold, candidate bound. */
import { describe, expect, it } from "vitest";
import { nearTargets, snapActive, snapBox, snapMove, snapResize, snapThreshold, SNAP_PX, unionBox, worldBox, type SnapBox } from "@/maker-canvas/snap";

const box = (left: number, top: number, width: number, height: number): SnapBox => ({ left, top, width, height });

describe("snapMove", () => {
  it("snaps an edge within the threshold to a neighbour's edge and returns a guide spanning both boxes", () => {
    const a = box(0, 0, 200, 200);
    // Left edge 4 px right of a's right edge (200): snaps to 200.
    const r = snapMove(box(204, 300, 100, 100), [a], 1);
    expect(r.box).toEqual(box(200, 300, 100, 100));
    expect(r.guides).toEqual([{ axis: "x", at: 200, from: 0, to: 400 }]);
  });

  it("leaves a box alone when nothing is within the threshold", () => {
    const r = snapMove(box(207, 500, 100, 100), [box(0, 0, 200, 200)], 1);
    expect(r.box).toEqual(box(207, 500, 100, 100));
    expect(r.guides).toEqual([]);
  });

  it("keeps the threshold in screen pixels at any zoom", () => {
    expect(snapThreshold(1)).toBe(SNAP_PX);
    const a = [box(0, 0, 200, 200)];
    // Zoom 2: 6 screen px = 3 world px. 2.5 world px away snaps, 3.5 does not.
    expect(snapMove(box(202.5, 400, 50, 50), a, 2).box.left).toBe(200);
    expect(snapMove(box(203.5, 400, 50, 50), a, 2).box.left).toBe(203.5);
    // Zoom 0.5: 6 screen px = 12 world px. 11 away snaps, 13 does not.
    expect(snapMove(box(211, 400, 50, 50), a, 0.5).box.left).toBe(200);
    expect(snapMove(box(213, 400, 50, 50), a, 0.5).box.left).toBe(213);
  });

  it("snaps centres to centres", () => {
    // a's centre x is 100; the box's centre (78 + 25 = 103) is 3 px off.
    const r = snapMove(box(78, 400, 50, 50), [box(0, 0, 200, 200)], 1);
    expect(r.box.left).toBe(75);
    expect(r.guides).toEqual([{ axis: "x", at: 100, from: 0, to: 450 }]);
  });

  it("the owner's three-edge example: the second card meets the frame's right edge, the section's bottom and the first card's right edge", () => {
    const frame = box(0, 0, 1000, 800);
    const section = box(0, 0, 1000, 200);
    const card1 = box(0, 200, 600, 300);
    // The second card is 400 wide (exactly the room between the first card and the frame's right edge, so one move
    // can meet both x lines) and 250 tall (so no other y line lines up), dropped 4 px off on both axes.
    const r = snapMove(box(604, 204, 400, 250), [frame, section, card1], 1);
    expect(r.box).toEqual(box(600, 200, 400, 250));
    const at = r.guides.map((g) => `${g.axis}${g.at}`).sort();
    expect(at).toEqual(["x1000", "x600", "y200"]);
  });

  it("a multi-selection snaps by the bounding box of the selection", () => {
    const sel = unionBox([box(10, 10, 50, 50), box(100, 40, 50, 80)])!;
    expect(sel).toEqual(box(10, 10, 140, 110));
    // The union's right edge (150) is 3 px from the target's left edge (153).
    const r = snapMove(sel, [box(153, 500, 100, 100)], 1);
    expect(r.box.left - sel.left).toBe(3);
  });

  it("snapBox (in-frame) keeps its old result and draws guides across the frame (no extent)", () => {
    const r = snapBox(box(8, 600, 300, 300), box(0, 0, 2400, 2400), [box(100, 1300, 120, 120)], 0.25);
    expect(r.box.left).toBe(10);
    expect(r.guides.every((g) => g.from === undefined && g.to === undefined)).toBe(true);
  });
});

describe("snapResize", () => {
  const target = [box(300, 0, 100, 100)];
  it("snaps the moving edge only, keeping the opposite side still", () => {
    // East handle: right edge from 200 by +96 = 296, 4 px from the target's left edge (300).
    const r = snapResize(box(0, 0, 200, 100), "e", 96, 0, target, 1);
    expect(r.box).toEqual(box(0, 0, 300, 100));
    expect(r.guides).toEqual([{ axis: "x", at: 300, from: 0, to: 100 }]);
  });

  it("snaps a west edge and a north edge", () => {
    const r = snapResize(box(500, 500, 200, 200), "nw", -96, -3, [box(300, 400, 100, 98)], 1);
    // Left edge 404 → 400 (the target's right edge); top edge 497 → 498 (the target's bottom edge).
    expect(r.box.left).toBe(400);
    expect(r.box.top).toBe(498);
    expect(r.box.left + r.box.width).toBe(700);
    expect(r.box.top + r.box.height).toBe(700);
  });

  it("never makes a zero or negative size, even when the nearest line is past the opposite edge", () => {
    // East edge dragged to x 3 of a box at 0: a line at 0 is 3 px away, but resizeBox keeps 16 px.
    const r = snapResize(box(0, 0, 200, 100), "e", -197, 0, [box(-100, 0, 100, 100)], 1);
    expect(r.box.width).toBeGreaterThanOrEqual(16);
    expect(r.box.left).toBe(0);
  });

  it("keeps the aspect-ratio lock: one axis snaps and the other follows the ratio", () => {
    const r = snapResize(box(0, 0, 200, 100), "se", 96, 10, target, 1, true);
    expect(r.box.width / r.box.height).toBeCloseTo(2, 10);
    expect(r.box.left + r.box.width).toBe(300);
    expect(r.guides.map((g) => g.axis)).toEqual(["x"]);
  });

  it("keeps the threshold in screen pixels at any zoom", () => {
    expect(snapResize(box(0, 0, 200, 100), "e", 97.5, 0, target, 2).box.width).toBe(300);
    expect(snapResize(box(0, 0, 200, 100), "e", 96.5, 0, target, 2).box.width).toBe(296.5);
  });
});

describe("candidates", () => {
  it("keeps only boxes that reach into the view plus the margin", () => {
    const view = { left: 0, top: 0, right: 1000, bottom: 800 };
    const near = box(1003, 10, 50, 50);
    const far = box(2000, 10, 50, 50);
    const inside = box(10, 10, 50, 50);
    expect(nearTargets([near, far, inside], view, 6)).toEqual([near, inside]);
  });

  it("worldBox draws a centre-based node with its scale", () => {
    expect(worldBox({ left: 100, top: 100, width: 50, height: 20, scaleX: 2, scaleY: -1 })).toEqual(box(50, 90, 100, 20));
  });

  it("a drag over a few hundred nodes stays cheap: 1,000 snaps against 400 boxes well under a frame each", () => {
    const boxes = Array.from({ length: 400 }, (_, i) => box((i % 20) * 230, Math.floor(i / 20) * 230, 200, 200));
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) snapMove(box(i * 3.7, i * 2.3, 180, 120), boxes, 1);
    const per = (performance.now() - t0) / 1000;
    expect(per).toBeLessThan(2);
  });
});

describe("snapActive (the toggle)", () => {
  it("snaps when on, not when off, and Alt inverts either for one drag", () => {
    expect(snapActive(true, false)).toBe(true);
    expect(snapActive(true, true)).toBe(false);
    expect(snapActive(false, false)).toBe(false);
    expect(snapActive(false, true)).toBe(true);
  });
});
