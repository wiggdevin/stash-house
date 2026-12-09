/**
 * The apply guard itself, not the disabled button: the library is swapped for a probe that calls host.apply directly,
 * so a frame-A sheet asked to apply while frame B is selected must leave both frames as they were.
 */
import { LOCAL, createCanvasDoc, createFrame, frameChildren, getFrame } from "@stash/doc";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useContext } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdSheetContext, type AdSheetHost } from "@/genui/lib/ad/host";
import { Panel as AdPanel } from "@/maker/panels/ad";
import { clearSheet, proposeSheet } from "@/maker/panels/ad-sheet-store";
import { adSheetSource } from "@/genui/lib/ad/source";
import { clearPicks } from "@/maker/picks";
import { mockFetch } from "../brand/helpers";

let host: AdSheetHost | null = null;
vi.mock("@/genui/lib/ad/library", () => ({
  default: function Probe() {
    host = useContext(AdSheetContext);
    return <p data-testid="probe">{host.blocked ?? host.status}</p>;
  },
}));

const CANVAS = "c-guard";
afterEach(() => {
  cleanup();
  clearPicks(CANVAS);
  clearSheet(CANVAS);
  vi.unstubAllGlobals();
  host = null;
});

describe("contact sheet apply guard", () => {
  it("does nothing for a sheet bound to another frame, and applies on its own frame", async () => {
    const calls = mockFetch();
    const doc = createCanvasDoc();
    const a = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring square" }, LOCAL);
    const b = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 2000, y: 0, name: "Spring portrait" }, LOCAL);
    const inputs = { headline: "Quiet light", subline: "", cta: "", templateId: null, backgroundItemId: "fx-photo", componentItemIds: [], colors: "auto", fontItemId: "auto" };
    proposeSheet(CANVAS, { libraryId: "ad", version: 1, source: adSheetSource("Quiet light", ["overlay", "split", "inset"]), frameId: a, frameName: "Spring square", inputs });

    const view = render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, b)!} selectedNodeIds={[b]} />);
    await waitFor(() => expect(host).not.toBeNull());
    act(() => host!.apply("split"));
    await new Promise((r) => setTimeout(r, 50));
    expect(frameChildren(doc, a)).toHaveLength(0);
    expect(frameChildren(doc, b)).toHaveLength(0);
    expect(calls.filter((c) => c.url === "/api/makes")).toHaveLength(0);
    expect(screen.getByTestId("probe").textContent).toContain("Made for “Spring square”");

    // A layout that is not on the sheet is refused even on the right frame.
    view.rerender(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, a)!} selectedNodeIds={[a]} />);
    await waitFor(() => expect(host?.blocked).toBeNull());
    act(() => host!.apply("poster"));
    await new Promise((r) => setTimeout(r, 50));
    expect(frameChildren(doc, a)).toHaveLength(0);

    act(() => host!.apply("split"));
    await waitFor(() => expect(frameChildren(doc, a).some((n) => n.name === "ad.headline")).toBe(true));
    expect(frameChildren(doc, b)).toHaveLength(0);
  });
});
