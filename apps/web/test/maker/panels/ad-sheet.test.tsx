import { LOCAL, addShape, createCanvasDoc, createFrame, frameChildren, getFrame, setFrameMake, setLocked } from "@stash/doc";
import { buildAdSpec, composeAd } from "@stash/maker/ad";
import { deriveBrandKit } from "@stash/maker/brand";
import { NodePlanListSchema } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adSheetSource } from "@/genui/lib/ad/source";
import { applyPlan } from "@/maker/brand/apply";
import { markKitEdited } from "@/maker/brand/kit-edits";
import { readAd } from "@/maker/brand/read";
import { layoutKit } from "@/maker/brand/use-brand-kit";
import { Panel as AdPanel } from "@/maker/panels/ad";
import { clearSheet, getSheet, markApplied, proposeSheet, sheetBlock, sheetTemplates } from "@/maker/panels/ad-sheet";
import { Panel as BoardPanel } from "@/maker/panels/board";
import { addPick, clearPicks } from "@/maker/picks";
import { mockFetch } from "../brand/helpers";

const CANVAS = "c-sheet";
const MAKE = "m_" + "f".repeat(32);
const baseInputs = { headline: "Quiet light", subline: "", cta: "", templateId: null, backgroundItemId: "fx-photo", componentItemIds: [] as string[], colors: "auto", fontItemId: "auto" };
const sheet = (frameId: string, extra: Partial<typeof baseInputs> = {}, source = adSheetSource("Quiet light", ["overlay", "split", "inset"])) =>
  proposeSheet(CANVAS, { libraryId: "ad", version: 1, source, frameId, frameName: "Spring square", inputs: { ...baseInputs, ...extra } });
