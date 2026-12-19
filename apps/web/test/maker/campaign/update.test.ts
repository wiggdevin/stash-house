import { LOCAL, addText, createCanvasDoc, createFrame, frameChildren, getFrame, getLivePanel, remove, setLivePanelState, setLocked, setText, snapshot } from "@stash/doc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaignBriefSource, readCampaignBrief, readCampaignState } from "@/genui/lib/campaign/source";
import { readAd } from "@/maker/brand/read";
import { planAd, type AdInputs } from "@/maker/brand/use-ad";
import { campaignIntents as I, type CampaignCtx } from "@/maker/campaign/intents";
import { pinCampaignBrief } from "@/maker/campaign/pin";
import { campaignTargets, chipLabel, handEdits, updateLabel } from "@/maker/campaign/targets";
import { templateFor } from "@/maker/campaign/update";
import { mockFetch } from "../brand/helpers";
import { CANVAS, baseInputs, campaignFixture, composedFrame, mockMakes, textOf } from "./helpers";

let calls: ReturnType<typeof mockMakes>;
beforeEach(() => { calls = mockMakes(); });
afterEach(() => vi.unstubAllGlobals());

const ctx = (doc: ReturnType<typeof createCanvasDoc>, panelId: string, extra: Partial<CampaignCtx> = {}): CampaignCtx => ({
  doc, canvasId: CANVAS, panelId, picks: [{ itemId: "fx-photo", role: "background" }], fonts: [], ...extra,
});
const stateOf = (doc: ReturnType<typeof createCanvasDoc>, id: string) => { const p = getLivePanel(doc, id)!; return readCampaignState(p.state, readCampaignBrief(p.source)!); };
const records = () => calls.filter((c) => c.url === "/api/makes/ad-specs");
const composeBodies = () => calls.filter((c) => c.url.endsWith("/brand-kit")).map((c) => c.body as { persist?: boolean });
async function fixtureWith(opts: Parameters<typeof mockMakes>[0]) {
  vi.unstubAllGlobals(); calls = mockMakes();
  const doc = createCanvasDoc(), f = await campaignFixture(doc);
  vi.unstubAllGlobals(); calls = mockMakes(opts);
  return { doc, f };
}

describe("planAd & pinCampaignBrief", () => {
  const inputs: AdInputs = { headline: "Quiet light", subline: "", cta: "Shop", templateId: null, backgroundItemId: "fx-photo", componentItemIds: [], colors: "auto", fontItemId: "auto" };

  it("plans without mutating doc, respects known-failed make, and validates inputs", async () => {
    const doc = createCanvasDoc(), id = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL), before = JSON.stringify(snapshot(doc));
    const p = await planAd(doc, "c1", { id }, inputs, []);
    expect(p).toMatchObject({ newMake: true, templateId: "overlay" });
    expect(p.plan.find((n) => n.slot === "ad.headline")).toMatchObject({ type: "text", text: "Quiet light" });
    expect(JSON.stringify(snapshot(doc))).toBe(before);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/makes", `POST /api/makes/${p.makeId}/brand-kit`]);

    vi.unstubAllGlobals();
    const fCalls = mockFetch(), sId = createFrame(doc, { makeType: "ad", presetId: "ad-story", x: 0, y: 0 }, LOCAL);
    expect(await planAd(doc, "c1", { id: sId }, { ...inputs, templateId: "split" }, [], { make: { makeId: null, reason: "no makes" } })).toMatchObject({ makeId: null, newMake: false, templateId: "split" });
    await expect(planAd(doc, "c1", { id }, { ...inputs, headline: "  " }, [])).rejects.toThrow("Write a headline first.");
    await expect(planAd(doc, "c1", { id: "nope" }, inputs, [])).rejects.toThrow("The frame is gone.");
    expect(fCalls.some((c) => c.url === "/api/makes")).toBe(false);
  });

  it("pins beside targets with held background, honors caller state, and rejects non-ad frames", async () => {
    const doc = createCanvasDoc(), square = await composedFrame(doc, "ad-square", 0, baseInputs("Old light", "overlay")), story = await composedFrame(doc, "ad-story", 1400, baseInputs("Old light"));
    const brief = (frameIds: string[]) => campaignBriefSource({ name: "Spring drop", frameIds, headline: "Old light", subline: "", cta: "" });
    const r = pinCampaignBrief(doc, brief([square, story]));
    const panel = getLivePanel(doc, (r as { id: string }).id)!;
    expect([r.ok, panel.targetIds]).toEqual([true, [square, story]]);
    expect(stateOf(doc, panel.id)).toMatchObject({ backgroundItemId: "fx-photo", formats: ["ad-square", "ad-story"], templates: ["auto", "auto"], appliedHeadline: null });
    expect(panel.left - panel.width / 2).toBeGreaterThanOrEqual(getFrame(doc, story)!.left + getFrame(doc, story)!.width / 2 + 40);
    expect(stateOf(doc, (pinCampaignBrief(doc, brief([square]), { state: { backgroundItemId: null } }) as { id: string }).id).backgroundItemId).toBeNull();
    const plain = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    expect(pinCampaignBrief(doc, brief([plain]))).toEqual({ ok: false, message: "Ad 1 of this campaign is not on this canvas." });
  });
});

