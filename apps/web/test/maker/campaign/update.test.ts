/**
 * Campaign Update (slice 2C, spec "Settled: update in place" and "Settled: hand edits"): every present ad frame is
 * recomposed in place in one undo step; locked ad.* nodes and the person's own nodes stay; a deleted frame is skipped;
 * a chip picks the layout; a failed plan changes nothing.
 */
import { LOCAL, addText, createCanvasDoc, frameChildren, getFrame, getLivePanel, remove, setLivePanelState, setLocked, setText } from "@stash/doc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCampaignState, readCampaignBrief } from "@/genui/lib/campaign/source";
import { readAd } from "@/maker/brand/read";
import { campaignIntents, type CampaignCtx } from "@/maker/campaign/intents";
import { handEdits } from "@/maker/campaign/hand-edits";
import { campaignTargets, chipLabel, updateLabel } from "@/maker/campaign/targets";
import { templateFor } from "@/maker/campaign/update";
import { CANVAS, campaignFixture, mockMakes, textOf } from "./helpers";

let calls: ReturnType<typeof mockMakes>;
beforeEach(() => {
  calls = mockMakes();
});
afterEach(() => vi.unstubAllGlobals());

const ctx = (doc: ReturnType<typeof createCanvasDoc>, panelId: string, extra: Partial<CampaignCtx> = {}): CampaignCtx => ({ doc, canvasId: CANVAS, panelId, picks: [{ itemId: "fx-photo", role: "background" }], fonts: [], ...extra });
const stateOf = (doc: ReturnType<typeof createCanvasDoc>, id: string) => {
  const p = getLivePanel(doc, id)!;
  return readCampaignState(p.state, readCampaignBrief(p.source)!);
};

