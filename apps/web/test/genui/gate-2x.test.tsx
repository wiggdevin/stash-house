/**
 * Slice 2x: one gate for chat, ad and direction panels; the chat block routes by it and offers "Pin to canvas";
 * a pinned panel draws the same libraries and its Apply names the bound frame.
 */
import { createCanvasDoc, createFrame, getLivePanel, LOCAL, pinLivePanel } from "@stash/doc";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeneratedBlock } from "@/genui/GeneratedBlock";
import { LivePanelNode } from "@/genui/canvas/LivePanelNode";
import { livePanelTitle } from "@/genui/canvas/program";
import { PanelCanvas } from "@/genui/host";
import { panelProgram } from "@/genui/lib/chat/source";
import { TRAY_SOURCE, trayLibraryId, trayVersion } from "@/genui/lib/tray/source";

const PALETTE = 'root = Palette("Tidewater", ["#0B3D4F", "#F2E8D5", "#C2563A"])';
const AD = 'root = AdContactSheet("Quiet light", ["overlay", "split", "poster"])';
const CAMPAIGN = 'root = CampaignBrief("Spring drop", ["frame_sq", "frame_st"], "Old light", "New season", "Shop now")';
const DIRECTION = 'root = Direction("Editorial index", ["#0E0E0E","#F97316","#FDFDFD"], "", "editorial-index", ["ref-a","ref-b"])';

beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }))));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("panelProgram", () => {
  it("admits each library at its own version only", () => {
    expect(panelProgram({ libraryId: "chat", version: 1, source: PALETTE }, false)?.library).toBe("chat");
    expect(panelProgram({ libraryId: "ad", version: 1, source: AD }, false)).toEqual({ library: "ad", program: 'root = AdContactSheet("Quiet light", ["overlay","split","poster"])' });
    expect(panelProgram({ libraryId: "direction", version: 1, source: DIRECTION }, false)?.library).toBe("direction");
    expect(panelProgram({ libraryId: "ad", version: 2, source: AD }, false)).toBeNull();
    expect(panelProgram({ libraryId: "chat", version: 1, source: AD }, false)).toBeNull();
    expect(panelProgram({ libraryId: "ad", version: 1, source: PALETTE }, false)).toBeNull();
    expect(panelProgram({ libraryId: trayLibraryId, version: trayVersion, source: TRAY_SOURCE }, false)).toBeNull();
  });

  it("admits the campaign library at v1, never while streaming (slice 2x request 10)", () => {
    expect(panelProgram({ libraryId: "campaign", version: 1, source: CAMPAIGN }, false)?.library).toBe("campaign");
    expect(panelProgram({ libraryId: "campaign", version: 1, source: CAMPAIGN }, true)).toBeNull();
    expect(panelProgram({ libraryId: "campaign", version: 2, source: CAMPAIGN }, false)).toBeNull();
    expect(panelProgram({ libraryId: "chat", version: 1, source: CAMPAIGN }, false)).toBeNull();
    expect(livePanelTitle({ libraryId: "campaign", version: 1, source: CAMPAIGN })).toBe("Spring drop");
  });

  it("the chat form is CampaignBriefForm; an old CampaignBrief(title) source still parses, as the form", () => {
    expect(panelProgram({ libraryId: "chat", version: 1, source: 'root = CampaignBrief("Reef cleanup")' }, false)?.program).toBe('root = CampaignBriefForm("Reef cleanup")');
    expect(panelProgram({ libraryId: "chat", version: 1, source: 'root = CampaignBriefForm("Reef cleanup")' }, false)?.program).toBe('root = CampaignBriefForm("Reef cleanup")');
  });

  it("never previews an ad sheet or a direction while it streams", () => {
    expect(panelProgram({ libraryId: "ad", version: 1, source: AD }, true)).toBeNull();
    expect(panelProgram({ libraryId: "direction", version: 1, source: DIRECTION }, true)).toBeNull();
  });

  it("titles a pinned ad sheet by its headline and a direction by its title", () => {
    expect(livePanelTitle({ libraryId: "ad", version: 1, source: AD })).toBe("Quiet light");
    expect(livePanelTitle({ libraryId: "direction", version: 1, source: DIRECTION })).toBe("Editorial index");
  });
});

function inCanvas(doc: Y.Doc | null, frameId: string | null, ui: React.ReactNode) {
  return render(<PanelCanvas.Provider value={{ doc, frameId, canvasId: "main" }}>{ui}</PanelCanvas.Provider>);
}

