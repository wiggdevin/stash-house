/** Pinned panels speak plain words (review design/2y BLOCK 5): no "bound", no "target", never an id. */
import { LOCAL, createCanvasDoc, createFrame, getLivePanel, pinLivePanel, setLocked } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { targetLine } from "@/genui/canvas/LivePanelNode";
import { adSheetBlock } from "@/maker/panels/ad-sheet-panel";

const DEV = /\bbound\b|\btarget\b|f_[0-9a-z]|p_[0-9a-z]/i;

describe("plain wording on pinned panels", () => {
  it("the palette line under a pinned panel", () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    const free = getLivePanel(doc, pinLivePanel(doc, { libraryId: "chat", version: 1, source: "x", targetIds: [], x: 900, y: 0, name: "P" }, LOCAL))!;
    const tied = getLivePanel(doc, pinLivePanel(doc, { libraryId: "chat", version: 1, source: "x", targetIds: [frameId], x: 900, y: 600, name: "Q" }, LOCAL))!;
    const lines = [targetLine(free, null), targetLine(tied, null)];
    expect(lines).toEqual(["No frame to apply to", "Its frame was deleted"]);
    setLocked(doc, [frameId], true, LOCAL);
    lines.push(targetLine(tied, { id: frameId, name: "Spring ad", locked: true } as never));
    expect(lines[2]).toBe("Its frame is locked");
    for (const l of lines) expect(l).not.toMatch(DEV);
  });

  it("the pinned ad sheet's reasons", () => {
    const doc = createCanvasDoc();
    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, name: "Home" }, LOCAL);
    const reasons = [adSheetBlock(doc, null, true), adSheetBlock(doc, "f_gone", true), adSheetBlock(doc, site, true)];
    expect(reasons).toEqual(["No ad frame to apply to", "Its frame was deleted", "These layouts apply to ad frames only"]);
    for (const r of reasons) expect(r).not.toMatch(DEV);
  });
});
