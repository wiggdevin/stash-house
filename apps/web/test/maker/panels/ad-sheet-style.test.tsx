/**
 * Audit 2026-12-15 (ad-sheet-panel.tsx:51): a chat or pinned ad contact sheet applies a layout with the colours and
 * font the ad was made with (from its make's spec), not the defaults, so the stored make spec keeps its kit and font.
 */
import { LOCAL, createCanvasDoc, createFrame, frameChildren, getFrame, pinLivePanel, remove, setFrameMake } from "@stash/doc";
import { buildAdSpec, composeAd } from "@stash/maker/ad";
import { deriveBrandKit } from "@stash/maker/brand";
import { NodePlanListSchema, type AdComposeInput } from "@stash/schema";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useContext } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdSheetContext, type AdSheetHost } from "@/genui/lib/ad/host";
import { adSheetSource } from "@/genui/lib/ad/source";
import { applyPlan } from "@/maker/brand/apply";
import { layoutKit } from "@/maker/brand/use-brand-kit";
import { AdSheetPanel } from "@/maker/panels/ad-sheet-panel";
import { mockFetch, type Call } from "../brand/helpers";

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

const CANVAS = "c-sheet-style";
const SOURCE = adSheetSource("Quiet light", ["overlay", "split", "inset"]);
const AD = `m_${"1".repeat(32)}`;
const KIT = `m_${"2".repeat(32)}`;
const FONT = { itemId: "fx-font-fraunces", family: "Fraunces" };
const now = new Date().toISOString();
const row = (id: string, makeType: string, frameId: string, spec: unknown, madeFrom: unknown[] = []) => ({
  id, canvasId: CANVAS, frameId, makeType, title: "Make", status: "draft", itemId: null, rev: 3, outputs: [], madeFrom, spec, createdAt: now, updatedAt: now,
});

/** An ad composed with a brand kit's colours and a picked font, and that kit on the canvas, both with makes. */
function setup() {
  const doc = createCanvasDoc();
  const kitSpec = deriveBrandKit({ name: "Acme", sources: [], palette: ["#f2f6f8", "#0b2533", "#ff6a3d"] }).spec;
  const kitFrame = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 3000, y: 0, name: "Acme" }, LOCAL);
  layoutKit(doc, kitFrame, kitSpec);
  setFrameMake(doc, kitFrame, KIT, LOCAL);
  const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring square" }, LOCAL);
  const frame = getFrame(doc, ad)!;
  const built = buildAdSpec({ frame, headline: "Old line", templateId: "poster", brand: { makeId: KIT, spec: kitSpec }, font: FONT });
  const { background, plan } = composeAd(built.spec, frame);
  applyPlan(doc, ad, "ad.", background, NodePlanListSchema.parse(plan));
  setFrameMake(doc, ad, AD, LOCAL);
  const panel = pinLivePanel(doc, { libraryId: "ad", version: 1, source: SOURCE, targetIds: [ad], x: 1500, y: 0, name: "Layouts" }, LOCAL);
  const calls = mockFetch((c) => {
    if (c.method === "GET" && c.url === `/api/makes/${AD}`) return Response.json({ make: row(AD, "ad", ad, built.spec, built.madeFrom) });
    if (c.method === "GET" && c.url === `/api/makes/${KIT}`) return Response.json({ make: row(KIT, "brand-kit", kitFrame, kitSpec) });
    if (c.url === `/api/makes/${AD}/brand-kit`) {
      const b = c.body as AdComposeInput;
      const spec = buildAdSpec({
        frame: b, headline: b.headline, subline: b.subline, cta: b.cta, templateId: b.templateId,
        brand: b.brandMakeId === KIT ? { makeId: KIT, spec: kitSpec } : null, font: b.fontItemId === FONT.itemId ? FONT : null,
      });
      return Response.json({ makeId: AD, spec: spec.spec, madeFrom: spec.madeFrom, plan: composeAd(spec.spec, b).plan, notes: [] });
    }
    return null;
  });
  return { doc, ad, kitFrame, panel, calls };
}

const composes = (calls: Call[]) => calls.filter((c) => c.url === `/api/makes/${AD}/brand-kit`).map((c) => c.body as AdComposeInput);

describe("ad contact sheet outside the ad panel keeps the ad's style (audit 2026-12-15)", () => {
  it("ad-sheet-panel.tsx:51 a pinned sheet's Apply sends the ad's kit and font, and the frame keeps them", async () => {
    const { doc, ad, panel, calls } = setup();
    const bgBefore = getFrame(doc, ad)!.background;
    render(<AdSheetPanel doc={doc} frameId={ad} canvasId={CANVAS} source={SOURCE} program="x" pinned panelId={panel} />);
    await waitFor(() => expect(host?.blocked).toBeNull());
    act(() => host!.apply("split"));
    await waitFor(() => expect(composes(calls)).toHaveLength(1));
    expect(composes(calls)[0]).toMatchObject({ brandMakeId: KIT, fontItemId: FONT.itemId, headline: "Quiet light" });
    await waitFor(() => expect(frameChildren(doc, ad).find((n) => n.name === "ad.headline")).toMatchObject({ text: "Quiet light", fontItemId: FONT.itemId }));
    expect(getFrame(doc, ad)!.background).toBe(bgBefore);
  });

  it("ad-sheet-panel.tsx:51 the sheet's previews use the ad's kit and font too", async () => {
    const { doc, ad, panel } = setup();
    render(<AdSheetPanel doc={doc} frameId={ad} canvasId={CANVAS} source={SOURCE} program="x" pinned panelId={panel} />);
    await waitFor(() => expect(host?.tiles.get("split")?.status).toBe("ready"));
    const tile = host!.tiles.get("split");
    const layout = tile?.status === "ready" ? tile.layout : null;
    expect(JSON.stringify(layout)).toContain(FONT.family);
    expect(JSON.stringify(layout).toLowerCase()).toContain(getFrame(doc, ad)!.background!.toLowerCase());
  });

  it("ad-sheet-panel.tsx:63 an ad whose kit frame is gone refuses the layout instead of dropping the kit", async () => {
    // Review round 1, WARN 6: the kit's make remains, but its frame was deleted from the canvas.
    const { doc, ad, kitFrame, panel, calls } = setup();
    remove(doc, [kitFrame], LOCAL);
    const before = frameChildren(doc, ad).map((n) => n.name);
    render(<AdSheetPanel doc={doc} frameId={ad} canvasId={CANVAS} source={SOURCE} program="x" pinned panelId={panel} />);
    await waitFor(() => expect(host?.blocked).toBeNull());
    act(() => host!.apply("split"));
    await waitFor(() => expect(host?.status).toMatch(/brand kit/i));
    expect(composes(calls)).toHaveLength(0);
    expect(frameChildren(doc, ad).map((n) => n.name)).toEqual(before);
  });
});
