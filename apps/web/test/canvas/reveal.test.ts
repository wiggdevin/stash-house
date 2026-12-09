import { describe, expect, it } from "vitest";
import { revealViewport } from "@/canvas/cull";

const size = { width: 1000, height: 800 };
const insets = { top: 50, right: 100, bottom: 80, left: 20 };

describe("revealViewport", () => {
  it("keeps the viewport when the rect is already inside the free area", () => {
    const v = { x: 500, y: 400, zoom: 1 };
    expect(revealViewport(v, size, { left: -100, top: -100, right: 100, bottom: 100 }, insets)).toBe(v);
  });

  it("pans the least distance to bring a rect in from the right and the bottom, zoom kept", () => {
    const v = { x: 500, y: 400, zoom: 2 };
    // Screen right = 300*2+500 = 1100 > 900; bottom = 250*2+400 = 900 > 720.
    expect(revealViewport(v, size, { left: 100, top: 100, right: 300, bottom: 250 }, insets)).toEqual({ x: 300, y: 220, zoom: 2 });
  });

  it("pans in from the left and the top", () => {
    const v = { x: 0, y: 0, zoom: 1 };
    expect(revealViewport(v, size, { left: -50, top: -20, right: 10, bottom: 10 }, insets)).toEqual({ x: 70, y: 70, zoom: 1 });
  });

  it("shows the top-left corner of a rect larger than the free area", () => {
    const v = { x: 0, y: 0, zoom: 1 };
    expect(revealViewport(v, size, { left: 500, top: 500, right: 2500, bottom: 2500 }, insets)).toEqual({ x: -480, y: -450, zoom: 1 });
  });
});
