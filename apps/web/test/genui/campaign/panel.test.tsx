import { LOCAL, createCanvasDoc, frameChildren, getLivePanel, remove, setLivePanelState, setLocked, setText } from "@stash/doc";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chipMotion, statusMotion } from "@/genui/lib/campaign/library";
import { readCampaignBrief, readCampaignState } from "@/genui/lib/campaign/source";
import { readAd } from "@/maker/brand/read";
import { CampaignLivePanel, currentStatus } from "@/maker/campaign/CampaignLivePanel";
import { addPick, clearPicks } from "@/maker/picks";
import { CANVAS, campaignFixture, mockMakes, textOf } from "../../maker/campaign/helpers";

beforeEach(() => { mockMakes(); addPick(CANVAS, { itemId: "fx-photo", role: "background" }); });
afterEach(() => { cleanup(); clearPicks(CANVAS); vi.unstubAllGlobals(); });

async function mount() {
  const doc = createCanvasDoc(), f = await campaignFixture(doc), focusNodes = vi.fn();
  render(<CampaignLivePanel doc={doc} canvasId={CANVAS} panel={{ id: f.panelId }} focusNodes={focusNodes} fonts={[]} />);
  await waitFor(() => expect(screen.getByTestId("campaign-panel")).toBeTruthy());
  return { doc, f, focusNodes };
}
const btn = (id: string) => screen.getByTestId(id) as HTMLButtonElement;
const status = () => screen.queryByTestId("campaign-status")?.textContent ?? null;
const stateOf = (doc: ReturnType<typeof createCanvasDoc>, id: string) => { const p = getLivePanel(doc, id)!; return readCampaignState(p.state, readCampaignBrief(p.source)!); };

