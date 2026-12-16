/** Audit 2026-12-15 wave 3 (opus-maker-rest-r2-0): the contact sheet previews follow the frame's ad content. */
import { LOCAL, createCanvasDoc, createFrame, getFrame, pinLivePanel } from "@stash/doc";
import { buildAdSpec, composeAd } from "@stash/maker/ad";
import { NodePlanListSchema } from "@stash/schema";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useContext } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdSheetContext, type AdSheetHost } from "@/genui/lib/ad/host";
import { adSheetSource } from "@/genui/lib/ad/source";
import { applyPlan } from "@/maker/brand/apply";
import { AdSheetPanel } from "@/maker/panels/ad-sheet-panel";
import { mockFetch } from "../brand/helpers";

let host: AdSheetHost | null = null;
vi.mock("@/genui/lib/ad/library", () => ({
  default: function Probe() {
    host = useContext(AdSheetContext);
    return <p data-testid="probe">{host.blocked ?? host.status}</p>;
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  host = null;
});

const SOURCE = adSheetSource("Quiet light", ["overlay", "split", "inset"]);
const tileText = () => JSON.stringify(host?.tiles.get("split") ?? null);

describe("ad sheet previews after an ad content change", () => {
  it("a new subline on the frame shows in the tiles", async () => {
    mockFetch();
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring square" }, LOCAL);
    const panel = pinLivePanel(doc, { libraryId: "ad", version: 1, source: SOURCE, targetIds: [frame], x: 1500, y: 0, name: "Layouts" }, LOCAL);
    render(<AdSheetPanel doc={doc} frameId={frame} canvasId="c-fresh" source={SOURCE} program="x" pinned panelId={panel} />);
    await waitFor(() => expect(host?.tiles.get("split")?.status).toBe("ready"));
    expect(tileText()).not.toContain("Fresh subline");
    const f = getFrame(doc, frame)!;
    const ad = composeAd(buildAdSpec({ frame: f, headline: "Quiet light", subline: "Fresh subline", templateId: "poster" }).spec, f);
    act(() => void applyPlan(doc, frame, "ad.", ad.background, NodePlanListSchema.parse(ad.plan)));
    await waitFor(() => expect(tileText()).toContain("Fresh subline"));
  });
});
