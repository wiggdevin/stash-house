/** The ad sheet intent (slice 2x): checked, bound to a selected unlocked ad frame, then handed to the host. */
import { createCanvasDoc, createFrame, LOCAL, setLocked } from "@stash/doc";
import { describe, expect, it, vi } from "vitest";
import { dispatchIntent } from "@/genui/intents";

function setup() {
  const doc = createCanvasDoc();
  const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
  const board = createFrame(doc, { makeType: "board", presetId: "board-free", x: 2000, y: 0, name: "Board" }, LOCAL);
  return { doc, ad, board };
}

describe("apply_ad_layout", () => {
  it("hands a known template to the host for the selected ad frame", () => {
    const { doc, ad } = setup();
    const adLayout = vi.fn();
    expect(dispatchIntent({ kind: "apply_ad_layout", templateId: "split" }, { doc, frameId: ad, answer: null, adLayout })).toBe("Applying layout…");
    expect(adLayout).toHaveBeenCalledWith("split");
  });

  it("refuses an unknown template, a frame that is not an ad, a locked frame and a host without the hook", () => {
    const { doc, ad, board } = setup();
    const adLayout = vi.fn();
    expect(() => dispatchIntent({ kind: "apply_ad_layout", templateId: "<script>" }, { doc, frameId: ad, answer: null, adLayout })).toThrow();
    expect(() => dispatchIntent({ kind: "apply_ad_layout", templateId: "split" }, { doc, frameId: board, answer: null, adLayout })).toThrow("Select an ad frame");
    expect(() => dispatchIntent({ kind: "apply_ad_layout", templateId: "split" }, { doc, frameId: null, answer: null, adLayout })).toThrow("Select an ad frame");
    expect(() => dispatchIntent({ kind: "apply_ad_layout", templateId: "split" }, { doc, frameId: ad, answer: null })).toThrow("cannot be applied here");
    setLocked(doc, [ad], true, LOCAL);
    expect(() => dispatchIntent({ kind: "apply_ad_layout", templateId: "split" }, { doc, frameId: ad, answer: null, adLayout })).toThrow("locked");
    expect(adLayout).not.toHaveBeenCalled();
  });
});
