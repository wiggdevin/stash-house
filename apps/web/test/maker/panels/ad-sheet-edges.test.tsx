/**
 * Ad contact sheet edges (slice 2B): a failed compose shows its error and marks nothing applied, an unreadable
 * program shows a fallback with Rebuild, and the per-canvas store keeps the newest sheet and drops stale applies.
 */
import { LOCAL, createCanvasDoc, createFrame, frameChildren, getFrame } from "@stash/doc";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Panel as AdPanel } from "@/maker/panels/ad";
import { clearSheet, getSheet, markApplied, proposeSheet } from "@/maker/panels/ad-sheet-store";
import { adSheetSource } from "@/genui/lib/ad/source";
import { addPick, clearPicks } from "@/maker/picks";
import { mockFetch } from "../brand/helpers";

const CANVAS = "c-edges";
const inputs = { headline: "Quiet light", subline: "", cta: "", templateId: null, backgroundItemId: "fx-photo", componentItemIds: [], colors: "auto", fontItemId: "auto" };
const sheet = (frameId: string, extra: Partial<typeof inputs> = {}, source = adSheetSource("Quiet light", ["overlay", "split", "inset"])) =>
  proposeSheet(CANVAS, { libraryId: "ad", version: 1, source, frameId, frameName: "Spring square", inputs: { ...inputs, ...extra } });

beforeEach(() => {
  mockFetch();
  addPick(CANVAS, { itemId: "fx-photo", part: null, role: "background" });
});
afterEach(() => {
  cleanup();
  clearPicks(CANVAS);
  clearSheet(CANVAS);
  vi.unstubAllGlobals();
});

function setup() {
  const doc = createCanvasDoc();
  const a = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring square" }, LOCAL);
  return { doc, a };
}

describe("ad contact sheet edges", () => {
  it("a failed compose shows its reason and marks nothing applied", async () => {
    const { doc, a } = setup();
    // A brand-kit colour source that is not on the canvas makes the compose step throw.
    sheet(a, { colors: "kit:gone" });
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, a)!} selectedNodeIds={[a]} />);
    await waitFor(() => expect((screen.getByTestId("ad-sheet-apply-split") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("ad-sheet-apply-split"));
    await waitFor(() => expect(screen.getByTestId("ad-sheet-status").textContent).toBe("That brand kit frame no longer holds a kit."));
    expect(screen.queryByTestId("ad-sheet-applied")).toBeNull();
    expect(getSheet(CANVAS)?.applied).toBeNull();
    expect(frameChildren(doc, a)).toHaveLength(0);
    // The sheet is usable again after the failure.
    expect((screen.getByTestId("ad-sheet-apply-split") as HTMLButtonElement).disabled).toBe(false);
  });

  it("an unreadable program shows a fallback with Rebuild, which makes a fresh sheet", async () => {
    const { doc, a } = setup();
    sheet(a, {}, 'root = Html("<img>")');
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, a)!} selectedNodeIds={[a]} />);
    expect(screen.getByTestId("ad-sheet-unavailable").textContent).toContain("Contact sheet unavailable.");
    expect(screen.queryByTestId("agent-generated-block")).toBeNull();
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    fireEvent.click(screen.getByTestId("ad-sheet-rebuild"));
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    expect(screen.queryByTestId("ad-sheet-unavailable")).toBeNull();
  });
});

describe("ad sheet store", () => {
  it("keeps the newest sheet per canvas and ignores an apply for a replaced one", () => {
    const first = sheet("frame-a");
    const second = sheet("frame-b");
    expect(second.seq).toBeGreaterThan(first.seq);
    expect(getSheet(CANVAS)?.frameId).toBe("frame-b");
    markApplied(CANVAS, first.seq, "split");
    expect(getSheet(CANVAS)?.applied).toBeNull();
    markApplied(CANVAS, second.seq, "inset");
    expect(getSheet(CANVAS)?.applied).toBe("inset");
  });

  it("copies the inputs, so later panel edits do not change a made sheet", () => {
    const ids = ["fx-logo"];
    const made = proposeSheet(CANVAS, { libraryId: "ad", version: 1, source: adSheetSource("A", ["overlay", "split", "inset"]), frameId: "f", frameName: "F", inputs: { ...inputs, componentItemIds: ids } });
    ids.push("other");
    expect(made.inputs.componentItemIds).toEqual(["fx-logo"]);
  });
});
