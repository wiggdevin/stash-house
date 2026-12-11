/** Maker panel slots (integrator): the host finds the selected frame and mounts the panel for its make type. */
import { LOCAL, addText, createCanvasDoc, createFrame } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MakerPanelHost, selectedFrame } from "@/maker/MakerPanelHost";
import { MAKER_PANELS } from "@/maker/registry";
import type { MakerPanel } from "@/maker/types";

afterEach(cleanup);
const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

describe("MakerPanelHost", () => {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
  const text = addText(doc, { frameId: frame, width: 400, height: 80, text: "Hello" }, LOCAL);

  it("resolves the frame from the frame or one of its nodes", () => {
    expect(selectedFrame(doc, [frame])?.id).toBe(frame);
    expect(selectedFrame(doc, [text])?.id).toBe(frame);
    expect(selectedFrame(doc, [frame, text])).toBeNull();
    expect(selectedFrame(doc, [])).toBeNull();
  });

  it("has a slot for every make type; an empty slot still gets the Make actions", () => {
    expect(Object.keys(MAKER_PANELS).sort()).toEqual(["ad", "app-screen", "board", "brand-kit", "clip", "motion", "site", "storyboard"]);
    render(<MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[frame]} panels={{ ...MAKER_PANELS, ad: null }} />, { wrapper });
    expect(screen.queryByTestId("maker-panel-ad")).toBeNull();
    expect(screen.getByRole("button", { name: /Export .* as PNG/ }).getAttribute("data-testid")).toBe("make-export-png");
    expect(screen.getByRole("button", { name: /Save .* to the Made board/ }).getAttribute("data-testid")).toBe("make-save");
  });

  it("renders nothing without one selected frame", () => {
    const { container } = render(<MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[]} />);
    expect(container.innerHTML).toBe("");
  });

  it("mounts the built panel with the frame", () => {
    const Ad: MakerPanel = ({ frame: f }) => <section aria-label="Ad panel" data-testid="maker-panel-ad">{f.width}</section>;
    render(<MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[text]} panels={{ ...MAKER_PANELS, ad: Ad }} />, { wrapper });
    expect(screen.getByTestId("maker-panel-ad").textContent).toBe("1080");
  });
});
