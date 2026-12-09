import { LIVE_PANEL_SIZE } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { edgeFadeOfY, fadeMaskY } from "@/canvas/useEdgeFade";
import { PINNED_HEIGHT, pinnedSize } from "@/genui/canvas/pin";

// design/2y WARN 8: new pins get a height per panel kind; anything else keeps the stored default.
describe("pinnedSize", () => {
  it("sizes each known kind by its root component", () => {
    expect(pinnedSize('root = Palette("Tidewater", ["#0B3D4F"])')).toEqual({ width: 360, height: PINNED_HEIGHT.Palette });
    expect(pinnedSize('root = AdContactSheet("Quiet", ["split"])').height).toBe(PINNED_HEIGHT.AdContactSheet);
    expect(pinnedSize('root = ItemGrid(["a"])').height).toBe(PINNED_HEIGHT.ItemGrid);
    expect(pinnedSize('title = "x"\nroot = Direction("x", [], "", "editorial-index", [])').height).toBe(PINNED_HEIGHT.Direction);
  });

  it("keeps short panels shorter than the old 300 and gives the grid and Direction more room", () => {
    expect(PINNED_HEIGHT.Palette).toBeLessThan(LIVE_PANEL_SIZE.height);
    expect(PINNED_HEIGHT.AdContactSheet).toBeLessThan(LIVE_PANEL_SIZE.height);
    expect(PINNED_HEIGHT.Direction).toBeGreaterThan(LIVE_PANEL_SIZE.height);
    // The phone grid (coarse pointer) measured 296 tall at 360 wide.
    expect(PINNED_HEIGHT.ItemGrid).toBeGreaterThanOrEqual(296);
  });

  it("falls back to the default size for any other source", () => {
    expect(pinnedSize("root = Something()")).toEqual(LIVE_PANEL_SIZE);
    expect(pinnedSize("")).toEqual(LIVE_PANEL_SIZE);
  });
});

describe("vertical edge fade", () => {
  it("fades only the ends with more to scroll to", () => {
    expect(edgeFadeOfY({ scrollTop: 0, scrollHeight: 300, clientHeight: 300 })).toEqual({ start: false, end: false });
    expect(edgeFadeOfY({ scrollTop: 0, scrollHeight: 600, clientHeight: 300 })).toEqual({ start: false, end: true });
    expect(edgeFadeOfY({ scrollTop: 150, scrollHeight: 600, clientHeight: 300 })).toEqual({ start: true, end: true });
    expect(edgeFadeOfY({ scrollTop: 300, scrollHeight: 600, clientHeight: 300 })).toEqual({ start: true, end: false });
    expect(fadeMaskY({ start: false, end: false })).toBeUndefined();
    expect(fadeMaskY({ start: false, end: true })?.maskImage).toContain("calc(100% - 24px), transparent");
  });
});
