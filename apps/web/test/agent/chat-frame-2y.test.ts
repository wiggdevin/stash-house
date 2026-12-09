import { createCanvasDoc, createFrame, LOCAL, pinLivePanel, remove } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { chatFrameId } from "@/agent-ui/CanvasAgentLayer";

// design/2y WARN 7: pinning selects the new panel; the chat copy of the sheet must keep the panel's frame.
describe("chatFrameId", () => {
  const setup = () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: -600, y: 0, name: "Ad" }, LOCAL);
    const panel = pinLivePanel(doc, { libraryId: "ad", version: 1, source: "x", targetIds: [frame], x: 600, y: 0, name: "Sheet" }, LOCAL);
    const loose = pinLivePanel(doc, { libraryId: "chat", version: 1, source: "x", targetIds: [], x: 900, y: 0, name: "Loose" }, LOCAL);
    return { doc, frame, panel, loose };
  };

  it("uses the selected frame", () => {
    const { doc, frame } = setup();
    expect(chatFrameId(doc, [frame])).toBe(frame);
  });

  it("uses the frame a selected pinned panel applies to", () => {
    const { doc, frame, panel } = setup();
    expect(chatFrameId(doc, [panel])).toBe(frame);
  });

  it("is null for a panel with no frame, a deleted frame, or a multi-selection", () => {
    const { doc, frame, panel, loose } = setup();
    expect(chatFrameId(doc, [loose])).toBeNull();
    expect(chatFrameId(doc, [panel, loose])).toBeNull();
    remove(doc, [frame], LOCAL);
    expect(chatFrameId(doc, [panel])).toBeNull();
  });
});
