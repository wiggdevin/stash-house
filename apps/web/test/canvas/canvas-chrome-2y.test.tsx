/** WARN 14 (2Y): the sync pill counts with plain plurals, the empty hint counts pinned panels, handles get a 44px touch ring. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { COARSE_HIT, coarseHit, Handles } from "@/canvas/Handles";
import { canvasEmpty, statusLabel } from "@/canvas/status-label";

afterEach(cleanup);

describe("statusLabel", () => {
  it("uses one item, one frame and plural counts", () => {
    expect(statusLabel("synced", 1, 0)).toBe("Synced · 1 item");
    expect(statusLabel("synced", 0, 1)).toBe("Synced · 0 items · 1 frame");
    expect(statusLabel("local", 3, 2)).toBe("Local · 3 items · 2 frames");
    expect(statusLabel("connecting", 2, 0)).toBe("Connecting · 2 items");
    expect(statusLabel("whatever", 2, 0)).toBe("Offline · 2 items");
  });
});

describe("canvasEmpty", () => {
  it("is false while a pinned panel is on the canvas", () => {
    expect(canvasEmpty(0, 0, 0)).toBe(true);
    expect(canvasEmpty(0, 0, 1)).toBe(false);
    expect(canvasEmpty(1, 0, 0)).toBe(false);
    expect(canvasEmpty(0, 1, 0)).toBe(false);
  });
});

describe("coarse hit ring", () => {
  it("pads an 18px handle to 44 screen px at any zoom", () => {
    expect(COARSE_HIT).toBe(44);
    expect(coarseHit(18, 1).style["--coarse-pad"]).toBe("13px");
    expect(coarseHit(18, 0.5).style["--coarse-pad"]).toBe("6.5px");
    expect(coarseHit(12, 2).style["--coarse-pad"]).toBe("32px");
    expect(coarseHit(18, 1).className).toContain("pointer-coarse:before:inset-[calc(var(--coarse-pad)*-1)]");
  });
  it("puts the ring on every handle and keeps the drawn square at 9px", () => {
    render(<div style={{ position: "relative", width: 100, height: 100 }}><Handles zoom={2} testId={(h) => `h-${h}`} label="Resize" onDown={() => {}} /></div>);
    const se = screen.getByTestId("h-se");
    expect(se.className).toContain("pointer-coarse:before:absolute");
    expect(se.style.getPropertyValue("--coarse-pad")).toBe("6.5px");
    expect((se.firstElementChild as HTMLElement).style.width).toBe("4.5px");
  });
});
