/** Canvas audit #1: one right-hand dock that yields to the chat and the bottom chrome (pure layout maths). */
import { describe, expect, it } from "vitest";
import { DOCK_GAP, DOCK_WIDTH, DOCK_WIDTH_PANEL, dockInsets, dockLayout } from "@/canvas/layout";

const wide = { width: 1440, height: 900 };
const base = { top: 52, right: 80, bottom: 150, left: 80 };
const overlaps = (a: { left: number; right: number }, b: { left: number; right: number }) => a.left < b.right && b.left < a.right;

describe("dockLayout", () => {
  it("docks top-right at full height when nothing is in the way", () => {
    const toolbar = { left: 440, right: 1000, top: 812 };
    const l = dockLayout(wide, { docked: true, panel: false, chatWidth: 0, chrome: toolbar });
    expect(l).toMatchObject({ right: DOCK_GAP, bottom: DOCK_GAP, width: DOCK_WIDTH });
    // The status pill moves left of the dock instead of sitting under it.
    expect(l.statusRight).toBe(DOCK_GAP + DOCK_WIDTH + DOCK_GAP);
  });

  it("is wider with a make panel in it", () => {
    expect(dockLayout(wide, { docked: true, panel: true, chatWidth: 0, chrome: null }).width).toBe(DOCK_WIDTH_PANEL);
  });

  it("sits left of an open chat and keeps the fit clear of both", () => {
    const l = dockLayout(wide, { docked: true, panel: true, chatWidth: 400, chrome: null });
    expect(l.right).toBe(400 + DOCK_GAP);
    const dock = { left: wide.width - l.right - l.width, right: wide.width - l.right };
    expect(overlaps(dock, { left: 1040, right: 1440 })).toBe(false);
    expect(dockInsets(base, wide, l, false, true).right).toBe(base.right + 400 + DOCK_WIDTH_PANEL + DOCK_GAP);
  });

  it("stops above the toolbar and prompt bar when they would overlap sideways", () => {
    const size = { width: 1024, height: 768 };
    const chrome = { left: 202, right: 822, top: 692 };
    const l = dockLayout(size, { docked: true, panel: true, chatWidth: 0, chrome });
    expect(size.height - l.bottom).toBeLessThanOrEqual(chrome.top - DOCK_GAP);
    // With the chat open the prompt bar moves left; the dock still clears it.
    const withChat = dockLayout(size, { docked: true, panel: false, chatWidth: 400, chrome: { left: 10, right: 614, top: 692 } });
    expect(size.height - withChat.bottom).toBeLessThanOrEqual(692 - DOCK_GAP);
  });

  it("keeps the old fit when no dock is shown, and the narrow sheet's half clear", () => {
    const l = dockLayout(wide, { docked: false, panel: false, chatWidth: 0, chrome: null });
    expect(dockInsets(base, wide, l, false, false)).toEqual(base);
    const phone = { width: 390, height: 844 };
    expect(dockInsets(base, phone, l, true, true).bottom).toBe(Math.round(844 * 0.48));
  });

  it("with no inspector, a pinned chat still keeps the fit clear (review 1z W15)", () => {
    const l = dockLayout(wide, { docked: false, panel: false, chatWidth: 400, chrome: null });
    expect(dockInsets(base, wide, l, false, false).right).toBe(base.right + 400);
    // Narrow: the chat is a sheet, not a column, so nothing is added on the right.
    expect(dockInsets(base, { width: 390, height: 844 }, l, true, false)).toEqual(base);
  });
});
