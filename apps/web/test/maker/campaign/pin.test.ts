/** Pinning a campaign brief: targets fixed to the named ad frames, picks taken from the ads, placed beside them. */
import { LOCAL, createCanvasDoc, createFrame, getFrame, getLivePanel } from "@stash/doc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaignBriefSource, readCampaignBrief, readCampaignState } from "@/genui/lib/campaign/source";
import { pinCampaignBrief } from "@/maker/campaign/pin";
import { baseInputs, composedFrame, mockMakes } from "./helpers";

beforeEach(() => void mockMakes());
afterEach(() => vi.unstubAllGlobals());

const brief = (frameIds: string[]) => campaignBriefSource({ name: "Spring drop", frameIds, headline: "Old light", subline: "", cta: "" });

describe("pinCampaignBrief", () => {
  it("binds the named ad frames, starts from the background the ads hold and sits right of them", async () => {
    const doc = createCanvasDoc();
    const square = await composedFrame(doc, "ad-square", 0, baseInputs("Old light", "overlay"));
    const story = await composedFrame(doc, "ad-story", 1400, baseInputs("Old light"));
    const r = pinCampaignBrief(doc, brief([square, story]));
    expect(r.ok).toBe(true);
    const panel = getLivePanel(doc, (r as { id: string }).id)!;
    expect(panel.targetIds).toEqual([square, story]);
    const s = readCampaignState(panel.state, readCampaignBrief(panel.source)!);
    expect(s).toMatchObject({ backgroundItemId: "fx-photo", formats: ["ad-square", "ad-story"], templates: ["auto", "auto"], appliedHeadline: null });
    const f = getFrame(doc, story)!;
    expect(panel.left - panel.width / 2).toBeGreaterThanOrEqual(f.left + f.width / 2 + 40);
  });

  it("lets the caller's state win over what the ads hold", async () => {
    const doc = createCanvasDoc();
    const square = await composedFrame(doc, "ad-square", 0, baseInputs("Old light"));
    const r = pinCampaignBrief(doc, brief([square]), { state: { backgroundItemId: null } });
    const panel = getLivePanel(doc, (r as { id: string }).id)!;
    expect(readCampaignState(panel.state, readCampaignBrief(panel.source)!).backgroundItemId).toBeNull();
  });

  it("refuses a frame that is not an ad and pins nothing", () => {
    const doc = createCanvasDoc();
    const plain = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    expect(pinCampaignBrief(doc, brief([plain]))).toEqual({ ok: false, message: "Ad 1 of this campaign is not on this canvas." });
  });
});
