/**
 * The pinned campaign panel (slice 2C) on a real canvas doc: the brief, the per-format chips, the Update button that
 * counts present ads, the hand-edit warning, locked and gone states, 44px targets and the reduced-motion variants.
 */
import { LOCAL, createCanvasDoc, frameChildren, getLivePanel, remove, setLocked, setText } from "@stash/doc";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chipMotion, statusMotion } from "@/genui/lib/campaign/library";
import { readCampaignBrief, readCampaignState } from "@/genui/lib/campaign/source";
import { readAd } from "@/maker/brand/read";
import { CampaignLivePanel } from "@/maker/campaign/CampaignLivePanel";
import { addPick, clearPicks } from "@/maker/picks";
import { CANVAS, campaignFixture, mockMakes, textOf } from "../../maker/campaign/helpers";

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
  const focusNodes = vi.fn();
  render(<CampaignLivePanel doc={doc} canvasId={CANVAS} panel={{ id: f.panelId }} focusNodes={focusNodes} fonts={[]} />);
  await waitFor(() => expect(screen.getByTestId("campaign-panel")).toBeTruthy());
  return { doc, f, focusNodes };
}
const btn = (id: string) => screen.getByTestId(id) as HTMLButtonElement;
const stateOf = (doc: ReturnType<typeof createCanvasDoc>, id: string) => {
  const p = getLivePanel(doc, id)!;
  return readCampaignState(p.state, readCampaignBrief(p.source)!);
};

