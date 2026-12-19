import { LOCAL, createCanvasDoc, createFrame, createUndoManager, frameChildren, getFrame, getLivePanel, pinLivePanel, remove, setFrameMake, setLocked } from "@stash/doc";
import { buildAdSpec, composeAd } from "@stash/maker/ad";
import { deriveBrandKit } from "@stash/maker/brand";
import { NodePlanListSchema, type AdComposeInput } from "@stash/schema";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useContext } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { AdSheetContext, type AdSheetHost } from "@/genui/lib/ad/host";
import { adSheetSource } from "@/genui/lib/ad/source";
import { applyPlan } from "@/maker/brand/apply";
import { layoutKit } from "@/maker/brand/use-brand-kit";
import { Panel as AdPanel } from "@/maker/panels/ad";
import { clearSheet, proposeSheet } from "@/maker/panels/ad-sheet";
import { AdSheetPanel } from "@/maker/panels/ad-sheet-panel";
import { clearPicks } from "@/maker/picks";
import { mockFetch, type Call } from "../brand/helpers";

let host: AdSheetHost | null = null;
vi.mock("@/genui/lib/ad/library", () => ({ default: function Probe() { host = useContext(AdSheetContext); return <p data-testid="probe">{host.blocked ?? host.status}</p>; } }));

const CANVAS = "c-probe";
const SOURCE = adSheetSource("Quiet light", ["overlay", "split", "inset"]);
const [AD, KIT] = [`m_${"1".repeat(32)}`, `m_${"2".repeat(32)}`];
const FONT = { itemId: "fx-font-fraunces", family: "Fraunces" };
const settle = () => new Promise((r) => setTimeout(r, 50));
const mount = (doc: Y.Doc, frame: string, panel: string) => render(<AdSheetPanel doc={doc} frameId={frame} canvasId={CANVAS} source={SOURCE} program="x" pinned panelId={panel} />);
const composes = (calls: Call[]) => calls.filter((c) => c.url === `/api/makes/${AD}/brand-kit`).map((c) => c.body as AdComposeInput);

function pinnedSetup(doc: Y.Doc = createCanvasDoc()) {
  const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring square" }, LOCAL);
  const panel = pinLivePanel(doc, { libraryId: "ad", version: 1, source: SOURCE, targetIds: [frame], x: 1500, y: 0, name: "Layouts" }, LOCAL);
  return { doc, frame, panel };
}

function styledSetup() {
  const doc = createCanvasDoc(); const now = new Date().toISOString();
  const row = (id: string, makeType: string, frameId: string, spec: unknown, madeFrom: unknown[] = []) => ({ id, canvasId: CANVAS, frameId, makeType, title: "Make", status: "draft", itemId: null, rev: 3, outputs: [], madeFrom, spec, createdAt: now, updatedAt: now });
  const kitSpec = deriveBrandKit({ name: "Acme", sources: [], palette: ["#f2f6f8", "#0b2533", "#ff6a3d"] }).spec;
  const kitFrame = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 3000, y: 0, name: "Acme" }, LOCAL);
  layoutKit(doc, kitFrame, kitSpec); setFrameMake(doc, kitFrame, KIT, LOCAL);
  const { frame: ad, panel } = pinnedSetup(doc); const f = getFrame(doc, ad)!;
  const built = buildAdSpec({ frame: f, headline: "Old line", templateId: "poster", brand: { makeId: KIT, spec: kitSpec }, font: FONT });
  const { background, plan } = composeAd(built.spec, f);
  applyPlan(doc, ad, "ad.", background, NodePlanListSchema.parse(plan)); setFrameMake(doc, ad, AD, LOCAL);
  const calls = mockFetch((c) => {
    if (c.method === "GET" && c.url === `/api/makes/${AD}`) return Response.json({ make: row(AD, "ad", ad, built.spec, built.madeFrom) });
    if (c.method === "GET" && c.url === `/api/makes/${KIT}`) return Response.json({ make: row(KIT, "brand-kit", kitFrame, kitSpec) });
    if (c.url === `/api/makes/${AD}/brand-kit`) {
      const b = c.body as AdComposeInput;
      const spec = buildAdSpec({ frame: b, headline: b.headline, subline: b.subline, cta: b.cta, templateId: b.templateId, brand: b.brandMakeId === KIT ? { makeId: KIT, spec: kitSpec } : null, font: b.fontItemId === FONT.itemId ? FONT : null });
      return Response.json({ makeId: AD, spec: spec.spec, madeFrom: spec.madeFrom, plan: composeAd(spec.spec, b).plan, notes: [] });
    }
    return null;
  });
  return { doc, ad, kitFrame, panel, calls };
}

afterEach(() => { cleanup(); clearPicks(CANVAS); clearSheet(CANVAS); vi.unstubAllGlobals(); host = null; });

