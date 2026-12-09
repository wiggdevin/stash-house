/** Where site chrome goes on the canvas (review W8, W9, W11): pure placement in world units. */
import { describe, expect, it } from "vitest";
import { cardVariant, FULL_CARD_H, handleBoxes, overlaps, placeCompact, placeMenu, type Box } from "@/maker/site/place";

const frame: Box = { l: 0, t: 0, r: 1440, b: 900 };
const pill = { w: 74, h: 36 };
const menu = { w: 168, h: 156 };

describe("placeCompact (W8)", () => {
  it("sits on the label row's right end when that is clear", () => {
    const px = 1 / 0.08;
    const spot = placeCompact(frame, pill, px, []);
    expect(spot.side).toBe("above");
    expect(spot.box.r).toBe(frame.r);
    expect(spot.box.b).toBeCloseTo(frame.t - 12 * px);
  });

  it.each([0.08, 0.02])("moves off an adjacent frame at zoom %s, to a spot that covers no frame and touches its own", (zoom) => {
    const px = 1 / zoom;
    const above: Box = { l: 0, t: -40 * px - 600, r: 1440, b: -4 * px }; // 4 screen px above the frame
    const right: Box = { l: frame.r + 4 * px, t: 0, r: frame.r + 4 * px + 1440, b: 900 };
    const spot = placeCompact(frame, pill, px, [above, right]);
    expect(["above", "above-start", "right"]).not.toContain(spot.side);
    expect([above, right].some((o) => overlaps(spot.box, o))).toBe(false);
    // Tied to its own frame: within the gap of one of its edges.
    const gap = 12 * px + 1e-6;
    const near = spot.box.t - frame.b <= gap || frame.t - spot.box.b <= gap || spot.box.l - frame.r <= gap || frame.l - spot.box.r <= gap;
    expect(near).toBe(true);
  });

  it("falls back to the first spot when every spot covers a frame", () => {
    const px = 1 / 0.02;
    const all: Box = { l: -1e6, t: -1e6, r: 1e6, b: 1e6 };
    expect(placeCompact(frame, pill, px, [all]).side).toBe("above");
  });
});

describe("placeMenu (W9)", () => {
  it.each([0.08, 0.02])("never covers the frame's resize handles at zoom %s", (zoom) => {
    const px = 1 / zoom;
    for (const others of [[], [{ l: 1500 * px, t: -1e5, r: 1e6, b: 1e6 }]]) {
      const control = placeCompact(frame, pill, px, others).box;
      const at = placeMenu(control, menu, px, frame, others);
      const box = { l: control.l + at.x * px, t: control.t + at.y * px, r: control.l + (at.x + menu.w) * px, b: control.t + (at.y + menu.h) * px };
      expect(handleBoxes(frame, px).some((h) => overlaps(box, h))).toBe(false);
    }
  });

  it("opens below its control, right-aligned, when that is clear", () => {
    const px = 1;
    const control: Box = { l: 2000, t: 100, r: 2074, b: 136 };
    expect(placeMenu(control, menu, px, frame, [])).toEqual({ x: 74 - 168, y: 36 + 4 });
  });

  it("stays on screen at a 390 px window, clear of the handles, when the only clear spot below runs off the edge", () => {
    // Measured at 390 x 844: the selected frame near the right edge, its control above the top-right corner, and the
    // menu 146 px wide once its first item reads "Replace 1 edit?".
    const px = 1;
    const near: Box = { l: 41, t: 274, r: 350, b: 467 };
    const control: Box = { l: 282, t: 229, r: 345, b: 257 };
    const wide = { w: 146, h: 134 };
    const view: Box = { l: 0, t: 0, r: 390, b: 844 };
    const at = placeMenu(control, wide, px, near, [], view);
    const box = { l: control.l + at.x, t: control.t + at.y, r: control.l + at.x + wide.w, b: control.t + at.y + wide.h };
    expect(box.l >= view.l && box.r <= view.r && box.t >= view.t && box.b <= view.b).toBe(true);
    expect(handleBoxes(near, px).some((h) => overlaps(box, h))).toBe(false);
  });
});

describe("cardVariant (W11)", () => {
  it("chooses the full card only when its height (about 394 px) fits with air", () => {
    expect(FULL_CARD_H).toBe(394);
    expect(cardVariant(576, 360, 0)).toBe("compact");
    expect(cardVariant(720, 450, 0)).toBe("full");
    expect(cardVariant(720, 450, 440)).toBe("compact"); // measured taller than estimated
    expect(cardVariant(344, 215, 0)).toBe("compact");
    expect(cardVariant(216, 135, 0)).toBe("hint");
  });
});
