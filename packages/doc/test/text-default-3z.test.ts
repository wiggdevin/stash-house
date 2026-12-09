/**
 * 3z BLOCK 1 follow-up: text added with no colour of its own must read on its frame. The default text colour is the
 * off-white or near-black that contrasts more with the frame's fill; a new frame's fill is white (verify R2: createFrame
 * always stores one); an explicit colour is kept. An older no-fill frame keeps off-white (legacy-no-fill-r2.test.tsx).
 */
import { FRAME_NO_FILL } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { addText, contrast, createCanvasDoc, createFrame, frameChildren, LOCAL } from "../src/index.ts";

const textColor = (background: string | null, color?: string) => {
  const doc = createCanvasDoc();
  const f = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, ...(background ? { background } : {}) }, LOCAL);
  const t = addText(doc, { frameId: f, text: "Launch day", width: 600, height: 120, ...(color ? { style: { color } } : {}) }, LOCAL);
  return (frameChildren(doc, f).find((n) => n.id === t) as { color: string }).color;
};

describe("3z BLOCK 1 follow-up: default text reads on its frame", () => {
  it("text with no colour on a new frame (white fill) is near-black, at least 4.5:1", () => {
    const c = textColor(null);
    expect(c).toBe("#0e0e0e");
    expect(contrast(c, FRAME_NO_FILL)).toBeGreaterThan(4.5);
  });
  it("text with no colour on a dark frame stays off-white", () => {
    expect(textColor("#111111")).toBe("#fdfdfd");
  });
  it("an explicit colour is kept", () => {
    expect(textColor(null, "#fdfdfd")).toBe("#fdfdfd");
  });
});