describe("CampaignBrief panel", () => {
  it("shows the brief, one row per ad and an Update button that counts them", async () => {
    await mount();
    expect(screen.getByTestId("genui-made-by").textContent).toBe("Campaign · Spring drop");
    expect(screen.getByTestId("campaign-chip").textContent).toBe("2 ads");
    expect(btn("campaign-update").textContent).toBe("Update 2 ads");
    expect(screen.getByTestId("campaign-frame-chip-0").textContent).toBe("Square");
    expect(screen.getByTestId("campaign-frame-chip-1").textContent).toBe("Story");
    expect(screen.getByTestId("campaign-template-0-auto").getAttribute("aria-checked")).toBe("true");
    expect((screen.getByTestId("campaign-headline") as HTMLInputElement).value).toBe("Old light");
    expect((screen.getByTestId("campaign-background") as HTMLSelectElement).value).toBe("fx-photo");
    expect(screen.queryByTestId("campaign-warnings")).toBeNull();
  });

  it("saves the headline on blur and updates both ads in place in one undo step", async () => {
    const { doc, f } = await mount();
    const lockedCta = JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.ctaId));
    const input = screen.getByTestId("campaign-headline");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "New light" } });
    fireEvent.blur(input);
    expect(stateOf(doc, f.panelId).headline).toBe("New light");
    f.undo.stopCapturing();
    fireEvent.click(btn("campaign-update"));
    await waitFor(() => expect(screen.getByTestId("campaign-status").textContent).toBe("Updated 2 ads. 1 locked node kept. Cmd+Z undoes the canvas; the saved ads keep the new brief."));
    expect(textOf(doc, f.square, "ad.headline")).toBe("New light");
    expect(textOf(doc, f.story, "ad.headline")).toBe("New light");
    expect(JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.ctaId))).toBe(lockedCta);
    expect(textOf(doc, f.story, "My note")).toBe("Hand note");
    act(() => void f.undo.undo());
    expect(textOf(doc, f.square, "ad.headline")).toBe("Old light");
    expect(textOf(doc, f.story, "ad.headline")).toBe("Old light");
  });

  it("keeps Update focusable while it runs, so Cmd+Z still reaches the canvas, and ignores a second click", async () => {
    await mount();
    const b = btn("campaign-update");
    b.focus();
    fireEvent.click(b);
    expect(b.getAttribute("aria-busy")).toBe("true");
    expect(b.disabled).toBe(false);
    expect(document.activeElement).toBe(b);
    fireEvent.click(b);
    await waitFor(() => expect(screen.getByTestId("campaign-status").textContent).toContain("Updated 2 ads"));
    expect(b.getAttribute("aria-busy")).toBeNull();
  });

  it("refuses an empty headline inline and writes nothing", async () => {
    const { doc, f } = await mount();
    const input = screen.getByTestId("campaign-headline");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "  " } });
    expect(screen.getByText("Write a headline.")).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    fireEvent.blur(input);
    expect(stateOf(doc, f.panelId).headline).toBe("Old light");
  });

  it("counts only present ads after one is deleted and marks its row", async () => {
    const { doc, f } = await mount();
    act(() => remove(doc, [f.story], LOCAL));
    expect(btn("campaign-update").textContent).toBe("Update 1 ad");
    expect(screen.getByTestId("campaign-chip").textContent).toBe("1 ad · 1 ad is gone");
    expect(btn("campaign-frame-chip-1").disabled).toBe(true);
    expect(btn("campaign-template-1-split").disabled).toBe(true);
    expect(screen.getByTestId("campaign-format-1").textContent).toContain("Deleted");
  });

  it("sets one format's layout from its chip and Update applies it", async () => {
    const { doc, f } = await mount();
    expect(readAd(doc, f.square)?.templateId).toBe("overlay");
    fireEvent.click(btn("campaign-template-0-split"));
    expect(stateOf(doc, f.panelId).templates).toEqual(["split", "auto"]);
    expect(btn("campaign-template-0-split").getAttribute("aria-checked")).toBe("true");
    // The old fill fades out, then one fill per row remains.
    await waitFor(() => expect(screen.getAllByTestId("campaign-chip-fill")).toHaveLength(2));
    expect(btn("campaign-template-0-auto").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(btn("campaign-update"));
    await waitFor(() => expect(screen.getByTestId("campaign-status").textContent).toContain("Updated 2 ads"));
    expect(readAd(doc, f.square)?.templateId).toBe("split");
  });

  it("warns about a hand-edited field after an update, and not once it is locked", async () => {
    const { doc, f } = await mount();
    fireEvent.click(btn("campaign-update"));
    await waitFor(() => expect(screen.getByTestId("campaign-status").textContent).toContain("Updated 2 ads"));
    const headline = frameChildren(doc, f.story).find((n) => n.name === "ad.headline")!;
    act(() => setText(doc, headline.id, "My own words", LOCAL));
    expect(screen.getByTestId("campaign-warnings").textContent).toBe("Story: headline edited by hand. Lock it to keep it.");
    act(() => setLocked(doc, [headline.id], true, LOCAL));
    expect(screen.queryByTestId("campaign-warnings")).toBeNull();
  });

  it("focuses a format's frame from its chip", async () => {
    const { f, focusNodes } = await mount();
    fireEvent.click(btn("campaign-frame-chip-1"));
    expect(focusNodes).toHaveBeenCalledExactlyOnceWith([f.story]);
  });

  it("disables every control on a locked panel and says why", async () => {
    const { doc, f } = await mount();
    act(() => setLocked(doc, [f.panelId], true, LOCAL));
    expect(screen.getByTestId("campaign-status").textContent).toBe("The panel is locked. Unlock it to edit the campaign.");
    for (const id of ["campaign-update", "campaign-headline", "campaign-background", "campaign-template-0-split", "campaign-colours"]) expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says so when every ad is gone", async () => {
    const { doc, f } = await mount();
    act(() => remove(doc, [f.square, f.story], LOCAL));
    expect(btn("campaign-update").disabled).toBe(true);
    expect(btn("campaign-update").textContent).toBe("Update 0 ads");
    expect(screen.getByTestId("campaign-status").textContent).toBe("Every ad in this campaign was deleted.");
  });

  it("keeps 44px targets at phone widths", async () => {
    await mount();
    for (const id of ["campaign-update", "campaign-headline", "campaign-background", "campaign-frame-chip-0", "campaign-template-0-split", "campaign-colours", "campaign-font"]) {
      expect(screen.getByTestId(id).className).toContain("max-sm:min-h-11");
    }
    expect(screen.getByTestId("campaign-template-0-split").className).toContain("max-sm:min-w-11");
  });

  it("uses opacity only under reduced motion", () => {
    expect(chipMotion(true).initial).toEqual({ opacity: 0 });
    expect(chipMotion(false).initial).toMatchObject({ scale: 0.86 });
    expect(statusMotion(true).initial).toEqual({ opacity: 0 });
    expect(statusMotion(false).initial).toMatchObject({ y: 4 });
  });
});
