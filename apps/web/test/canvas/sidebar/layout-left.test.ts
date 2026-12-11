/** W2-4a D1: layout maths with the sidebar's left width (toolbar centre, insets, fit). */
import { describe, expect, it } from "vitest";
import { DOCK_GAP, dockInsets, dockLayout, toolbarCentre } from "@/canvas/layout";
import { clearOfDock } from "@/agent-ui/CanvasAgentLayer";
import { fitViewport } from "@/canvas/viewport";

const wide = { width: 1440, height: 900 };
const base = { top: 52, right: 80, bottom: 150, left: 80 };

describe("left width", () => {
  it("centres the toolbar in the area the sidebar and the chat leave", () => {
    expect(toolbarCentre(1440, 0, 0)).toBe(720);
    expect(toolbarCentre(1440, 360, 0)).toBe(900);
    expect(toolbarCentre(1440, 360, 400)).toBe(360 + (1440 - 360 - 400) / 2);
  });

  it("adds the left width to the fit insets, and changes nothing without one", () => {
    const none = dockLayout(wide, { docked: false, panel: false, chatWidth: 0, chrome: null });
    expect(dockInsets(base, wide, none, false, false)).toEqual(base);
    const l = dockLayout(wide, { docked: true, panel: false, chatWidth: 400, chrome: null, leftWidth: 360 });
    expect(l.fitLeft).toBe(360);
    const ins = dockInsets(base, wide, l, false, true);
    expect(ins.left).toBe(base.left + 360);
    expect(ins.right).toBe(base.right + 400 + l.width + DOCK_GAP);
    // Under 640px the sidebar is a sheet: no left inset.
    expect(dockInsets(base, { width: 390, height: 844 }, l, true, false)).toEqual(base);
  });

  it("fits content to the right of the sidebar", () => {
    const l = dockLayout(wide, { docked: false, panel: false, chatWidth: 0, chrome: null, leftWidth: 360 });
    const vp = fitViewport({ left: 0, top: 0, right: 400, bottom: 400 }, wide, dockInsets(base, wide, l, false, false));
    // The content's left edge lands right of the sidebar.
    expect(vp.x).toBeGreaterThanOrEqual(360 + base.left - 1);
  });

  it("keeps the remix target out from under the sidebar", () => {
    expect(clearOfDock(1440, 900, null)).toEqual({ x: 720, y: 450 });
    expect(clearOfDock(1440, 900, null, 360)).toEqual({ x: 900, y: 450 });
    // A floating panel over the centre: the largest free region still starts right of the sidebar.
    const panel = { top: 300, left: 460, right: 980, width: 520, height: 520 };
    expect(clearOfDock(1440, 900, panel, 360).x).toBeGreaterThanOrEqual(360);
  });
});
