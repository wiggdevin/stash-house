import { LOCAL, addText, createCanvasDoc, createFrame, ops } from "@stash/doc";
import { PICKS_MAX } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { MakerPanelHost, selectedFrame } from "@/maker/MakerPanelHost";
import { addPick, clearPicks, getPicks, removePick, setPickRole } from "@/maker/picks";
import { MAKER_PANELS } from "@/maker/registry";
import type { MakerPanel } from "@/maker/types";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;

describe("MakerPanelHost, CanvasHost maker nodes, and picks store", () => {
  it("resolves selected frame, mounts slots + MakeActions, and renders alongside item nodes", () => {
    const doc = createCanvasDoc(), frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL), text = addText(doc, { frameId: frame, width: 400, height: 80, text: "Hello" }, LOCAL);
    expect([selectedFrame(doc, [frame])?.id, selectedFrame(doc, [text])?.id, selectedFrame(doc, [frame, text]), selectedFrame(doc, []), Object.keys(MAKER_PANELS).sort()])
      .toEqual([frame, frame, null, null, ["ad", "app-screen", "board", "brand-kit", "clip", "motion", "site", "storyboard"]]);

    expect(render(<MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[]} />).container.innerHTML).toBe("");
    cleanup();
    render(<MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[frame]} panels={{ ...MAKER_PANELS, ad: null }} />, { wrapper });
    expect([screen.queryByTestId("maker-panel-ad"), screen.getByTestId("make-export-png").tagName, screen.getByTestId("make-save").tagName]).toEqual([null, "BUTTON", "BUTTON"]);
    cleanup();
    const Ad: MakerPanel = ({ frame: f }) => <section aria-label="Ad panel" data-testid="maker-panel-ad">{f.width}</section>;
    render(<MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[text]} panels={{ ...MAKER_PANELS, ad: Ad }} />, { wrapper });
    expect(screen.getByTestId("maker-panel-ad").textContent).toBe("1080");
    cleanup();

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
    ops.placeItem(doc, { itemId: "item-1", itemKind: "image", x: 2000, y: 0, cache: { title: "One", width: 400, height: 500 } }, LOCAL);
    render(<CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 1000, height: 800 }} initialViewport={{ x: 500, y: 400, zoom: 0.2 }} />, { wrapper });
    expect(screen.getByLabelText("Canvas test")).toBeTruthy();
  });

  it("picks store dedupes per canvas/part, switches roles, removes, caps at PICKS_MAX, and validates", () => {
    clearPicks("c1"); clearPicks("c3");
    addPick("c1", { itemId: "a", role: "background" });
    addPick("c1", { itemId: "a", role: "component" });
    addPick("c1", { itemId: "a", part: "p1", role: "component" });
    expect([getPicks("c1"), getPicks("c2")]).toEqual([[{ itemId: "a", role: "component" }, { itemId: "a", part: "p1", role: "component" }], []]);
    setPickRole("c1", { itemId: "a", role: "component" }, "background");
    removePick("c1", { itemId: "a", part: "p1", role: "component" });
    expect(getPicks("c1")).toEqual([{ itemId: "a", role: "background" }]);
    for (let i = 0; i < PICKS_MAX + 5; i++) addPick("c3", { itemId: `i${i}`, role: "component" });
    expect([getPicks("c3").length, getPicks("c3")[0]!.itemId]).toEqual([PICKS_MAX, "i5"]);
    expect(() => addPick("c3", { itemId: "x", role: "hero" as never })).toThrow();
  });
});