describe("campaign update", () => {
  it("recomposes both ads in place, keeps the locked CTA and the hand node, and one undo restores both", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    const lockedCta = JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.ctaId));
    const note = JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.note));
    expect(updateLabel(campaignTargets(doc, getLivePanel(doc, f.panelId)!))).toBe("Update 2 ads");

    expect(campaignIntents["campaign.setBrief"]({ headline: "New light" }, ctx(doc, f.panelId))).toEqual({ ok: true, status: "Brief saved" });
    f.undo.stopCapturing();
    const r = await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    expect(r).toEqual({ ok: true, status: "Updated 2 ads. 1 locked node kept. Cmd+Z undoes the canvas; the saved ads keep the new brief." });
    expect(textOf(doc, f.square, "ad.headline")).toBe("New light");
    expect(textOf(doc, f.story, "ad.headline")).toBe("New light");
    expect(JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.ctaId))).toBe(lockedCta);
    expect(JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.note))).toBe(note);
    expect(stateOf(doc, f.panelId)).toMatchObject({ appliedHeadline: "New light", appliedSubline: "Slow mornings", appliedCta: "Shop now" });
    // The frames keep their makes: Update created no make and no frame.
    expect(calls.filter((c) => c.url === "/api/makes")).toHaveLength(2);
    expect(calls.filter((c) => c.url.endsWith("/brand-kit"))).toHaveLength(4);

    f.undo.undo();
    expect(textOf(doc, f.square, "ad.headline")).toBe("Old light");
    expect(textOf(doc, f.story, "ad.headline")).toBe("Old light");
    expect(stateOf(doc, f.panelId).appliedHeadline).toBeNull();
    expect(stateOf(doc, f.panelId).headline).toBe("New light");
  });

  it("skips a deleted frame: the button and chip count it, and Update touches only the one left", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    remove(doc, [f.story], LOCAL);
    const targets = campaignTargets(doc, getLivePanel(doc, f.panelId)!);
    expect(updateLabel(targets)).toBe("Update 1 ad");
    expect(chipLabel(targets)).toBe("1 ad · 1 ad is gone");
    campaignIntents["campaign.setBrief"]({ headline: "Only square" }, ctx(doc, f.panelId));
    const r = await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    expect(r).toMatchObject({ ok: true, status: "Updated 1 ad. Cmd+Z undoes the canvas; the saved ads keep the new brief." });
    expect(textOf(doc, f.square, "ad.headline")).toBe("Only square");
    expect(getFrame(doc, f.story)).toBeNull();
  });

  it("a chip set to split makes the square read split after Update", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    expect(readAd(doc, f.square).templateId).toBe("overlay");
    expect(campaignIntents["campaign.setTemplate"]({ index: 0, template: "split" }, ctx(doc, f.panelId))).toMatchObject({ ok: true });
    expect(stateOf(doc, f.panelId).templates).toEqual(["split", "auto"]);
    await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    expect(readAd(doc, f.square).templateId).toBe("split");
  });

  it("auto keeps the frame's own layout; a poster frame with a new background lets the composer choose", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    expect(templateFor(doc, f.square, "auto", { backgroundItemId: "fx-photo" })).toBe("overlay");
    expect(templateFor(doc, f.square, "inset", { backgroundItemId: null })).toBe("inset");
    await campaignIntents["campaign.setTemplate"]({ index: 0, template: "poster" }, ctx(doc, f.panelId));
    await campaignIntents["campaign.setPicks"]({ backgroundItemId: null }, ctx(doc, f.panelId));
    await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    expect(readAd(doc, f.square).templateId).toBe("poster");
    expect(templateFor(doc, f.square, "auto", { backgroundItemId: "fx-photo" })).toBeNull();
    expect(templateFor(doc, f.square, "auto", { backgroundItemId: null })).toBe("poster");
    // Back to auto with the background picked again: the omitted layout lets the background show.
    await campaignIntents["campaign.setTemplate"]({ index: 0, template: "auto" }, ctx(doc, f.panelId));
    await campaignIntents["campaign.setPicks"]({ backgroundItemId: "fx-photo" }, ctx(doc, f.panelId));
    await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    const last = calls.filter((c) => c.url.endsWith("/brand-kit")).at(-2)!.body as Record<string, unknown>;
    expect(last.templateId).toBeUndefined();
    expect(readAd(doc, f.square).templateId).not.toBe("poster");
  });

  it("a failed plan changes nothing and names the ad", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    const storyMake = getFrame(doc, f.story)!.makeId!;
    vi.unstubAllGlobals();
    calls = mockMakes({ failFor: (id) => (id === storyMake ? 500 : null) });
    campaignIntents["campaign.setBrief"]({ headline: "Never lands" }, ctx(doc, f.panelId));
    const before = JSON.stringify([frameChildren(doc, f.square), frameChildren(doc, f.story)]);
    const r = await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    expect(r).toEqual({ ok: false, reason: "Story could not update: compose failed. Nothing changed." });
    expect(JSON.stringify([frameChildren(doc, f.square), frameChildren(doc, f.story)])).toBe(before);
    expect(stateOf(doc, f.panelId).appliedHeadline).toBeNull();
  });

  it("a frame deleted while the plans are on their way is skipped; the rest apply", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    campaignIntents["campaign.setBrief"]({ headline: "Racing" }, ctx(doc, f.panelId));
    const pending = campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    remove(doc, [f.story], LOCAL);
    expect(await pending).toMatchObject({ ok: true, status: "Updated 1 ad. Cmd+Z undoes the canvas; the saved ads keep the new brief." });
    expect(textOf(doc, f.square, "ad.headline")).toBe("Racing");
  });

  it("a locked panel or a locked frame is not updated", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    setLocked(doc, [f.story], true, LOCAL);
    const targets = campaignTargets(doc, getLivePanel(doc, f.panelId)!);
    expect(updateLabel(targets)).toBe("Update 1 ad");
    expect(chipLabel(targets)).toBe("2 ads · 1 ad locked");
    setLocked(doc, [f.panelId], true, LOCAL);
    expect(await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId))).toEqual({ ok: false, reason: "The panel is locked." });
    expect(campaignIntents["campaign.setBrief"]({ headline: "x" }, ctx(doc, f.panelId))).toEqual({ ok: false, reason: "The panel is locked." });
  });
});

