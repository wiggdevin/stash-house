/**
 * Verify R11: new text from the agent (`addText`) and from the toolbar (`insertIntoFrame`) picks its colour by one
 * rule. Before, the toolbar used a non-linear luminance threshold and the agent WCAG contrast, so a midtone fill
 * (#7a7a7a) gave off-white from one and near-black from the other, and an `#RRGGBBAA` fill fell back to off-white.
 */
import { describe, expect, it } from "vitest";
import { addText, contrast, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL } from "@stash/doc";
import { insertIntoFrame } from "@/maker-canvas/insert";

function both(background: string) {
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, background }, LOCAL);
  const a = addText(doc, { frameId: id, text: "Agent", width: 300, height: 60 }, LOCAL);
  const b = insertIntoFrame(doc, getFrame(doc, id)!, "text", LOCAL);
  const kids = frameChildren(doc, id) as { id: string; color?: string }[];
  return { agent: kids.find((n) => n.id === a)!.color, toolbar: kids.find((n) => n.id === b)!.color };
}

describe("R11: one rule for the colour of new text", () => {
  it("a midtone fill gives the same, higher-contrast ink from the agent and the toolbar", () => {
    const r = both("#7a7a7a");
    expect(r.toolbar).toBe(r.agent);
    expect(contrast(r.agent!, "#7a7a7a")).toBeGreaterThanOrEqual(contrast(r.agent === "#0e0e0e" ? "#fdfdfd" : "#0e0e0e", "#7a7a7a"));
  });
  it("an eight-digit fill is composited over white: half-black reads as mid gray, so the ink is near-black on both paths", () => {
    expect(both("#00000080")).toEqual({ agent: "#0e0e0e", toolbar: "#0e0e0e" });
    expect(both("#000000ff")).toEqual({ agent: "#fdfdfd", toolbar: "#fdfdfd" });
  });
});
