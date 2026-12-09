/**
 * WARN 12 (2Y): the campaign status line clears once the doc changes under it (undo, a deleted ad), a touch screen
 * gets no Cmd+Z wording, and the selects show a chevron.
 */
import { createCanvasDoc, LOCAL, remove } from "@stash/doc";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignLivePanel, currentStatus } from "@/maker/campaign/CampaignLivePanel";
import { clearPicks, addPick } from "@/maker/picks";
import { CANVAS, campaignFixture, mockMakes } from "../../maker/campaign/helpers";

beforeEach(() => {
  mockMakes();
  addPick(CANVAS, { itemId: "fx-photo", role: "background" });
});
afterEach(() => {
  cleanup();
  clearPicks(CANVAS);
  vi.unstubAllGlobals();
});

async function mount() {
  const doc = createCanvasDoc();
  const f = await campaignFixture(doc);
  render(<CampaignLivePanel doc={doc} canvasId={CANVAS} panel={{ id: f.panelId }} fonts={[]} />);
  await waitFor(() => expect(screen.getByTestId("campaign-panel")).toBeTruthy());
  return { doc, f };
}
const update = () => fireEvent.click(screen.getByTestId("campaign-update"));
const status = () => screen.queryByTestId("campaign-status")?.textContent ?? null;

describe("currentStatus", () => {
  it("keeps a status only while the doc is at the version it was said at", () => {
    const s = { tone: "ok" as const, text: "Updated 2 ads.", seq: 1, at: 4 };
    expect(currentStatus(s, 4)).toEqual({ tone: "ok", text: "Updated 2 ads.", seq: 1 });
    expect(currentStatus(s, 5)).toBeNull();
    expect(currentStatus(null, 4)).toBeNull();
  });
});

describe("campaign status (2Y)", () => {
  it("clears the Updated line after an undo", async () => {
    const { f } = await mount();
    f.undo.stopCapturing();
    update();
    await waitFor(() => expect(status()).toMatch(/^Updated 2 ads\./));
    act(() => void f.undo.undo());
    expect(status()).toBeNull();
  });

  it("clears the Updated line when an ad is deleted", async () => {
    const { doc, f } = await mount();
    update();
    await waitFor(() => expect(status()).toMatch(/^Updated 2 ads\./));
    act(() => remove(doc, [f.story], LOCAL));
    expect(status()).toBeNull();
  });

  it("does not name Cmd+Z on a touch screen", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(pointer: coarse)", media: q, addEventListener() {}, removeEventListener() {} }));
    await mount();
    update();
    await waitFor(() => expect(status()).toBe("Updated 2 ads. 1 locked node kept. The saved ads keep the new brief."));
  });

  it("draws a chevron on each select", async () => {
    await mount();
    expect(screen.getByTestId("campaign-background-chevron")).toBeTruthy();
    for (const el of document.querySelectorAll('[data-testid="campaign-panel"] select')) expect(el.parentElement?.querySelector("svg")).toBeTruthy();
  });
});
