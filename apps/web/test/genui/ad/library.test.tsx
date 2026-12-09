/** The ad contact sheet component: three previews of one headline, a host-decided apply, the wave 1 look and 44px targets. */
import { composeAd } from "@stash/maker/ad";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdSheetContext, type AdSheetHost, type AdSheetTile } from "@/genui/lib/ad/host";
import AdRenderer, { appliedMotion } from "@/genui/lib/ad/library";
import { adProgram } from "@/genui/lib/ad/source";
import type { AdTemplateId } from "@stash/schema";

afterEach(cleanup);

const frame = { width: 1080, height: 1080 };
const spec = (templateId: AdTemplateId) => ({
  templateId,
  headline: "Quiet light",
  subline: "",
  cta: "",
  background: null,
  components: [],
  colors: { background: "#0e0e0e", text: "#fdfdfd", accent: "#fdfdfd", onAccent: "#0e0e0e" },
  font: { family: "Inter", fontItemId: null },
  brandMakeId: null,
});
const templates: AdTemplateId[] = ["overlay", "split", "poster"];
const ready = new Map<AdTemplateId, AdSheetTile>(templates.map((t) => [t, { status: "ready", layout: composeAd(spec(t), frame) }]));

function sheet(host: Partial<AdSheetHost>) {
  const value: AdSheetHost = { target: { name: "Spring square", ...frame }, tiles: ready, blocked: null, busy: null, applied: null, status: "", apply: vi.fn(), ...host };
  render(
    <AdSheetContext.Provider value={value}>
      <AdRenderer program={adProgram('root = AdContactSheet("Quiet light", ["overlay", "split", "poster"])')!} />
    </AdSheetContext.Provider>,
  );
  return value;
}

describe("AdContactSheet", () => {
  it("draws the same headline in three layouts with the target frame chip", async () => {
    sheet({});
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    for (const thumb of screen.getAllByTestId("ad-sheet-thumb")) expect(thumb.textContent).toContain("Quiet light");
    expect(screen.getByTestId("ad-sheet-target").textContent).toBe("Spring square");
    expect(screen.getByTestId("genui-made-by").textContent).toBe("Contact sheet · Quiet light");
    expect(screen.getByLabelText("Use the Split layout on Spring square")).toBeTruthy();
  });

  it("asks the host to apply exactly the clicked layout", async () => {
    const host = sheet({});
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    fireEvent.click(screen.getByTestId("ad-sheet-apply-split"));
    expect(host.apply).toHaveBeenCalledExactlyOnceWith("split");
  });

  it("shows a blocked sheet as disabled with the reason, never as an alert", async () => {
    const host = sheet({ blocked: "Made for “Spring square”. Select that frame to apply, or compare layouts for this one." });
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    for (const t of templates) expect((screen.getByTestId(`ad-sheet-apply-${t}`) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("ad-sheet-status").textContent).toContain("Select that frame to apply");
    expect(screen.getByTestId("ad-sheet-status").getAttribute("role")).toBe("status");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByTestId("ad-sheet-apply-split"));
    expect(host.apply).not.toHaveBeenCalled();
  });

  it("marks the applied layout and keeps 44px targets at phone widths", async () => {
    sheet({ applied: "poster" });
    await waitFor(() => expect(screen.getByTestId("ad-sheet-applied")).toBeTruthy());
    expect(screen.getByTestId("ad-sheet-apply-poster").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("ad-sheet-apply-poster").textContent).toContain("Applied");
    for (const t of templates) expect(screen.getByTestId(`ad-sheet-apply-${t}`).className).toContain("max-sm:min-h-11");
  });

  it("disables tiles until their preview is ready", async () => {
    sheet({ tiles: new Map([["overlay", { status: "loading" }]]) });
    await waitFor(() => expect(screen.getByTestId("ad-sheet-apply-overlay")).toBeTruthy());
    expect((screen.getByTestId("ad-sheet-apply-overlay") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("ad-sheet-apply-overlay").textContent).toContain("Preparing");
  });

  it("applied feedback is opacity only under reduced motion", () => {
    expect(Object.keys(appliedMotion(true).initial)).toEqual(["opacity"]);
    expect(appliedMotion(false).initial).toEqual({ opacity: 0, scale: 0.6 });
  });
});