const snapshot = (doc: ReturnType<typeof createCanvasDoc>, id: string) => JSON.stringify({ frame: getFrame(doc, id), kids: frameChildren(doc, id) });
const renderAd = (doc: ReturnType<typeof createCanvasDoc>, id: string) => render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} />);
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const change = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const val = (id: string) => (screen.getByTestId(id) as HTMLSelectElement).value;
const setup = () => {
  const doc = createCanvasDoc();
  return { doc, a: createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring square" }, LOCAL), b: createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 2000, y: 0, name: "Spring portrait" }, LOCAL) };
};

function storedAd(getMake?: () => Promise<Response>) {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
  const f = getFrame(doc, frameId)!;
  const built = buildAdSpec({ frame: f, headline: "Old", templateId: "poster", palette: { itemId: "fx-pal", colors: ["#101010", "#f0f0f0", "#ff3300"] }, font: { itemId: "fx-font", family: "Brand Serif" } });
  const ad = composeAd(built.spec, f);
  applyPlan(doc, frameId, "ad.", ad.background, NodePlanListSchema.parse(ad.plan));
  setFrameMake(doc, frameId, MAKE, LOCAL);
  const now = new Date(0).toISOString();
  const make = { id: MAKE, canvasId: CANVAS, frameId, makeType: "ad", title: "Ad", status: "draft", itemId: null, rev: 1, outputs: [], madeFrom: built.madeFrom, spec: built.spec, createdAt: now, updatedAt: now };
  const calls = mockFetch((c) => {
    if (c.url === `/api/makes/${MAKE}` && c.method === "GET") return (getMake ? getMake() : Response.json({ make })) as Response;
    if (c.url === `/api/makes/${MAKE}/brand-kit`) return Response.json({ makeId: MAKE, spec: built.spec, madeFrom: built.madeFrom, plan: ad.plan, notes: [] });
    return c.url === "/api/makes/ad-specs" ? Response.json({ stored: [{ makeId: MAKE, rev: 2 }] }) : null;
  });
  renderAd(doc, frameId);
  return { make, brandCalls: () => calls.filter((c) => c.url.endsWith("/brand-kit")) };
}

beforeEach(() => { mockFetch(); addPick(CANVAS, { itemId: "fx-photo", part: null, role: "background" }); });
afterEach(() => { cleanup(); clearPicks(CANVAS); clearSheet(CANVAS); vi.unstubAllGlobals(); });

describe("ad contact sheet, reopen, style & board switch", () => {
  it.each([
    [{ width: 1080, height: 1080 }, ["overlay", "split", "inset"]],
    [{ width: 1920, height: 1080 }, ["split", "overlay", "inset"]],
    [{ width: 1600, height: 400 }, ["split", "inset", "poster"]],
  ])("sheetTemplates picks three layouts for %o", (size, expected) => expect(sheetTemplates(size)).toEqual(expected));

  it("guards unsaved kit edits and missing headline/background, compares/applies layouts, and disables on frame B", async () => {
    const { doc, a, b } = setup();
    const kit = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 2000, name: "Kit" }, LOCAL);
    setFrameMake(doc, kit, "m_" + "a".repeat(32), LOCAL);
    layoutKit(doc, kit, deriveBrandKit({ name: "Kit", sources: [], palette: ["#ff0000", "#111111", "#eeeeee"] }).spec);
    markKitEdited(doc, kit);
    renderAd(doc, a); change("ad-headline", "Quiet light"); change("ad-colors", `kit:${kit}`);
    expect([(screen.getByTestId("ad-sheet-compare") as HTMLButtonElement).disabled, screen.getByTestId("ad-sheet-hint").textContent]).toEqual([true, "Use Save to make on the kit before comparing layouts."]);
    cleanup(); clearPicks(CANVAS);

    const s2 = setup(); renderAd(s2.doc, s2.a);
    expect((screen.getByTestId("ad-sheet-compare") as HTMLButtonElement).disabled).toBe(true);
    change("ad-headline", "Quiet light");
    expect(screen.getByTestId("ad-sheet-hint").textContent).toBe("Pick a Background to compare three layouts.");
    cleanup(); addPick(CANVAS, { itemId: "fx-photo", part: null, role: "background" });

    const beforeB = snapshot(s2.doc, s2.b);
    const view = renderAd(s2.doc, s2.a);
    change("ad-headline", "Quiet light"); click("ad-sheet-compare");
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    const thumbs = screen.getAllByTestId("ad-sheet-thumb");
    expect([new Set(thumbs.map((t) => t.innerHTML)).size, thumbs.every((t) => t.textContent?.includes("Quiet light") && !!t.querySelector("img")), frameChildren(s2.doc, s2.a).length]).toEqual([3, true, 0]);

    click("ad-sheet-apply-split");
    await waitFor(() => expect(readAd(s2.doc, s2.a).templateId).toBe("split"));
    await waitFor(() => expect(screen.getByTestId("ad-sheet-applied")).toBeTruthy());
    expect([frameChildren(s2.doc, s2.a).filter((n) => n.name === "ad.headline").length, getSheet(CANVAS)?.applied, screen.getByTestId("ad-template-split").getAttribute("aria-checked"), snapshot(s2.doc, s2.b)]).toEqual([1, "split", "true", beforeB]);

    click("ad-sheet-apply-inset");
    await waitFor(() => expect(readAd(s2.doc, s2.a).templateId).toBe("inset"));
    change("ad-headline", "Louder light"); click("ad-compose");
    await waitFor(() => expect(readAd(s2.doc, s2.a)).toMatchObject({ headline: "Louder light", templateId: "inset" }));

    view.rerender(<AdPanel canvasId={CANVAS} doc={s2.doc} frame={getFrame(s2.doc, s2.b)!} selectedNodeIds={[s2.b]} />);
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    expect([screen.getByTestId("agent-generated-block").getAttribute("data-sheet-frame"), screen.getByTestId("ad-sheet-target").textContent, screen.queryByRole("alert")]).toEqual(["other", "Spring square", null]);
    for (const t of ["overlay", "split", "inset"]) expect((screen.getByTestId(`ad-sheet-apply-${t}`) as HTMLButtonElement).disabled).toBe(true);
    const ref = { frameId: a, frameName: "Spring square" };
    expect([sheetBlock(doc, ref, a), sheetBlock(doc, ref, b)]).toEqual([null, expect.stringContaining("Made for “Spring square”")]);
    setLocked(doc, [a], true, LOCAL);
    expect([sheetBlock(doc, ref, a), sheetBlock(doc, { frameId: "gone", frameName: "Old frame" }, b)]).toEqual([expect.stringContaining("locked"), expect.stringContaining("“Old frame” is gone")]);
  });

  it("handles failed compose, unreadable program rebuild, store isolation, reopen, stored style read & board switch", async () => {
    const { doc, a } = setup();
    sheet(a, { colors: "kit:gone" }); renderAd(doc, a);
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    click("ad-sheet-apply-split");
    await waitFor(() => expect(screen.getByTestId("ad-sheet-status").textContent).toBe("That brand kit frame no longer holds a kit."));
    expect([getSheet(CANVAS)?.applied, frameChildren(doc, a).length]).toEqual([null, 0]);
    cleanup();

    sheet(a, {}, 'root = Html("<img>")'); renderAd(doc, a);
    expect(screen.getByTestId("ad-sheet-unavailable").textContent).toContain("Contact sheet unavailable.");
    change("ad-headline", "Quiet light"); click("ad-sheet-rebuild");
    await waitFor(() => expect(screen.getAllByTestId("ad-sheet-thumb")).toHaveLength(3));
    const [first, second] = [sheet("frame-a"), sheet("frame-b")];
    markApplied(CANVAS, first.seq, "split"); expect(getSheet(CANVAS)?.applied).toBeNull();
    markApplied(CANVAS, second.seq, "inset"); expect(getSheet(CANVAS)?.applied).toBe("inset");
    const ids = ["fx-logo"];
    const made = sheet("f", { componentItemIds: ids }, adSheetSource("A", ["overlay", "split", "inset"]));
    ids.push("other"); expect(made.inputs.componentItemIds).toEqual(["fx-logo"]);
    cleanup();

    const s = setup(); const v1 = renderAd(s.doc, s.a);
    change("ad-headline", "Quiet light"); await act(async () => click("ad-compose"));
    await waitFor(() => expect(readAd(s.doc, s.a).backgroundItemId).toBe("fx-photo"));
    v1.unmount(); clearPicks(CANVAS); renderAd(s.doc, s.a);
    await waitFor(() => expect(screen.getByTestId("ad-bg-fx-photo").getAttribute("aria-label")).toBe("Dune photo (Background)"));
    cleanup();

    const { brandCalls } = storedAd();
    await waitFor(() => expect(val("ad-colors")).toBe("item:fx-pal"));
    expect(val("ad-font")).toBe("fx-font");
    change("ad-headline", "New"); await act(async () => click("ad-compose"));
    await waitFor(() => expect(brandCalls()).toHaveLength(1));
    expect(brandCalls()[0]!.body).toMatchObject({ action: "compose-ad", headline: "New", paletteItemId: "fx-pal", fontItemId: "fx-font" });
    cleanup();

    let answer!: (r: Response) => void;
    const g = storedAd(() => new Promise<Response>((r) => (answer = r)));
    change("ad-headline", "Early");
    await act(async () => click("ad-compose"));
    await act(async () => fireEvent.keyDown(screen.getByTestId("ad-headline"), { key: "Enter" }));
    await act(async () => click("ad-template-split"));
    await new Promise((r) => setTimeout(r, 30));
    expect([g.brandCalls().length, screen.queryByTestId("ad-sheet-compare")]).toEqual([0, null]);
    await act(async () => answer(Response.json({ make: g.make })));
    await waitFor(() => expect(val("ad-colors")).toBe("item:fx-pal"));
    await act(async () => click("ad-compose"));
    await waitFor(() => expect(g.brandCalls()).toHaveLength(1));
    cleanup();

    storedAd(async () => Response.json({ error: "down" }, { status: 500 }));
    await waitFor(() => expect(screen.getByTestId("ad-style-error").textContent).toMatch(/colours and font could not be read/));
    cleanup();

    let answer2!: (r: Response) => void;
    const g2 = storedAd(() => new Promise<Response>((r) => (answer2 = r)));
    change("ad-colors", "auto");
    await act(async () => answer2(Response.json({ make: g2.make })));
    await waitFor(() => expect(val("ad-font")).toBe("fx-font"));
    expect(val("ad-colors")).toBe("auto");
    cleanup();

    vi.stubGlobal("fetch", async () => Response.json({ items: [], pageInfo: { nextCursor: null, total: 0 } }));
    const bdoc = createCanvasDoc();
    const [ba, bb] = [createFrame(bdoc, { makeType: "board", width: 800, height: 600, x: 0, y: 0, name: "A" }, LOCAL), createFrame(bdoc, { makeType: "board", width: 800, height: 600, x: 2000, y: 0, name: "B" }, LOCAL)];
    for (const f of [ba, bb]) addShape(bdoc, { frameId: f, x: 10, y: 10, width: 50, height: 50, shape: "rect" }, LOCAL);
    const Panel = BoardPanel!; const qc = new QueryClient();
    const bview = (id: string) => <QueryClientProvider client={qc}><Panel canvasId="c-board" doc={bdoc} frame={getFrame(bdoc, id)!} selectedNodeIds={[id]} /></QueryClientProvider>;
    const br = render(bview(ba));
    click("maker-board-layout-grid");
    expect(screen.getByTestId("maker-board-note").textContent).toMatch(/Grid: 1 layer placed/);
    br.rerender(bview(bb));
    expect(screen.queryByTestId("maker-board-note")).toBeNull();
  });
});