describe("CampaignBrief panel", () => {
  it("shows brief, chevrons, 44px targets, focuses frame, and updates ads in one undo step", async () => {
    const { doc, f, focusNodes } = await mount();
    expect(screen.getByTestId("genui-made-by").textContent).toBe("Campaign · Spring drop");
    expect(screen.getByTestId("campaign-chip").textContent).toBe("2 ads");
    expect(btn("campaign-update").textContent).toBe("Update 2 ads");
    expect(screen.getByTestId("campaign-background-chevron")).toBeTruthy();
    for (const el of document.querySelectorAll('[data-testid="campaign-panel"] select')) expect(el.parentElement?.parentElement?.querySelector("svg")).toBeTruthy();
    for (const id of ["campaign-update", "campaign-headline", "campaign-background", "campaign-template-0-split", "campaign-colours", "campaign-font"]) expect(screen.getByTestId(id).className).toContain("max-sm:min-h-11");
    expect(screen.getByTestId("campaign-frame-chip-0").className).toContain("min-h-row");
    expect(screen.getByTestId("campaign-template-0-split").className).toContain("ui-control");
    fireEvent.click(btn("campaign-frame-chip-1")); expect(focusNodes).toHaveBeenCalledExactlyOnceWith([f.story]);

    const lockedCta = JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.ctaId));
    const input = screen.getByTestId("campaign-headline");
    fireEvent.focus(input); fireEvent.change(input, { target: { value: "New light" } }); fireEvent.blur(input);
    expect(stateOf(doc, f.panelId).headline).toBe("New light");
    f.undo.stopCapturing();
    const upd = btn("campaign-update"); upd.focus(); fireEvent.click(upd);
    expect([upd.getAttribute("aria-busy"), upd.disabled, document.activeElement === upd]).toEqual(["true", false, true]);
    fireEvent.click(upd);
    await waitFor(() => expect(status()).toBe("Updated 2 ads. 1 locked node kept. Cmd+Z undoes the canvas; the saved ads keep the new brief."));
    expect([textOf(doc, f.square, "ad.headline"), textOf(doc, f.story, "ad.headline"), textOf(doc, f.story, "My note")]).toEqual(["New light", "New light", "Hand note"]);
    expect(JSON.stringify(frameChildren(doc, f.story).find((n) => n.id === f.ctaId))).toBe(lockedCta);
    act(() => void f.undo.undo());
    expect(textOf(doc, f.square, "ad.headline")).toBe("Old light"); expect(status()).toBeNull();
  });

  it("refuses empty headline, keeps peer edit on unedited blur, and omits Cmd+Z on touch", async () => {
    const { doc, f } = await mount(), input = screen.getByTestId("campaign-headline") as HTMLInputElement;
    fireEvent.focus(input); fireEvent.change(input, { target: { value: "  " } });
    expect(screen.getByText("Write a headline.")).toBeTruthy(); expect(input.getAttribute("aria-invalid")).toBe("true");
    fireEvent.blur(input); expect(stateOf(doc, f.panelId).headline).toBe("Old light");
    cleanup();

    const m2 = await mount(), input2 = screen.getByTestId("campaign-headline") as HTMLInputElement;
    fireEvent.focus(input2); act(() => void setLivePanelState(m2.doc, m2.f.panelId, { headline: "Peer light" }, LOCAL)); fireEvent.blur(input2);
    expect(stateOf(m2.doc, m2.f.panelId).headline).toBe("Peer light");
    await waitFor(() => expect(input2.value).toBe("Peer light"));
    cleanup();

    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(pointer: coarse)", media: q, addEventListener() {}, removeEventListener() {} }));
    await mount(); fireEvent.click(btn("campaign-update"));
    await waitFor(() => expect(status()).toBe("Updated 2 ads. 1 locked node kept. The saved ads keep the new brief."));
  });

  it("switches template chip, warns on hand-edits until locked, and handles deleted/locked states", async () => {
    const { doc, f } = await mount();
    expect(readAd(doc, f.square)?.templateId).toBe("overlay");
    fireEvent.click(btn("campaign-template-0-split"));
    expect(stateOf(doc, f.panelId).templates).toEqual(["split", "auto"]);
    await waitFor(() => expect(screen.getAllByTestId("campaign-chip-fill")).toHaveLength(2));
    fireEvent.click(btn("campaign-update"));
    await waitFor(() => expect(status()).toContain("Updated 2 ads"));
    expect(readAd(doc, f.square)?.templateId).toBe("split");

    const headline = frameChildren(doc, f.story).find((n) => n.name === "ad.headline")!;
    act(() => setText(doc, headline.id, "My own words", LOCAL));
    expect(screen.getByTestId("campaign-warnings").textContent).toBe("Story: headline edited by hand. Lock it to keep it.");
    act(() => setLocked(doc, [headline.id], true, LOCAL)); expect(screen.queryByTestId("campaign-warnings")).toBeNull();

    act(() => remove(doc, [f.story], LOCAL));
    expect([status(), btn("campaign-update").textContent, screen.getByTestId("campaign-chip").textContent, btn("campaign-frame-chip-1").disabled]).toEqual([null, "Update 1 ad", "1 ad · 1 ad is gone", true]);
    expect(screen.getByTestId("campaign-format-1").textContent).toContain("Deleted");

    act(() => setLocked(doc, [f.panelId], true, LOCAL));
    expect(status()).toBe("The panel is locked. Unlock it to edit the campaign.");
    for (const id of ["campaign-update", "campaign-headline", "campaign-background", "campaign-template-0-split", "campaign-colours"]) expect(btn(id).disabled).toBe(true);
    act(() => setLocked(doc, [f.panelId], false, LOCAL));
    act(() => remove(doc, [f.square], LOCAL));
    expect(btn("campaign-update").disabled).toBe(true); expect(status()).toBe("Every ad in this campaign was deleted.");
  });

  it("currentStatus and reduced-motion variants", () => {
    const s = { tone: "ok" as const, text: "Updated 2 ads.", seq: 1, at: 4 };
    expect([currentStatus(s, 4), currentStatus(s, 5), currentStatus(null, 4)]).toEqual([{ tone: "ok", text: "Updated 2 ads.", seq: 1 }, null, null]);
    expect(chipMotion(true).initial).toEqual({ opacity: 0 }); expect(chipMotion(false).initial).toMatchObject({ scale: 0.86 });
    expect(statusMotion(true).initial).toEqual({ opacity: 0 }); expect(statusMotion(false).initial).toMatchObject({ y: 4 });
  });
});
