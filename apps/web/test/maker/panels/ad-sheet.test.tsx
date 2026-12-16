/**
 * Ad contact sheet in the ad panel (slice 2B): the sheet shows the frame's headline in three layouts, one click
 * applies one through the panel's compose step, and a sheet made for frame A cannot apply once frame B is selected.
 */
import { LOCAL, createCanvasDoc, createFrame, frameChildren, getFrame, setFrameMake, setLocked } from "@stash/doc";
import { deriveBrandKit } from "@stash/maker/brand";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAd } from "@/maker/brand/read";
import { markKitEdited } from "@/maker/brand/kit-edits";
import { layoutKit } from "@/maker/brand/use-brand-kit";
import { Panel as AdPanel } from "@/maker/panels/ad";
import { sheetBlock, sheetTemplates } from "@/maker/panels/ad-sheet";
import { clearSheet, getSheet } from "@/maker/panels/ad-sheet-store";
import { addPick, clearPicks } from "@/maker/picks";
import { mockFetch } from "../brand/helpers";

const CANVAS = "c-sheet";

function setup() {
  const doc = createCanvasDoc();
  const a = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring square" }, LOCAL);
  const b = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 2000, y: 0, name: "Spring portrait" }, LOCAL);
  return { doc, a, b };
}
const snapshot = (doc: ReturnType<typeof createCanvasDoc>, id: string) => JSON.stringify({ frame: getFrame(doc, id), kids: frameChildren(doc, id) });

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

describe("sheetTemplates", () => {
  it("picks three different layouts for the frame shape, its default first", () => {
    expect(sheetTemplates({ width: 1080, height: 1080 })).toEqual(["overlay", "split", "inset"]);
    expect(sheetTemplates({ width: 1920, height: 1080 })).toEqual(["split", "overlay", "inset"]);
    // Overlay draws as split on a 3:1 banner, so it would be a duplicate there.
    expect(sheetTemplates({ width: 1600, height: 400 })).toEqual(["split", "inset", "poster"]);
  });
});

describe("ad contact sheet", () => {
  it("asks to save a linked kit's draft palette before comparing layouts", () => {
    const { doc, a } = setup();
    const kit = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 2000, name: "Kit" }, LOCAL);
    setFrameMake(doc, kit, "m_" + "a".repeat(32), LOCAL);
    layoutKit(doc, kit, deriveBrandKit({ name: "Kit", sources: [], palette: ["#ff0000", "#111111", "#eeeeee"] }).spec);
    markKitEdited(doc, kit);
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, a)!} selectedNodeIds={[a]} />);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    fireEvent.change(screen.getByTestId("ad-colors"), { target: { value: `kit:${kit}` } });
    expect((screen.getByTestId("ad-colors") as HTMLSelectElement).value).toBe(`kit:${kit}`);
    expect((screen.getByTestId("ad-sheet-compare") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("ad-sheet-hint").textContent).toBe("Use Save to make on the kit before comparing layouts.");
  });

  it("needs a headline and a Background pick", () => {
    clearPicks(CANVAS);
    const { doc, a } = setup();
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, a)!} selectedNodeIds={[a]} />);
    expect((screen.getByTestId("ad-sheet-compare") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    expect(screen.getByTestId("ad-sheet-hint").textContent).toBe("Pick a Background to compare three layouts.");
  });

  it("shows one headline in three layouts and one click applies one to the frame", async () => {
    const { doc, a, b } = setup();
    const beforeB = snapshot(doc, b);
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, a)!} selectedNodeIds={[a]} />);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    fireEvent.click(screen.getByTestId("ad-sheet-compare"));
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    const thumbs = screen.getAllByTestId("ad-sheet-thumb");
    for (const t of thumbs) expect(t.textContent).toContain("Quiet light");
    // Three different drawings, each with the picked photo.
    expect(new Set(thumbs.map((t) => t.innerHTML)).size).toBe(3);
    for (const t of thumbs) expect(t.querySelector("img")).toBeTruthy();
    expect(frameChildren(doc, a)).toHaveLength(0);

    fireEvent.click(screen.getByTestId("ad-sheet-apply-split"));
    await waitFor(() => expect(readAd(doc, a).templateId).toBe("split"));
    expect(frameChildren(doc, a).filter((n) => n.name === "ad.headline")).toHaveLength(1);
    await waitFor(() => expect(screen.getByTestId("ad-sheet-applied")).toBeTruthy());
    expect(getSheet(CANVAS)?.applied).toBe("split");
    expect(screen.getByTestId("ad-template-split").getAttribute("aria-checked")).toBe("true");
    expect(snapshot(doc, b)).toBe(beforeB);

    // Applying again does not duplicate: the composer replaces its own ad.* nodes.
    fireEvent.click(screen.getByTestId("ad-sheet-apply-inset"));
    await waitFor(() => expect(readAd(doc, a).templateId).toBe("inset"));
    expect(frameChildren(doc, a).filter((n) => n.name === "ad.headline")).toHaveLength(1);
  });

  it("a sheet made for frame A is disabled, not an error, once frame B is selected", async () => {
    const { doc, a, b } = setup();
    const view = render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, a)!} selectedNodeIds={[a]} />);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    fireEvent.click(screen.getByTestId("ad-sheet-compare"));
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    const beforeA = snapshot(doc, a);
    const beforeB = snapshot(doc, b);

    view.rerender(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, b)!} selectedNodeIds={[b]} />);
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    expect(screen.getByTestId("agent-generated-block").getAttribute("data-sheet-frame")).toBe("other");
    expect(screen.getByTestId("ad-sheet-target").textContent).toBe("Spring square");
    for (const t of ["overlay", "split", "inset"]) expect((screen.getByTestId(`ad-sheet-apply-${t}`) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("ad-sheet-status").textContent).toBe("Made for “Spring square”. Select that frame to apply, or compare layouts for this one.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("ad-sheet-compare").textContent).toBe("Compare layouts");
    expect(snapshot(doc, a)).toBe(beforeA);
    expect(snapshot(doc, b)).toBe(beforeB);
  });

  it("ad-sheet.tsx:185 after a sheet layout is applied, Update ad keeps that layout (audit 2026-12-15)", async () => {
    const { doc, a } = setup();
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, a)!} selectedNodeIds={[a]} />);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    fireEvent.click(screen.getByTestId("ad-compose"));
    await waitFor(() => expect(readAd(doc, a).templateId).toBe("overlay"));
    fireEvent.click(screen.getByTestId("ad-sheet-compare"));
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    fireEvent.click(screen.getByTestId("ad-sheet-apply-split"));
    await waitFor(() => expect(screen.getByTestId("ad-sheet-applied")).toBeTruthy());
    expect(readAd(doc, a).templateId).toBe("split");
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Louder light" } });
    fireEvent.click(screen.getByTestId("ad-compose"));
    await waitFor(() => expect(readAd(doc, a).headline).toBe("Louder light"));
    expect(readAd(doc, a).templateId).toBe("split");
  });

  it("sheetBlock names the reason for another, a deleted or a locked frame", () => {
    const { doc, a, b } = setup();
    const sheet = { frameId: a, frameName: "Spring square" };
    expect(sheetBlock(doc, sheet, a)).toBeNull();
    expect(sheetBlock(doc, sheet, b)).toContain("Made for “Spring square”");
    setLocked(doc, [a], true, LOCAL);
    expect(sheetBlock(doc, sheet, a)).toContain("locked");
    expect(sheetBlock(doc, { frameId: "gone", frameName: "Old frame" }, b)).toContain("“Old frame” is gone");
  });
});