describe("GeneratedBlock routing and Pin to canvas", () => {
  it("a finished Palette offers Pin to canvas inside the block; a live one does not", async () => {
    const { rerender } = inCanvas(null, null, <GeneratedBlock libraryId="chat" version={1} source={PALETTE} live />);
    expect(screen.queryByTestId("genui-pin-to-canvas")).toBeNull();
    rerender(
      <PanelCanvas.Provider value={{ doc: null, frameId: null }}>
        <GeneratedBlock libraryId="chat" version={1} source={PALETTE} />
      </PanelCanvas.Provider>,
    );
    const pin = await screen.findByTestId("genui-pin-to-canvas");
    expect(pin.closest("[data-testid=agent-generated-block]")).toBeTruthy();
  });

  it("an ad sheet renders through the ad library for the selected ad frame, and can be pinned", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    inCanvas(doc, frame, <GeneratedBlock libraryId="ad" version={1} source={AD} />);
    const label = await screen.findByTestId("genui-made-by");
    expect(label.textContent).toBe("Contact sheet · Quiet light");
    expect(screen.getByTestId("ad-sheet-target").textContent).toBe("Spring ad");
    expect(screen.getByTestId("agent-generated-block").dataset.library).toBe("ad");
    expect(screen.getByTestId("genui-pin-to-canvas")).toBeTruthy();
  });

  it("an ad sheet with no ad frame selected says what to do and does not apply", async () => {
    const doc = createCanvasDoc();
    inCanvas(doc, null, <GeneratedBlock libraryId="ad" version={1} source={AD} />);
    expect((await screen.findByTestId("ad-sheet-status")).textContent).toBe("Select an ad frame to compare these layouts.");
    expect((screen.getByTestId("ad-sheet-apply-split") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("ad-sheet-tile-split").textContent).toContain("No frame");
    expect(document.body.textContent).not.toContain("Preparing…");
  });

  it("a direction renders through the direction library and can be pinned", async () => {
    inCanvas(null, null, <GeneratedBlock libraryId="direction" version={1} source={DIRECTION} />);
    expect(await screen.findByTestId("direction-panel")).toBeTruthy();
    expect(screen.getByTestId("agent-generated-block").dataset.library).toBe("direction");
    expect(screen.getByTestId("genui-pin-to-canvas")).toBeTruthy();
  });

  it("a campaign brief renders read only through the campaign library, with no frame ids, and can be pinned", async () => {
    inCanvas(null, null, <GeneratedBlock libraryId="campaign" version={1} source={CAMPAIGN} />);
    const preview = await screen.findByTestId("campaign-preview");
    expect(preview.textContent).toContain("Campaign · Spring drop");
    expect(screen.getByTestId("campaign-chip").textContent).toBe("2 ads");
    expect(preview.textContent).toContain("Old light");
    expect(preview.textContent).not.toMatch(/frame_/);
    expect(screen.getByTestId("genui-pin-to-canvas")).toBeTruthy();
  });

  it("an old chat CampaignBrief(title) still renders the objective and audience form", async () => {
    inCanvas(null, null, <GeneratedBlock libraryId="chat" version={1} source={'root = CampaignBrief("Reef cleanup")'} />);
    expect(await screen.findByText("Campaign objective")).toBeTruthy();
  });

  it("the arrival tray stays un-pinnable", async () => {
    inCanvas(null, null, <GeneratedBlock libraryId={trayLibraryId} version={trayVersion} source={TRAY_SOURCE} />);
    await waitFor(() => expect(document.body.textContent).not.toBe(""));
    expect(screen.queryByTestId("genui-pin-to-canvas")).toBeNull();
  });
});

describe("pinned panels by library", () => {
  function pinned(source: string, libraryId = "chat") {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: -600, y: 0, name: "Spring ad" }, LOCAL);
    const id = pinLivePanel(doc, { libraryId, version: 1, source, targetIds: [frame], x: 300, y: 0, name: "Panel" }, LOCAL);
    const frames = new Map([[frame, { type: "frame", id: frame, name: "Spring ad", locked: false } as never]]);
    render(<LivePanelNode doc={doc} panel={getLivePanel(doc, id)!} frames={frames} zoom={1} selected={false} handles onPointerDown={() => {}} onResizeDown={() => {}} />);
  }

  it("a pinned Palette's button names the bound frame, not 'selected frame'", async () => {
    pinned(PALETTE);
    expect((await screen.findByRole("button", { name: "Apply to Spring ad" })).textContent).toBe("Apply to Spring ad");
    expect(screen.queryByText("Apply to selected frame")).toBeNull();
  });

  it("a pinned direction names the bound frame too", async () => {
    pinned(DIRECTION, "direction");
    expect((await screen.findByTestId("direction-apply")).textContent).toBe("Apply to Spring ad");
  });

  it("a pinned ad sheet draws for its bound frame", async () => {
    pinned(AD, "ad");
    expect((await screen.findByTestId("ad-sheet-target")).textContent).toBe("Spring ad");
  });
});