describe("campaign update is all or nothing (review 2z B3, B4)", () => {
  const records = () => calls.filter((c) => c.url === "/api/makes/ad-specs");
  const composeBodies = () => calls.filter((c) => c.url.endsWith("/brand-kit")).map((c) => c.body as { persist?: boolean });

  it("plans without storing, then stores every ad's spec in one call before the canvas write", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    const n = composeBodies().length;
    campaignIntents["campaign.setBrief"]({ headline: "Stored once" }, ctx(doc, f.panelId));
    await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    expect(composeBodies().slice(n).map((b) => b.persist)).toEqual([false, false]);
    expect(records()).toHaveLength(1);
    const items = (records()[0]!.body as { items: { makeId: string; spec: { headline: string } }[] }).items;
    expect(items.map((i) => i.makeId).sort()).toEqual([getFrame(doc, f.square)!.makeId, getFrame(doc, f.story)!.makeId].sort());
    expect(items.every((i) => i.spec.headline === "Stored once")).toBe(true);
  });

  it("one failed plan stores no record for the ads that did plan", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    const storyMake = getFrame(doc, f.story)!.makeId!;
    vi.unstubAllGlobals();
    calls = mockMakes({ failFor: (id) => (id === storyMake ? 500 : null) });
    campaignIntents["campaign.setBrief"]({ headline: "Never lands" }, ctx(doc, f.panelId));
    expect(await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId))).toMatchObject({ ok: false });
    expect(composeBodies().every((b) => b.persist === false)).toBe(true);
    expect(records()).toHaveLength(0);
  });

  it("a failed store leaves the canvas as it was", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    vi.unstubAllGlobals();
    calls = mockMakes({ failCommit: 500 });
    campaignIntents["campaign.setBrief"]({ headline: "Not stored" }, ctx(doc, f.panelId));
    const before = JSON.stringify([frameChildren(doc, f.square), frameChildren(doc, f.story)]);
    expect(await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId))).toEqual({ ok: false, reason: "The ads could not be saved: store failed. Nothing changed." });
    expect(JSON.stringify([frameChildren(doc, f.square), frameChildren(doc, f.story)])).toBe(before);
    expect(stateOf(doc, f.panelId).appliedHeadline).toBeNull();
  });

  it("a frame deleted while the specs are stored: the status names the ad saved but not drawn (review 2z N1)", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    vi.unstubAllGlobals();
    calls = mockMakes({ onCommit: () => remove(doc, [f.story], LOCAL) });
    campaignIntents["campaign.setBrief"]({ headline: "Half drawn" }, ctx(doc, f.panelId));
    const r = await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    expect(records()).toHaveLength(1);
    expect(r).toEqual({ ok: true, status: "Updated 1 ad. Cmd+Z undoes the canvas; the saved ads keep the new brief. The new brief was saved for Story, but the canvas changed before it was drawn. Press Update again." });
    expect(textOf(doc, f.square, "ad.headline")).toBe("Half drawn");
  });

  it("a panel locked while the specs are stored never says Nothing changed (review 2z N1)", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    vi.unstubAllGlobals();
    calls = mockMakes({ onCommit: () => setLocked(doc, [f.panelId], true, LOCAL) });
    campaignIntents["campaign.setBrief"]({ headline: "Not drawn" }, ctx(doc, f.panelId));
    const r = await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    expect(records()).toHaveLength(1);
    expect(r).toEqual({ ok: false, reason: "The panel is locked. The new brief was saved for Square, Story, but the canvas changed before they were drawn. Press Update again." });
    expect((r as { reason: string }).reason).not.toMatch(/Nothing changed/);
    expect(textOf(doc, f.square, "ad.headline")).toBe("Old light");
  });

  it("a target near its layer limit refuses the whole Update before any ad or record changes", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    // Fill the second ad (story) so its new plan cannot fit; the first (square) would fit. Its unlocked ad layers are
    // gone (the person deleted them), so the plan adds layers to a frame already at the limit.
    remove(doc, frameChildren(doc, f.story).filter((n) => n.name.startsWith("ad.") && !n.locked).map((n) => n.id), LOCAL);
    for (let i = frameChildren(doc, f.story).length; i < 400; i++) addText(doc, { frameId: f.story, width: 10, height: 10, text: `n${i}`, name: `mine.${i}` }, LOCAL);
    campaignIntents["campaign.setBrief"]({ headline: "Too full" }, ctx(doc, f.panelId));
    const before = JSON.stringify([frameChildren(doc, f.square), frameChildren(doc, f.story), getLivePanel(doc, f.panelId)!.state]);
    const r = await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    expect(r).toMatchObject({ ok: false });
    expect((r as { reason: string }).reason).toMatch(/^Story could not update: the frame would hold \d+ layers; the most is 400\. Nothing changed\.$/);
    expect(JSON.stringify([frameChildren(doc, f.square), frameChildren(doc, f.story), getLivePanel(doc, f.panelId)!.state])).toBe(before);
    expect(textOf(doc, f.square, "ad.headline")).toBe("Old light");
    expect(records()).toHaveLength(0);
  });
});