describe("campaign update & intents", () => {
  it("recomposes in place in one undo step, keeps locked/hand nodes, and persists specs in one batch", async () => {
    const doc = createCanvasDoc(), f = await campaignFixture(doc);
    const lockedCta = JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.ctaId));
    const note = JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.note));
    expect(updateLabel(campaignTargets(doc, getLivePanel(doc, f.panelId)!))).toBe("Update 2 ads");

    const n = composeBodies().length;
    expect(I["campaign.setBrief"]({ headline: "New light" }, ctx(doc, f.panelId))).toEqual({ ok: true, status: "Brief saved" });
    f.undo.stopCapturing();
    expect(await I["campaign.update"]({}, ctx(doc, f.panelId))).toEqual({ ok: true, status: "Updated 2 ads. 1 locked node kept. Cmd+Z undoes the canvas; the saved ads keep the new brief." });
    expect([textOf(doc, f.square, "ad.headline"), textOf(doc, f.story, "ad.headline")]).toEqual(["New light", "New light"]);
    expect(JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.ctaId))).toBe(lockedCta);
    expect(JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.note))).toBe(note);
    expect(composeBodies().slice(n).map((b) => b.persist)).toEqual([false, false]);
    expect([records().length, calls.filter((c) => c.url === "/api/makes").length]).toEqual([1, 2]);

    f.undo.undo();
    expect([textOf(doc, f.square, "ad.headline"), textOf(doc, f.story, "ad.headline")]).toEqual(["Old light", "Old light"]);
    expect(stateOf(doc, f.panelId)).toMatchObject({ appliedHeadline: null, headline: "New light" });
  });

  it("handles deleted/locked frames, template chips, poster->background auto switching, and in-flight races", async () => {
    const doc = createCanvasDoc(), f = await campaignFixture(doc), c = ctx(doc, f.panelId);
    expect([templateFor(doc, f.square, "auto", { backgroundItemId: "fx-photo" }), templateFor(doc, f.square, "inset", { backgroundItemId: null })]).toEqual(["overlay", "inset"]);
    I["campaign.setTemplate"]({ index: 0, template: "poster" }, c);
    I["campaign.setPicks"]({ backgroundItemId: null }, c);
    await I["campaign.update"]({}, c);
    expect([readAd(doc, f.square).templateId, templateFor(doc, f.square, "auto", { backgroundItemId: "fx-photo" })]).toEqual(["poster", null]);
    I["campaign.setTemplate"]({ index: 0, template: "auto" }, c);
    I["campaign.setPicks"]({ backgroundItemId: "fx-photo" }, c);
    await I["campaign.update"]({}, c);
    expect((calls.filter((x) => x.url.endsWith("/brand-kit")).at(-2)!.body as Record<string, unknown>).templateId).toBeUndefined();
    expect(readAd(doc, f.square).templateId).not.toBe("poster");

    I["campaign.setTemplate"]({ index: 0, template: "split" }, c);
    await I["campaign.update"]({}, c);
    expect(readAd(doc, f.square).templateId).toBe("split");

    setLocked(doc, [f.story], true, LOCAL);
    expect(chipLabel(campaignTargets(doc, getLivePanel(doc, f.panelId)!))).toBe("2 ads · 1 ad locked");
    setLocked(doc, [f.panelId], true, LOCAL);
    expect(await I["campaign.update"]({}, c)).toEqual({ ok: false, reason: "The panel is locked." });
    setLocked(doc, [f.panelId, f.story], false, LOCAL);

    I["campaign.setBrief"]({ headline: "Racing" }, c);
    const pending = I["campaign.update"]({}, c);
    remove(doc, [f.story], LOCAL);
    expect(await pending).toMatchObject({ ok: true, status: "Updated 1 ad. Cmd+Z undoes the canvas; the saved ads keep the new brief." });
    expect([chipLabel(campaignTargets(doc, getLivePanel(doc, f.panelId)!)), textOf(doc, f.square, "ad.headline")]).toEqual(["1 ad · 1 ad is gone", "Racing"]);
  });

  it("is all-or-nothing on plan, layer-limit, commit failures, and reports stored-but-not-drawn races", async () => {
    const doc = createCanvasDoc(), f = await campaignFixture(doc);
    const snap = () => JSON.stringify([frameChildren(doc, f.square), frameChildren(doc, f.story)]);
    const storyMake = getFrame(doc, f.story)!.makeId!;
    vi.unstubAllGlobals(); calls = mockMakes({ failFor: (id) => (id === storyMake ? 500 : null) });
    I["campaign.setBrief"]({ headline: "Never" }, ctx(doc, f.panelId));
    const b1 = snap();
    expect(await I["campaign.update"]({}, ctx(doc, f.panelId))).toEqual({ ok: false, reason: "Story could not update: compose failed. Nothing changed." });
    expect([snap(), records().length]).toEqual([b1, 0]);

    vi.unstubAllGlobals(); calls = mockMakes({ failCommit: 500 });
    expect(await I["campaign.update"]({}, ctx(doc, f.panelId))).toEqual({ ok: false, reason: "The ads could not be saved: store failed. Nothing changed." });
    expect(snap()).toBe(b1);

    const { doc: doc2, f: f2 } = await fixtureWith({});
    remove(doc2, frameChildren(doc2, f2.story).filter((n) => n.name.startsWith("ad.") && !n.locked).map((n) => n.id), LOCAL);
    for (let i = frameChildren(doc2, f2.story).length; i < 400; i++) addText(doc2, { frameId: f2.story, width: 10, height: 10, text: `n${i}`, name: `mine.${i}` }, LOCAL);
    I["campaign.setBrief"]({ headline: "Too full" }, ctx(doc2, f2.panelId));
    expect((await I["campaign.update"]({}, ctx(doc2, f2.panelId)) as { reason: string }).reason).toMatch(/^Story could not update: the frame would hold \d+ layers; the most is 400\. Nothing changed\.$/);
    expect(records()).toHaveLength(0);

    let r3Doc!: ReturnType<typeof createCanvasDoc>, r3Story!: string;
    const r3 = await fixtureWith({ onCommit: () => remove(r3Doc, [r3Story], LOCAL) });
    r3Doc = r3.doc; r3Story = r3.f.story;
    I["campaign.setBrief"]({ headline: "Half" }, ctx(r3.doc, r3.f.panelId));
    expect(await I["campaign.update"]({}, ctx(r3.doc, r3.f.panelId))).toEqual({ ok: true, status: "Updated 1 ad. Cmd+Z undoes the canvas; the saved ads keep the new brief. The new brief was saved for Story, but the canvas changed before it was drawn. Press Update again." });

    let r4Doc!: ReturnType<typeof createCanvasDoc>, r4Panel!: string;
    const r4 = await fixtureWith({ onCommit: () => setLocked(r4Doc, [r4Panel], true, LOCAL) });
    r4Doc = r4.doc; r4Panel = r4.f.panelId;
    I["campaign.setBrief"]({ headline: "Locked" }, ctx(r4.doc, r4.f.panelId));
    expect(await I["campaign.update"]({}, ctx(r4.doc, r4.f.panelId))).toEqual({ ok: false, reason: "The panel is locked. The new brief was saved for Square, Story, but the canvas changed before they were drawn. Press Update again." });

    let r5Doc!: ReturnType<typeof createCanvasDoc>, r5Story!: string;
    const r5 = await fixtureWith({ onCommit: () => setLocked(r5Doc, [r5Story], false, LOCAL) });
    r5Doc = r5.doc; r5Story = r5.f.story;
    I["campaign.setBrief"]({ headline: "Only square" }, ctx(r5.doc, r5.f.panelId));
    const pending = I["campaign.update"]({}, ctx(r5.doc, r5.f.panelId));
    setLocked(r5.doc, [r5.f.story], true, LOCAL);
    await pending;
    expect(records().flatMap((c) => (c.body as { items: unknown[] }).items)).toHaveLength(1);
    expect([textOf(r5.doc, r5.f.square, "ad.headline"), textOf(r5.doc, r5.f.story, "ad.headline")]).toEqual(["Only square", "Old light"]);
  });

  it("tracks hand edits after update, guards invalid intents, focuses frames, and falls back bad peer state", async () => {
    const doc = createCanvasDoc(), f = await campaignFixture(doc), c = ctx(doc, f.panelId);
    const targets = () => campaignTargets(doc, getLivePanel(doc, f.panelId)!);
    setText(doc, frameChildren(doc, f.story).find((n) => n.name === "ad.headline")!.id, "My words", LOCAL);
    expect(handEdits(doc, stateOf(doc, f.panelId), targets())).toEqual([]);
    await I["campaign.update"]({}, c);
    const head2 = frameChildren(doc, f.story).find((n) => n.name === "ad.headline")!, sub = frameChildren(doc, f.story).find((n) => n.name === "ad.subline")!;
    setText(doc, head2.id, "My words", LOCAL);
    expect(handEdits(doc, stateOf(doc, f.panelId), targets()).map((h) => h.message)).toEqual(["Story: headline edited by hand. Lock it to keep it."]);
    setText(doc, sub.id, "Mine too", LOCAL);
    expect(handEdits(doc, stateOf(doc, f.panelId), targets()).map((h) => h.message)).toEqual(["Story: headline and subline edited by hand. Lock them to keep them."]);
    setLocked(doc, [head2.id, sub.id], true, LOCAL);
    expect(handEdits(doc, stateOf(doc, f.panelId), targets())).toEqual([]);

    for (const [name, payload, reason] of [
      ["campaign.setBrief", { headline: "  " }, "Write a headline."],
      ["campaign.setPicks", { backgroundItemId: "fx-logo" }, "Pick that item on the canvas first."],
      ["campaign.setStyle", { colors: "kit:nope" }, "That colour source is not on this canvas."],
      ["campaign.setStyle", { fontItemId: "font-x" }, "That font is not in the library."],
      ["campaign.setTemplate", { index: 3, template: "split" }, "That ad is not in this campaign."],
      ["campaign.setTemplate", { index: 0, template: "bogus" }, "That layout is not available here."],
    ] as const) expect(I[name](payload, c)).toEqual({ ok: false, reason });
    expect(I["campaign.setStyle"]({ colors: "item:fx-photo", fontItemId: "auto" }, c)).toMatchObject({ ok: true });

    const focusNodes = vi.fn();
    expect(I["campaign.focus"]({ index: 1 }, ctx(doc, f.panelId, { focusNodes }))).toEqual({ ok: true, status: "" });
    expect(focusNodes).toHaveBeenCalledWith([f.story]);
    remove(doc, [f.story], LOCAL);
    expect(I["campaign.focus"]({ index: 1 }, ctx(doc, f.panelId, { focusNodes }))).toEqual({ ok: false, reason: "That ad was deleted." });

    setLivePanelState(doc, f.panelId, { templates: ["split", "auto"], headline: 42 as unknown as string }, LOCAL);
    expect(stateOf(doc, f.panelId)).toMatchObject({ templates: ["split", "auto"], headline: "Old light" });
  });
});
