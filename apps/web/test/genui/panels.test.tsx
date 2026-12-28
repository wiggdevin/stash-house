import { createCanvasDoc, createFrame, frameChildren, getLivePanel, LOCAL, pinLivePanel } from "@stash/doc";
import { ChatEventSchema, mediaUrl, type ChatEvent, type ChatRequest } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { registerPinHost } from "@/genui/canvas/pin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { panelKind, PanelStream, panelRules } from "@/agent-server/genui";
import { applyEvent, newAssistantTurn, turnsFromMessages } from "@/agent-ui/thread";
import { ResultCardActionsContext } from "@/agent-ui/thread/actions";
import { GeneratedBlock, PanelAnswer, PanelCanvas } from "@/genui";
import { livePanelTitle } from "@/genui/canvas/program";
import { dispatchIntent } from "@/genui/intents";
import ChatRenderer, { ItemGridCards, itemGridProps, itemsLabel } from "@/genui/lib/chat/library";
import { chatProgram, panelProgram } from "@/genui/lib/chat/source";
import { TRAY_SOURCE, trayLibraryId, trayVersion } from "@/genui/lib/tray/source";
import { inCanvas, mountLivePanel, stubNotFoundFetch } from "./helpers";

const router = { push: vi.fn(), refresh: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/canvas/main" }));
beforeEach(() => { stubNotFoundFetch(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); router.push.mockReset(); });

const PALETTE = 'root = Palette("Reef", ["#FF6655", "#113344"])';
const AD = 'root = AdContactSheet("Quiet light", ["overlay", "split", "poster"])';
const CAMPAIGN = 'root = CampaignBrief("Spring drop", ["frame_sq", "frame_st"], "Old light", "New season", "Shop now")';
const DIRECTION = 'root = Direction("Editorial index", ["#0E0E0E","#F97316","#FDFDFD"], "", "editorial-index", ["ref-a","ref-b"])';
const panel = { libraryId: "chat", version: 1, source: PALETTE };

describe("chat library, gate & routing", () => {
  it("rejects malformed/foreign sources and enforces library/version gate", () => {
    for (const bad of [
      'root = Html("<img>")', 'root = Palette("X", ["red"])', 'root = CampaignBrief("A", 2)', 'root = CampaignBrief("<script>")',
      'root = CampaignBrief("X")\nextra = Query("url")', 'root = CampaignBrief(@fetch())', 'root = Palette("X", ["#111111"], "extra")',
      'root = CampaignBrief("x")\n]]>openui:scripts', 'root = Palette("X", '.padEnd(20200, " "),
    ]) {
      expect(chatProgram(bad, false)).toBeNull();
      const ui = render(<GeneratedBlock {...panel} source={bad} />);
      expect(screen.queryByText("Apply to selected frame")).toBeNull();
      expect(screen.getByText("Rebuild")).toBeTruthy();
      ui.unmount();
    }
    expect(panelProgram({ libraryId: "chat", version: 1, source: PALETTE }, false)?.library).toBe("chat");
    expect(panelProgram({ libraryId: "ad", version: 1, source: AD }, false)).toEqual({ library: "ad", program: 'root = AdContactSheet("Quiet light", ["overlay","split","poster"])' });
    expect(panelProgram({ libraryId: "direction", version: 1, source: DIRECTION }, false)?.library).toBe("direction");
    expect(panelProgram({ libraryId: "campaign", version: 1, source: CAMPAIGN }, false)?.library).toBe("campaign");
    expect(panelProgram({ libraryId: "chat", version: 1, source: 'root = CampaignBrief("Reef cleanup")' }, false)?.program).toBe('root = CampaignBriefForm("Reef cleanup")');
    for (const [lib, ver, src, live] of [
      ["ad", 2, AD, false], ["chat", 1, AD, false], ["ad", 1, PALETTE, false], [trayLibraryId, trayVersion, TRAY_SOURCE, false],
      ["campaign", 1, CAMPAIGN, true], ["campaign", 2, CAMPAIGN, false], ["ad", 1, AD, true], ["direction", 1, DIRECTION, true],
    ] as [string, number, string, boolean][]) expect(panelProgram({ libraryId: lib, version: ver, source: src }, live)).toBeNull();
    expect([livePanelTitle({ libraryId: "ad", version: 1, source: AD }), livePanelTitle({ libraryId: "direction", version: 1, source: DIRECTION }), livePanelTitle({ libraryId: "campaign", version: 1, source: CAMPAIGN })]).toEqual(["Quiet light", "Editorial index", "Spring drop"]);
  });

  it("PanelStream, panelRules, and closed intent dispatch", () => {
    let turn = newAssistantTurn("t");
    const stored: ChatEvent[] = [];
    const stream = new PanelStream("Palette", (raw, final) => {
      const event = ChatEventSchema.parse(JSON.parse(JSON.stringify(raw)));
      turn = applyEvent(turn, event);
      if (final) stored.push(event);
    }, () => { throw new Error("Unexpected"); });
    stream.delta(PALETTE.slice(0, 32));
    stream.delta(PALETTE.slice(32));
    stream.finish("");
    expect(stored).toEqual([{ type: "panel", ...panel }]);
    const [replayed] = turnsFromMessages([{ id: "t", conversationId: "c", role: "assistant", text: "", events: stored, context: null, createdAt: "2026-12-08T00:00:00Z" }]);
    expect(replayed?.role === "assistant" && replayed.parts).toEqual(turn.parts);

    const publish = vi.fn(), fail = vi.fn();
    new PanelStream("CampaignBrief", publish, fail).finish(PALETTE);
    expect(publish).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledOnce();

    const req: ChatRequest = { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: ["make a campaign"] }, message: "hi" };
    expect(panelRules(req)).toEqual([]);
    expect(panelRules({ ...req, message: "make a campaign" }).join(" ")).toContain("CampaignBriefForm(");
    expect(panelRules({ ...req, message: "Campaign brief:\nObjective: create a campaign" })).toEqual([]);

    const host = { doc: null, frameId: null, answer: vi.fn() };
    for (const bad of [{ kind: "delete" }, { kind: "constructor" }, { kind: "answer", message: "send me" }, { kind: "answer", objective: "x", audience: "y", url: "external" }, { kind: "apply_palette", frameId: "x", swatches: ["#111111"] }]) {
      expect(() => dispatchIntent(bad, host)).toThrow();
    }
    expect(host.answer).not.toHaveBeenCalled();
  });

  it("Palette streams inertly, applies once with local-user origin, deduplicates on remount & keeps design tokens", async () => {
    const doc = createCanvasDoc(), frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const show = (source: string, live: boolean) => <PanelCanvas.Provider value={{ doc, frameId }}><GeneratedBlock {...panel} source={source} live={live} /></PanelCanvas.Provider>;
    const ui = render(show(PALETTE.slice(0, -7), true));
    expect(screen.queryByTestId("genui-pin-to-canvas")).toBeNull();
    const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Apply to selected frame" });
    expect(button.disabled).toBe(true);
    ui.rerender(show(PALETTE, false));
    expect((await screen.findByTestId("genui-made-by")).textContent).toBe("Made by the agent · Reef");
    expect(screen.getByTestId("genui-made-by").className).toContain("text-xs");
    expect(screen.getAllByTestId("genui-swatch").every((s) => s.classList.contains("inner-rim"))).toBe(true);
    expect([...button.classList]).toEqual(expect.arrayContaining(["bg-white", "text-black"]));
    expect(screen.getByTestId("genui-pin-to-canvas").closest("[data-testid=agent-generated-block]")).toBeTruthy();

    const origins: unknown[] = [];
    doc.on("update", (_u, origin) => origins.push(origin));
    fireEvent.click(button); fireEvent.click(button);
    expect(origins).toEqual(["local-user"]);
    expect(frameChildren(doc, frameId).filter((c) => c.type === "swatch")).toHaveLength(2);
    expect(screen.getByTestId("agent-generated-block").textContent!.split("Palette applied").length - 1).toBe(1);
    ui.unmount();

    const ui2 = render(show(PALETTE, false));
    fireEvent.click(await screen.findByRole("button", { name: "Apply to selected frame" }));
    expect(frameChildren(doc, frameId).filter((c) => c.type === "swatch")).toHaveLength(2);
    ui2.unmount(); doc.destroy();
  });

  it("says why a panel cannot be pinned without a canvas", async () => {
    render(<GeneratedBlock {...panel} source={PALETTE} />);
    const pin = screen.getByTestId("genui-pin-to-canvas");
    expect(pin.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(pin);
    expect(await screen.findByText("Open a canvas to pin this panel.")).toBeTruthy();
    act(() => pin.focus());
    let close = () => {};
    act(() => { close = registerPinHost({ doc: createCanvasDoc(), frameId: () => null, viewCentre: () => ({ x: 0, y: 0 }), select: () => {}, nodeEl: () => null, reveal: () => {} }); });
    expect(screen.queryByText("Open a canvas to pin this panel.")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("genui-pin-to-canvas"));
    act(close);
  });

  it("CampaignBriefForm submits once, and GeneratedBlock routes ad/direction/campaign/tray & pinned labels", async () => {
    const send = vi.fn();
    render(<PanelAnswer.Provider value={send}><GeneratedBlock {...panel} source='root = CampaignBrief("Reef cleanup")' /></PanelAnswer.Provider>);
    expect((await screen.findByTestId("genui-made-by")).textContent).toBe("Made by the agent · Reef cleanup");
    const obj = screen.getByLabelText("Campaign objective");
    expect(obj.closest("fieldset")!.className).toMatch(/\bmin-w-0\b/);
    fireEvent.change(obj, { target: { value: "Invite divers" } });
    fireEvent.change(screen.getByLabelText("Audience"), { target: { value: "Residents" } });
    const submit = screen.getByText("Send brief");
    fireEvent.click(submit); fireEvent.click(submit);
    expect(send.mock.calls).toEqual([["Campaign brief:\nObjective: Invite divers\nAudience: Residents"]]);
    cleanup();

    const doc = createCanvasDoc(), frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    inCanvas(doc, <GeneratedBlock libraryId="ad" version={1} source={AD} />, { frameId: frame });
    expect((await screen.findByTestId("ad-sheet-target")).textContent).toBe("Spring ad");
    expect(screen.getByTestId("genui-pin-to-canvas")).toBeTruthy();
    cleanup();
    inCanvas(doc, <GeneratedBlock libraryId="ad" version={1} source={AD} />);
    expect((await screen.findByTestId("ad-sheet-status")).textContent).toBe("Select an ad frame to compare these layouts.");
    cleanup();
    inCanvas(null, <GeneratedBlock libraryId="direction" version={1} source={DIRECTION} />);
    expect(await screen.findByTestId("direction-panel")).toBeTruthy();
    expect(screen.getByTestId("genui-pin-to-canvas")).toBeTruthy();
    cleanup();
    inCanvas(null, <GeneratedBlock libraryId="campaign" version={1} source={CAMPAIGN} />);
    const preview = await screen.findByTestId("campaign-preview");
    expect(preview.textContent).toContain("Campaign · Spring drop");
    expect(preview.textContent).not.toMatch(/frame_/);
    cleanup();
    inCanvas(null, <GeneratedBlock libraryId={trayLibraryId} version={trayVersion} source={TRAY_SOURCE} />);
    await waitFor(() => expect(document.body.textContent).not.toBe(""));
    expect(screen.queryByTestId("genui-pin-to-canvas")).toBeNull();
    cleanup();

    const frames = new Map([[frame, { type: "frame", id: frame, name: "Spring ad", locked: false } as never]]);
    for (const [lib, src, testId, text] of [["chat", PALETTE, null, "Apply to Spring ad"], ["direction", DIRECTION, "direction-apply", "Apply to Spring ad"], ["ad", AD, "ad-sheet-target", "Spring ad"]] as const) {
      const id = pinLivePanel(doc, { libraryId: lib, version: 1, source: src, targetIds: [frame], x: 300, y: 0, name: "P" }, LOCAL);
      const ui = mountLivePanel(doc, getLivePanel(doc, id)!, { frames });
      expect((testId ? await screen.findByTestId(testId) : await screen.findByRole("button", { name: text })).textContent).toBe(text);
      ui.unmount();
    }
  });
});

describe("ItemGrid", () => {
  const img = { ...FIXTURES.image, cover: { media: { root: "library" as const, path: "p/a.jpg" }, width: 400, height: 500 } };
  const other = { ...FIXTURES.image, id: "lib_second", title: "Second" };

  it("validates itemIds, streaming, loading placeholders, itemsLabel, and Rebuild routing", () => {
    expect([chatProgram('root = ItemGrid(["a1", "b_2"])', false), chatProgram('root = ItemGrid(["a1", "b', true), chatProgram('root = ItemGrid(["a1"])', true)]).toEqual(['root = ItemGrid(["a1","b_2"])', null, 'root = ItemGrid(["a1"])']);
    for (const bad of ["root = ItemGrid([])", 'root = ItemGrid("a1")', 'root = ItemGrid(["<img src=x>"])', 'root = ItemGrid(["a"], "Title")', `root = ItemGrid(${JSON.stringify(Array.from({ length: 25 }, (_, i) => `i${i}`))})`]) expect(chatProgram(bad, false)).toBeNull();
    expect(itemGridProps.safeParse({ itemIds: ["a"], cover: "https://evil.example" }).success).toBe(false);
    expect([itemsLabel(0), itemsLabel(1), itemsLabel(4)]).toEqual(["0 items", "1 item", "4 items"]);

    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<ItemGridCards itemIds={["a", "b", "c", "a"]} />);
    expect(screen.getByTestId("genui-item-grid-loading").querySelectorAll("[aria-hidden].aspect-square")).toHaveLength(3);
    cleanup();

    const answer = vi.fn();
    render(<PanelAnswer.Provider value={answer}><GeneratedBlock libraryId="chat" version={1} source="root = ItemGrid(42)" /></PanelAnswer.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "Rebuild" }));
    expect(panelKind({ scope: { type: "library" }, message: answer.mock.calls[0]![0] as string, context: { surface: "library", selectedNodeIds: [], itemIds: [] } } as unknown as ChatRequest)).toBe("ItemGrid");
  });

  it("renders ResultCards with server title/cover, Hover, Open, Place, Place all & Save", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === `/api/items/${encodeURIComponent(img.id)}` ? Response.json({ item: img }) : url === `/api/items/${other.id}` ? Response.json({ item: other }) : url === "/api/boards" ? Response.json({ boards: [] }) : new Response("{}", { status: 404 })));
    const place = vi.fn(), hover = vi.fn();
    render(<QueryClientProvider client={new QueryClient()}><ResultCardActionsContext.Provider value={{ place, hover }}><ChatRenderer program={`root = ItemGrid(${JSON.stringify([img.id, other.id, "missing_1"])})`} live={false} /></ResultCardActionsContext.Provider></QueryClientProvider>);
    const cards = within(await screen.findByRole("grid", { name: "Items from the agent" })).getAllByTestId("agent-result-card");
    expect(cards.map((c) => c.dataset.itemId)).toEqual([img.id, other.id]);
    expect([cards[0]!.querySelector("img")?.getAttribute("src"), cards[0]!.querySelector("img")?.dataset.original]).toEqual([`${mediaUrl(img.cover.media)}?w=640`, mediaUrl(img.cover.media)]);
    fireEvent.pointerEnter(cards[0]!); expect(hover).toHaveBeenCalledWith(expect.objectContaining({ itemId: img.id }));
    fireEvent.click(within(cards[0]!).getByTestId("agent-result-open")); expect(router.push).toHaveBeenCalledWith(`/i/${encodeURIComponent(img.id)}`, { scroll: false });
    fireEvent.click(within(cards[1]!).getByTestId("agent-result-place")); expect(place).toHaveBeenCalledWith(expect.objectContaining({ itemId: other.id }));
    expect(screen.getByTestId("agent-result-place-all")).toBeTruthy();
    fireEvent.click(within(cards[0]!).getByTestId("agent-result-save"));
    expect(await screen.findByTestId("agent-save-picker")).toBeTruthy();
  });
});
