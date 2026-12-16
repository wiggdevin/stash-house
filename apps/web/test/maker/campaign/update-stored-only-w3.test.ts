/** Audit 2026-12-15 wave 3 (astra-maker-rest-r1-5): Update draws only the ads whose spec it stored. */
import { LOCAL, createCanvasDoc, setLocked } from "@stash/doc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { campaignIntents, type CampaignCtx } from "@/maker/campaign/intents";
import { CANVAS, campaignFixture, mockMakes, textOf } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

const ctx = (doc: ReturnType<typeof createCanvasDoc>, panelId: string): CampaignCtx => ({ doc, canvasId: CANVAS, panelId, picks: [{ itemId: "fx-photo", role: "background" }], fonts: [] });

describe("campaign update after a lock toggles during the requests", () => {
  it("an ad left out of the stored batch is not drawn when it is unlocked before the write", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    vi.unstubAllGlobals();
    const calls = mockMakes({ onCommit: () => setLocked(doc, [f.story], false, LOCAL) });
    campaignIntents["campaign.setBrief"]({ headline: "Only square" }, ctx(doc, f.panelId));
    const pending = campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    // Locked while the plans are on their way: the first check leaves Story out of the store.
    setLocked(doc, [f.story], true, LOCAL);
    const r = await pending;
    const stored = calls.filter((c) => c.url === "/api/makes/ad-specs").flatMap((c) => (c.body as { items: unknown[] }).items);
    expect(stored).toHaveLength(1);
    expect(textOf(doc, f.square, "ad.headline")).toBe("Only square");
    expect(textOf(doc, f.story, "ad.headline")).toBe("Old light");
    expect(r).toMatchObject({ ok: true, status: "Updated 1 ad. Cmd+Z undoes the canvas; the saved ads keep the new brief." });
  });
});
