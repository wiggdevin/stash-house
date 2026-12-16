/** Audit 2026-12-15: a focused but unedited brief field never writes its stale text over a peer's edit on blur. */
import { LOCAL, createCanvasDoc, getLivePanel, setLivePanelState } from "@stash/doc";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readCampaignBrief, readCampaignState } from "@/genui/lib/campaign/source";
import { CampaignLivePanel } from "@/maker/campaign/CampaignLivePanel";
import { addPick, clearPicks } from "@/maker/picks";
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

it("keeps a peer's headline when a focused, unedited field blurs", async () => {
  const doc = createCanvasDoc();
  const f = await campaignFixture(doc);
  render(<CampaignLivePanel doc={doc} canvasId={CANVAS} panel={{ id: f.panelId }} focusNodes={vi.fn()} fonts={[]} />);
  await waitFor(() => expect(screen.getByTestId("campaign-panel")).toBeTruthy());
  const input = screen.getByTestId("campaign-headline") as HTMLInputElement;
  fireEvent.focus(input);
  // A peer changes the headline while this field has focus and no typing.
  act(() => void setLivePanelState(doc, f.panelId, { headline: "Peer light" }, LOCAL));
  fireEvent.blur(input);
  const p = getLivePanel(doc, f.panelId)!;
  expect(readCampaignState(p.state, readCampaignBrief(p.source)!).headline).toBe("Peer light");
  await waitFor(() => expect(input.value).toBe("Peer light"));
});
