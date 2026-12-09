import { describe, expect, it } from "vitest";
import { BAND_MARGIN, visibleBand } from "@/agent-ui/dock/visibleBand";

const vp = { x: 0, y: 0, zoom: 1 };

describe("visibleBand (slice 2G)", () => {
  it("is the whole screen less the margin with the dock closed", () => {
    expect(visibleBand(vp, 1440, 900, null)).toEqual({ x: BAND_MARGIN, y: BAND_MARGIN, width: 1440 - 2 * BAND_MARGIN, height: 900 - 2 * BAND_MARGIN });
  });

  it("takes the largest side clear of an open, centred thread panel", () => {
    // 520 wide panel centred at 1440: 460 free on each side; 144 free above.
    const band = visibleBand(vp, 1440, 900, { left: 460, right: 980, top: 144, bottom: 816 })!;
    expect(band.x).toBe(BAND_MARGIN);
    expect(band.x + band.width).toBeLessThanOrEqual(460);
    expect(band.height).toBe(900 - 2 * BAND_MARGIN);
  });

  it("uses the space above a short panel when that is the larger region", () => {
    const band = visibleBand(vp, 1440, 900, { left: 200, right: 1240, top: 600, bottom: 860 })!;
    expect(band.y + band.height).toBeLessThanOrEqual(600);
    expect(band.width).toBe(1440 - 2 * BAND_MARGIN);
  });

  it("converts to world space with pan and zoom", () => {
    const band = visibleBand({ x: -1000, y: 200, zoom: 2 }, 1000, 800, null)!;
    expect(band).toEqual({ x: (BAND_MARGIN + 1000) / 2, y: (BAND_MARGIN - 200) / 2, width: (1000 - 2 * BAND_MARGIN) / 2, height: (800 - 2 * BAND_MARGIN) / 2 });
  });

  it("ignores a panel that is off screen and returns null when nothing is free", () => {
    expect(visibleBand(vp, 1000, 800, { left: 1200, right: 1600, top: 0, bottom: 800 })!.width).toBe(1000 - 2 * BAND_MARGIN);
    expect(visibleBand(vp, 40, 40, null)).toBeNull();
  });
});
