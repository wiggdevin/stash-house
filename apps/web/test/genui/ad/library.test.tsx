import { createCanvasDoc, createFrame, LOCAL, setLocked } from "@stash/doc";
import { composeAd } from "@stash/maker/ad";
import type { AdTemplateId } from "@stash/schema";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchIntent } from "@/genui/intents";
import { AdSheetContext, type AdSheetHost, type AdSheetTile } from "@/genui/lib/ad/host";
import AdRenderer, { appliedMotion } from "@/genui/lib/ad/library";
import { adLibraryId, adProgram, adSheetSource, adVersion, readAdSheet } from "@/genui/lib/ad/source";

afterEach(cleanup);
const OK = 'root = AdContactSheet("Quiet light", ["overlay", "split", "poster"])', frame = { width: 1080, height: 1080 };
const templates: AdTemplateId[] = ["overlay", "split", "poster"];
const ready = new Map<AdTemplateId, AdSheetTile>(templates.map((t) => [t, { status: "ready", layout: composeAd({ templateId: t, headline: "Quiet light", subline: "", cta: "", background: null, components: [], colors: { background: "#0e0e0e", text: "#fdfdfd", accent: "#fdfdfd", onAccent: "#0e0e0e" }, font: { family: "Inter", fontItemId: null }, brandMakeId: null }, frame) }]));

function sheet(host: Partial<AdSheetHost> = {}) {
  const value: AdSheetHost = { target: { name: "Spring square", ...frame }, tiles: ready, blocked: null, busy: null, applied: null, status: "", apply: vi.fn(), ...host };
  render(<AdSheetContext.Provider value={value}><AdRenderer program={adProgram(OK)!} /></AdSheetContext.Provider>);
  return value;
}

describe("ad library gate, intent & AdContactSheet", () => {
  it("admits one sheet and rejects malformed/foreign sources", () => {
    expect([adLibraryId, adVersion, adProgram(OK)]).toEqual(["ad", 1, 'root = AdContactSheet("Quiet light", ["overlay","split","poster"])']);
    expect(readAdSheet(OK)).toEqual({ headline: "Quiet light", templates });
    const s2 = adSheetSource('Say "hi" — 50% off', ["inset", "poster", "split"]);
    expect(adProgram(s2)).toBe(s2);
    for (const bad of [
      'root = Html("<img>")', 'root = AdContactSheet("A", ["overlay", "split"])', 'root = AdContactSheet("A", ["overlay", "overlay", "split"])',
      'root = AdContactSheet("A", ["overlay", "split", "carousel"])', 'root = AdContactSheet("", ["overlay", "split", "poster"])',
      'root = AdContactSheet(" A", ["overlay", "split", "poster"])', 'root = AdContactSheet("A\\nB", ["overlay", "split", "poster"])',
      'root = AdContactSheet("A", ["overlay", "split", "poster"], "frame-1")', 'root = AdContactSheet(@fetch(), ["overlay", "split", "poster"])',
      'root = AdContactSheet("A", ["overlay", "split", "poster"])\nx = Query("url")',
      `root = AdContactSheet("${"A".repeat(201)}", ["overlay", "split", "poster"])`, OK.padEnd(1100, " "),
    ]) { expect(adProgram(bad)).toBeNull(); expect(readAdSheet(bad)).toBeNull(); }
  });

  it("apply_ad_layout hands valid template to host and rejects invalid/non-ad/locked/no-hook", () => {
    const doc = createCanvasDoc(), ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    const board = createFrame(doc, { makeType: "board", presetId: "board-free", x: 2000, y: 0, name: "Board" }, LOCAL), adLayout = vi.fn();
    expect(dispatchIntent({ kind: "apply_ad_layout", templateId: "split" }, { doc, frameId: ad, answer: null, adLayout })).toBe("Applying layout…");
    expect(adLayout).toHaveBeenCalledWith("split");
    adLayout.mockClear();
    expect(() => dispatchIntent({ kind: "apply_ad_layout", templateId: "<script>" }, { doc, frameId: ad, answer: null, adLayout })).toThrow();
    expect(() => dispatchIntent({ kind: "apply_ad_layout", templateId: "split" }, { doc, frameId: board, answer: null, adLayout })).toThrow("Select an ad frame");
    expect(() => dispatchIntent({ kind: "apply_ad_layout", templateId: "split" }, { doc, frameId: null, answer: null, adLayout })).toThrow("Select an ad frame");
    expect(() => dispatchIntent({ kind: "apply_ad_layout", templateId: "split" }, { doc, frameId: ad, answer: null })).toThrow("cannot be applied here");
    setLocked(doc, [ad], true, LOCAL);
    expect(() => dispatchIntent({ kind: "apply_ad_layout", templateId: "split" }, { doc, frameId: ad, answer: null, adLayout })).toThrow("locked");
    expect(adLayout).not.toHaveBeenCalled();
  });

  it("draws 3 layouts, applies clicked layout, handles blocked/applied/loading states & motion", async () => {
    const host = sheet();
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    for (const thumb of screen.getAllByTestId("ad-sheet-thumb")) expect(thumb.textContent).toContain("Quiet light");
    expect([screen.getByTestId("ad-sheet-target").textContent, screen.getByTestId("genui-made-by").textContent]).toEqual(["Spring square", "Contact sheet · Quiet light"]);
    expect(screen.getByLabelText("Use the Split layout on Spring square")).toBeTruthy();
    fireEvent.click(screen.getByTestId("ad-sheet-apply-split")); expect(host.apply).toHaveBeenCalledExactlyOnceWith("split");
    cleanup();
    const blocked = sheet({ blocked: "Made for “Spring square”. Select that frame to apply." });
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    for (const t of templates) expect((screen.getByTestId(`ad-sheet-apply-${t}`) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("ad-sheet-status").getAttribute("role")).toBe("status"); expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByTestId("ad-sheet-apply-split")); expect(blocked.apply).not.toHaveBeenCalled();
    cleanup();
    sheet({ applied: "poster" });
    await waitFor(() => expect(screen.getByTestId("ad-sheet-applied")).toBeTruthy());
    expect(screen.getByTestId("ad-sheet-apply-poster").getAttribute("aria-pressed")).toBe("true");
    for (const t of templates) expect(screen.getByTestId(`ad-sheet-apply-${t}`).className).toContain("max-sm:min-h-11");
    cleanup();
    sheet({ tiles: new Map([["overlay", { status: "loading" }]]) });
    await waitFor(() => expect((screen.getByTestId("ad-sheet-apply-overlay") as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getByTestId("ad-sheet-apply-overlay").textContent).toContain("Preparing");
    expect([Object.keys(appliedMotion(true).initial), appliedMotion(false).initial]).toEqual([["opacity"], { opacity: 0, scale: 0.6 }]);
  });
});