describe("hand edits", () => {
  it("warns per frame for an unlocked ad text edited after an Update, never before the first one", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    const head = frameChildren(doc, f.story).find((n) => n.name === "ad.headline")!;
    setText(doc, head.id, "My own words", LOCAL);
    const targets = () => campaignTargets(doc, getLivePanel(doc, f.panelId)!);
    expect(handEdits(doc, stateOf(doc, f.panelId), targets())).toEqual([]);
    await campaignIntents["campaign.update"]({}, ctx(doc, f.panelId));
    const head2 = frameChildren(doc, f.story).find((n) => n.name === "ad.headline")!;
    const sub = frameChildren(doc, f.story).find((n) => n.name === "ad.subline")!;
    setText(doc, head2.id, "My own words", LOCAL);
    expect(handEdits(doc, stateOf(doc, f.panelId), targets()).map((h) => h.message)).toEqual(["Story: headline edited by hand. Lock it to keep it."]);
    setText(doc, sub.id, "Mine too", LOCAL);
    expect(handEdits(doc, stateOf(doc, f.panelId), targets()).map((h) => h.message)).toEqual(["Story: headline and subline edited by hand. Lock them to keep them."]);
    setLocked(doc, [head2.id, sub.id], true, LOCAL);
    expect(handEdits(doc, stateOf(doc, f.panelId), targets())).toEqual([]);
  });
});

describe("intent guards", () => {
  it("refuses an empty headline, a pick that is not on the canvas, an unknown style and a chip past the targets", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    const c = ctx(doc, f.panelId);
    const before = JSON.stringify(getLivePanel(doc, f.panelId)!.state);
    expect(campaignIntents["campaign.setBrief"]({ headline: "  " }, c)).toEqual({ ok: false, reason: "Write a headline." });
    expect(campaignIntents["campaign.setPicks"]({ backgroundItemId: "fx-logo" }, c)).toEqual({ ok: false, reason: "Pick that item on the canvas first." });
    expect(campaignIntents["campaign.setStyle"]({ colors: "kit:nope" }, c)).toEqual({ ok: false, reason: "That colour source is not on this canvas." });
    expect(campaignIntents["campaign.setStyle"]({ fontItemId: "font-x" }, c)).toEqual({ ok: false, reason: "That font is not in the library." });
    expect(campaignIntents["campaign.setTemplate"]({ index: 3, template: "split" }, c)).toEqual({ ok: false, reason: "That ad is not in this campaign." });
    expect(campaignIntents["campaign.setTemplate"]({ index: 0, template: "bogus" }, c)).toEqual({ ok: false, reason: "That layout is not available here." });
    expect(JSON.stringify(getLivePanel(doc, f.panelId)!.state)).toBe(before);
    expect(campaignIntents["campaign.setStyle"]({ colors: "item:fx-photo", fontItemId: "auto" }, c)).toMatchObject({ ok: true });
  });

  it("focus selects a present frame and does nothing for a deleted one", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    const focusNodes = vi.fn();
    expect(campaignIntents["campaign.focus"]({ index: 1 }, ctx(doc, f.panelId, { focusNodes }))).toEqual({ ok: true, status: "" });
    expect(focusNodes).toHaveBeenCalledWith([f.story]);
    remove(doc, [f.story], LOCAL);
    expect(campaignIntents["campaign.focus"]({ index: 1 }, ctx(doc, f.panelId, { focusNodes }))).toEqual({ ok: false, reason: "That ad was deleted." });
    expect(focusNodes).toHaveBeenCalledTimes(1);
  });

  it("state written by a peer with a bad key falls back per key", async () => {
    const doc = createCanvasDoc();
    const f = await campaignFixture(doc);
    setLivePanelState(doc, f.panelId, { templates: ["split", "auto"], headline: 42 as unknown as string }, LOCAL);
    const s = stateOf(doc, f.panelId);
    expect(s.templates).toEqual(["split", "auto"]);
    expect(s.headline).toBe("Old light");
  });
});