describe("ad sheet probe: style, locks, shared state, guard & freshness", () => {
  it("pinned sheet preserves kit/font on preview and apply, and refuses when kit frame is deleted", async () => {
    const { doc, ad, panel, calls } = styledSetup(); const bgBefore = getFrame(doc, ad)!.background;
    mount(doc, ad, panel);
    await waitFor(() => expect(host?.tiles.get("split")?.status).toBe("ready"));
    const json = JSON.stringify(host!.tiles.get("split"));
    expect([json.includes(FONT.family), json.toLowerCase().includes(bgBefore!.toLowerCase())]).toEqual([true, true]);
    act(() => host!.apply("split"));
    await waitFor(() => expect(composes(calls)).toHaveLength(1));
    expect(composes(calls)[0]).toMatchObject({ brandMakeId: KIT, fontItemId: FONT.itemId, headline: "Quiet light" });
    await waitFor(() => expect(frameChildren(doc, ad).find((n) => n.name === "ad.headline")).toMatchObject({ text: "Quiet light", fontItemId: FONT.itemId }));
    expect(getFrame(doc, ad)!.background).toBe(bgBefore);
    cleanup();

    const s2 = styledSetup(); remove(s2.doc, [s2.kitFrame], LOCAL);
    const before = frameChildren(s2.doc, s2.ad).map((n) => n.name);
    mount(s2.doc, s2.ad, s2.panel);
    await waitFor(() => expect(host?.blocked).toBeNull());
    act(() => host!.apply("split"));
    await waitFor(() => expect(host?.status).toMatch(/brand kit/i));
    expect([composes(s2.calls).length, frameChildren(s2.doc, s2.ad).map((n) => n.name)]).toEqual([0, before]);
  });

  it("blocks locked panels/mid-apply locks, syncs/undoes applied state, enforces guards & refreshes previews", async () => {
    mockFetch(); const locked = pinnedSetup(); setLocked(locked.doc, [locked.panel], true, LOCAL);
    mount(locked.doc, locked.frame, locked.panel);
    await waitFor(() => expect(host?.blocked).toBe("The panel is locked."));
    act(() => host!.apply("split")); await settle();
    expect(frameChildren(locked.doc, locked.frame)).toHaveLength(0);
    cleanup();

    for (const which of ["frame", "panel"] as const) {
      mockFetch(); const { doc, frame, panel } = pinnedSetup(); mount(doc, frame, panel);
      await waitFor(() => expect(host?.blocked).toBeNull());
      act(() => host!.apply("split")); setLocked(doc, [which === "frame" ? frame : panel], true, LOCAL);
      await settle();
      expect([frameChildren(doc, frame).length, getLivePanel(doc, panel)!.state.appliedTemplate]).toEqual([0, undefined]);
      cleanup(); vi.unstubAllGlobals();
    }

    mockFetch(); const { doc, frame, panel } = pinnedSetup();
    const undo = createUndoManager(doc, LOCAL); undo.stopCapturing(); mount(doc, frame, panel);
    await waitFor(() => expect(host?.blocked).toBeNull());
    act(() => host!.apply("split"));
    await waitFor(() => expect(frameChildren(doc, frame).some((n) => n.name === "ad.headline")).toBe(true));
    expect([getLivePanel(doc, panel)!.state, host!.applied]).toEqual([expect.objectContaining({ appliedTemplate: "split", appliedFrameId: frame }), "split"]);
    cleanup();
    const peer = new Y.Doc(); Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc)); mount(peer, frame, panel);
    await waitFor(() => expect(host?.applied).toBe("split"));
    undo.undo();
    expect([frameChildren(doc, frame).filter((n) => n.name.startsWith("ad.")).length, getLivePanel(doc, panel)!.state.appliedTemplate]).toEqual([0, undefined]);
    cleanup();

    const calls = mockFetch(); const gdoc = createCanvasDoc();
    const [a, b] = [createFrame(gdoc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring square" }, LOCAL), createFrame(gdoc, { makeType: "ad", presetId: "ad-portrait", x: 2000, y: 0, name: "Spring portrait" }, LOCAL)];
    proposeSheet(CANVAS, { libraryId: "ad", version: 1, source: SOURCE, frameId: a, frameName: "Spring square", inputs: { headline: "Quiet light", subline: "", cta: "", templateId: null, backgroundItemId: "fx-photo", componentItemIds: [], colors: "auto", fontItemId: "auto" } });
    const view = render(<AdPanel canvasId={CANVAS} doc={gdoc} frame={getFrame(gdoc, b)!} selectedNodeIds={[b]} />);
    await waitFor(() => expect(host).not.toBeNull());
    act(() => host!.apply("split")); await settle();
    expect([frameChildren(gdoc, a).length, frameChildren(gdoc, b).length, calls.filter((c) => c.url === "/api/makes").length, screen.getByTestId("probe").textContent]).toEqual([0, 0, 0, expect.stringContaining("Made for “Spring square”")]);
    view.rerender(<AdPanel canvasId={CANVAS} doc={gdoc} frame={getFrame(gdoc, a)!} selectedNodeIds={[a]} />);
    await waitFor(() => expect(host?.blocked).toBeNull());
    act(() => host!.apply("poster")); await settle();
    expect(frameChildren(gdoc, a)).toHaveLength(0);
    act(() => host!.apply("split"));
    await waitFor(() => expect(frameChildren(gdoc, a).some((n) => n.name === "ad.headline")).toBe(true));
    cleanup();

    mockFetch(); const fresh = pinnedSetup(); mount(fresh.doc, fresh.frame, fresh.panel);
    await waitFor(() => expect(host?.tiles.get("split")?.status).toBe("ready"));
    expect(JSON.stringify(host?.tiles.get("split"))).not.toContain("Fresh subline");
    const f = getFrame(fresh.doc, fresh.frame)!;
    const ad = composeAd(buildAdSpec({ frame: f, headline: "Quiet light", subline: "Fresh subline", templateId: "poster" }).spec, f);
    act(() => void applyPlan(fresh.doc, fresh.frame, "ad.", ad.background, NodePlanListSchema.parse(ad.plan)));
    await waitFor(() => expect(JSON.stringify(host?.tiles.get("split"))).toContain("Fresh subline"));
  });
});
