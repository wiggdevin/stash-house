// @vitest-environment node
/** Audit 2026-12-15: a pinned palette Apply on a site page view refuses before any write (no partial background, no throw). */
import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, getLivePanel, LOCAL, pinLivePanel } from "@stash/doc";
import { FRAME_CHILDREN_MAX } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { actOnLivePanel } from "@/genui/canvas/intents";

const MAKE = `m_${"a".repeat(32)}`;
const SWATCHES = ["#0B3D4F", "#F2E8D5", "#C2563A"];

describe("pinned palette on a site page view", () => {
  it("refuses and leaves the page view and the panel unchanged", () => {
    const doc = createCanvasDoc();
    const view = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "About", x: 0, y: 0, makeId: MAKE, sitePage: "about" }, LOCAL);
    const panel = pinLivePanel(doc, { libraryId: "chat", version: 1, source: `root = Palette("Tidewater", ${JSON.stringify(SWATCHES)})`, targetIds: [view], x: 900, y: 0, name: "Tidewater" }, LOCAL);
    const before = getFrame(doc, view)!.background;
    let result: unknown;
    expect(() => (result = actOnLivePanel(doc, panel, { kind: "apply_palette", swatches: SWATCHES }))).not.toThrow();
    expect(result).toBe("invalid");
    expect(getFrame(doc, view)!.background).toBe(before);
    expect(getLivePanel(doc, panel)!.state).toEqual({});
  });

  it("a frame with no room for the swatches refuses as full, with no write and no throw (review WARN 5)", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    for (let i = 0; i < FRAME_CHILDREN_MAX - 1; i++) addText(doc, { frameId: frame, text: `t${i}`, width: 10, height: 10 }, LOCAL);
    const panel = pinLivePanel(doc, { libraryId: "chat", version: 1, source: `root = Palette("Tidewater", ${JSON.stringify(SWATCHES)})`, targetIds: [frame], x: 900, y: 0, name: "Tidewater" }, LOCAL);
    const before = JSON.stringify(frameChildren(doc, frame));
    const bg = getFrame(doc, frame)!.background;
    let result: unknown;
    expect(() => (result = actOnLivePanel(doc, panel, { kind: "apply_palette", swatches: SWATCHES }))).not.toThrow();
    expect(result).toBe("full");
    expect(getFrame(doc, frame)!.background).toBe(bg);
    expect(JSON.stringify(frameChildren(doc, frame))).toBe(before);
    expect(getLivePanel(doc, panel)!.state).toEqual({});
  });
});
