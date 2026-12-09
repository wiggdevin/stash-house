/** Review NITs (2Y): the place band keeps clear of the bottom toolbar (21); a scroll site's export says how it opens (23). */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BAND_MARGIN, toolbarReserve, visibleBand } from "@/agent-ui/dock/visibleBand";
import { ExportCard } from "@/maker/site/SiteSide";

afterEach(cleanup);

describe("visibleBand bottom inset (NIT 21)", () => {
  const vp = { x: 0, y: 0, zoom: 1 };
  it("takes the toolbar height off the foot of the band", () => {
    expect(visibleBand(vp, 1440, 900, null, 80)!.height).toBe(900 - 80 - 2 * BAND_MARGIN);
  });
  it("ignores a toolbar that has moved off screen", () => {
    expect(visibleBand(vp, 1440, 900, null, -40)!.height).toBe(900 - 2 * BAND_MARGIN);
  });
});

describe("toolbarReserve (NIT 21)", () => {
  it("reserves from the toolbar top to the foot of the screen", () => {
    expect(toolbarReserve({ top: 828, height: 48 }, 900)).toBe(72);
  });
  it("reserves nothing for a hidden toolbar (all zeros), a missing one or one below the screen", () => {
    expect(toolbarReserve({ top: 0, height: 0 }, 844)).toBe(0);
    expect(toolbarReserve(null, 844)).toBe(0);
    expect(toolbarReserve({ top: 900, height: 48 }, 844)).toBe(0);
  });
});

describe("ExportCard (NIT 23)", () => {
  const result = { rev: 3, folder: "/tmp/site", files: 12, bytes: 2_000_000 };
  it("a static site opens from the folder with no server", () => {
    render(<ExportCard result={result} />);
    expect(screen.getByTestId("site-export-result").textContent).toMatch(/it needs no server/);
  });
  it("a scroll site says its videos stay still when opened from the folder", () => {
    render(<ExportCard result={result} scroll />);
    const text = screen.getByTestId("site-export-result").textContent!;
    expect(text).toMatch(/still frames/);
    expect(text).toMatch(/web host/);
    expect(text).not.toMatch(/needs no server/);
  });
});
