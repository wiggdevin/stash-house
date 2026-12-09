/** planAd (use-ad.ts): the ad plan for one frame, fetched but never written to the doc. */
import { LOCAL, createCanvasDoc, createFrame, getFrame, snapshot } from "@stash/doc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planAd, type AdInputs } from "@/maker/brand/use-ad";
import { mockFetch } from "../brand/helpers";
import { mockMakes } from "./helpers";

const inputs: AdInputs = { headline: "Quiet light", subline: "", cta: "Shop", templateId: null, backgroundItemId: "fx-photo", componentItemIds: [], colors: "auto", fontItemId: "auto" };

afterEach(() => vi.unstubAllGlobals());

describe("planAd", () => {
  it("creates a make for a frame with none, answers the route's plan, and leaves the doc as it was", async () => {
    const calls = mockMakes();
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    const before = JSON.stringify(snapshot(doc));
    const p = await planAd(doc, "c1", { id }, inputs, []);
    expect(p.makeId).toMatch(/^m_/);
    expect(p.newMake).toBe(true);
    expect(p.templateId).toBe("overlay");
    expect(p.plan.find((n) => n.slot === "ad.headline")).toMatchObject({ type: "text", text: "Quiet light" });
    expect(JSON.stringify(snapshot(doc))).toBe(before);
    expect(getFrame(doc, id)?.makeId ?? null).toBeNull();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/makes", `POST /api/makes/${p.makeId}/brand-kit`]);
  });

  it("uses the frame's make, and a known failed make is not retried (browser spec)", async () => {
    const calls = mockFetch();
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "ad", presetId: "ad-story", x: 0, y: 0 }, LOCAL);
    const p = await planAd(doc, "c1", { id }, { ...inputs, templateId: "split" }, [], { make: { makeId: null, reason: "no makes" } });
    expect(p).toMatchObject({ makeId: null, newMake: false, templateId: "split" });
    expect(calls.some((c) => c.url === "/api/makes")).toBe(false);
  });

  it("refuses an empty headline and a missing frame without a request", async () => {
    const calls = mockFetch();
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    await expect(planAd(doc, "c1", { id }, { ...inputs, headline: "  " }, [])).rejects.toThrow("Write a headline first.");
    await expect(planAd(doc, "c1", { id: "nope" }, inputs, [])).rejects.toThrow("The frame is gone.");
    expect(calls).toHaveLength(0);
  });
});
