import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, getLivePanel, listItemNodes, listLivePanels, LIVE_PANEL_SIZE, LOCAL, pinLivePanel, remove, setLocked } from "@stash/doc";
import { FRAME_CHILDREN_MAX } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { edgeFadeOfY, fadeMaskY } from "@/canvas/useEdgeFade";
import { actOnLivePanel } from "@/genui/canvas/intents";
import { targetLine } from "@/genui/canvas/LivePanelNode";
import { pinFrameFor, pinGeneratedPanel, pinHostReady, PINNED_HEIGHT, pinnedSize } from "@/genui/canvas/pin";
import { PinToCanvasButton } from "@/genui/canvas/PinToCanvasButton";
import { GeneratedBlock } from "@/genui/GeneratedBlock";
import { adSheetBlock } from "@/maker/panels/ad-sheet-panel";
import { mountLivePanel, rect, renderCanvasHost, stubNotFoundFetch } from "../helpers";

const PALETTE = 'root = Palette("Tidewater", ["#0B3D4F", "#F2E8D5", "#C2563A"])';
const BRIEF = 'root = CampaignBrief("Spring launch")';
let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => { fetchSpy = stubNotFoundFetch(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function seeded(source = PALETTE) {
  const doc = createCanvasDoc(), frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: -600, y: 0, name: "Spring ad" }, LOCAL);
  const panel = pinLivePanel(doc, { libraryId: "chat", version: 1, source, targetIds: [frame], x: 300, y: 0, name: "Tidewater" }, LOCAL);
  return { doc, frame, panel };
}
const agentCalls = () => fetchSpy.mock.calls.filter(([u]) => String(u).includes("/api/agent")).length;

describe("live panels: unit contracts", () => {
  it("pinnedSize, edgeFadeY, plain wording, page-view & full-frame guards", () => {
    expect(pinnedSize('root = Palette("Tidewater", ["#0B3D4F"])')).toEqual({ width: 360, height: PINNED_HEIGHT.Palette });
    expect(pinnedSize('root = AdContactSheet("Quiet", ["split"])').height).toBe(PINNED_HEIGHT.AdContactSheet);
    expect(pinnedSize('root = ItemGrid(["a"])').height).toBe(PINNED_HEIGHT.ItemGrid);
    expect(pinnedSize('title = "x"\nroot = Direction("x", [], "", "editorial-index", [])').height).toBe(PINNED_HEIGHT.Direction);
    expect(pinnedSize("")).toEqual(LIVE_PANEL_SIZE);
    expect(edgeFadeOfY({ scrollTop: 0, scrollHeight: 300, clientHeight: 300 })).toEqual({ start: false, end: false });
    expect(edgeFadeOfY({ scrollTop: 150, scrollHeight: 600, clientHeight: 300 })).toEqual({ start: true, end: true });
    expect(fadeMaskY({ start: false, end: true })?.maskImage).toContain("calc(100% - 24px), transparent");

    const doc = createCanvasDoc(), frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    const free = getLivePanel(doc, pinLivePanel(doc, { libraryId: "chat", version: 1, source: "x", targetIds: [], x: 900, y: 0, name: "P" }, LOCAL))!;
    const tied = getLivePanel(doc, pinLivePanel(doc, { libraryId: "chat", version: 1, source: "x", targetIds: [frameId], x: 900, y: 600, name: "Q" }, LOCAL))!;
    const DEV = /\bbound\b|\btarget\b|f_[0-9a-z]|p_[0-9a-z]/i;
    const lines = [targetLine(free, null), targetLine(tied, null), targetLine(tied, { id: frameId, name: "Spring ad", locked: true } as never)];
    expect(lines).toEqual(["No frame to apply to", "Its frame was deleted", "Its frame is locked"]);
    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Home", x: 0, y: 1200 }, LOCAL);
    const reasons = [adSheetBlock(doc, null, true), adSheetBlock(doc, "f_gone", true), adSheetBlock(doc, site, true)];
    expect(reasons).toEqual(["No ad frame to apply to", "Its frame was deleted", "These layouts apply to ad frames only"]);
    for (const s of [...lines, ...reasons]) expect(s).not.toMatch(DEV);

    const view = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "About", x: 1200, y: 0, makeId: `m_${"a".repeat(32)}`, sitePage: "about" }, LOCAL);
    const pvPanel = pinLivePanel(doc, { libraryId: "chat", version: 1, source: PALETTE, targetIds: [view], x: 900, y: 0, name: "T" }, LOCAL);
    expect(actOnLivePanel(doc, pvPanel, { kind: "apply_palette", swatches: ["#0B3D4F"] })).toBe("invalid");
    expect(getLivePanel(doc, pvPanel)!.state).toEqual({});

    const fullFrame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 2400, y: 0, name: "Full" }, LOCAL);
    for (let i = 0; i < FRAME_CHILDREN_MAX - 1; i++) addText(doc, { frameId: fullFrame, text: `t${i}`, width: 10, height: 10 }, LOCAL);
    const fPanel = pinLivePanel(doc, { libraryId: "chat", version: 1, source: PALETTE, targetIds: [fullFrame], x: 900, y: 0, name: "T" }, LOCAL);
    expect(actOnLivePanel(doc, fPanel, { kind: "apply_palette", swatches: ["#0B3D4F", "#F2E8D5"] })).toBe("full");
    expect(frameChildren(doc, fullFrame)).toHaveLength(FRAME_CHILDREN_MAX - 1);
    setLocked(doc, [frameId], true, LOCAL);
    expect([pinFrameFor(doc, frameId, []), pinFrameFor(doc, null, [tied.id]), pinFrameFor(doc, null, ["nope"])]).toEqual([frameId, frameId, null]);
  });

  it("rehydrates from node alone with zero requests and restores kept brief on remount", async () => {
    const { doc, panel } = seeded();
    mountLivePanel(doc, getLivePanel(doc, panel)!);
    expect(await screen.findByText("Tidewater")).toBeTruthy();
    expect(screen.getByText(/Made by the agent/).textContent).toBe("Made by the agent · Tidewater");
    expect(fetchSpy).not.toHaveBeenCalled();
    cleanup();

    const id = pinLivePanel(doc, { libraryId: "chat", version: 1, source: 'root = CampaignBriefForm("Spring launch")', targetIds: [], x: 0, y: 0, name: "Brief" }, LOCAL);
    const first = mountLivePanel(doc, getLivePanel(doc, id)!);
    const [objective, audience] = (await screen.findAllByRole("textbox")) as HTMLInputElement[];
    fireEvent.change(objective!, { target: { value: "Sell the spring drop" } });
    fireEvent.change(audience!, { target: { value: "Returning customers" } });
    fireEvent.click(screen.getByRole("button", { name: "Send brief" }));
    first.unmount();
    mountLivePanel(doc, getLivePanel(doc, id)!);
    expect(((await screen.findAllByRole("textbox")) as HTMLInputElement[]).map((i) => i.value)).toEqual(["Sell the spring drop", "Returning customers"]);
    expect(screen.getByTestId("canvas-live-panel-target").textContent).toBe("Brief kept on this panel");
  });
});

describe("live panels in CanvasHost", () => {
  it("applies palette once, handles deleted target, culls off-screen, and draws chip LOD", async () => {
    const { doc, frame, panel } = seeded();
    renderCanvasHost(doc);
    const node = screen.getByTestId(`canvas-live-panel-${panel}`);
    const apply = await within(node).findByRole("button", { name: "Apply to Spring ad" });
    expect(within(node).queryByTestId("canvas-live-panel-target")).toBeNull();
    fireEvent.click(apply);
    expect(getLivePanel(doc, panel)!.state).toEqual({ applied: ["#0b3d4f", "#f2e8d5", "#c2563a"], appliedTo: frame });
    expect(getFrame(doc, frame)!.background).not.toBeNull();
    await waitFor(() => expect((within(screen.getByTestId(`canvas-live-panel-${panel}`)).getByRole("button", { name: "Palette applied" }) as HTMLButtonElement).disabled).toBe(true));
    expect(agentCalls()).toBe(0);
    cleanup();

    const s2 = seeded();
    renderCanvasHost(s2.doc);
    const a2 = await within(screen.getByTestId(`canvas-live-panel-${s2.panel}`)).findByRole("button", { name: /Apply/ });
    act(() => remove(s2.doc, [s2.frame], LOCAL));
    expect(screen.getByTestId("canvas-live-panel-target").textContent).toBe("Its frame was deleted");
    expect((a2 as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    const s3 = seeded(), far = pinLivePanel(s3.doc, { libraryId: "chat", version: 1, source: PALETTE, targetIds: [], x: 50_000, y: 0 }, LOCAL);
    renderCanvasHost(s3.doc, 0.2);
    expect(screen.queryByTestId(`canvas-live-panel-${far}`)).toBeNull();
    expect(screen.getByTestId(`canvas-live-panel-${s3.panel}`).dataset.lod).toBe("chip");
  });

  it("moves, resizes with undo, handles wheel/touch scrolling, marquee select & Backspace", async () => {
    const { doc, panel } = seeded();
    renderCanvasHost(doc, 1);
    const host = screen.getByTestId("canvas-host"), node = screen.getByTestId(`canvas-live-panel-${panel}`);
    fireEvent.pointerDown(node, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 140, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 140, clientY: 80, pointerId: 1 });
    expect(getLivePanel(doc, panel)).toMatchObject({ left: 340, top: -20 });
    fireEvent.pointerDown(screen.getByTestId(`canvas-live-panel-resize-${panel}`), { button: 0, clientX: 0, clientY: 0, pointerId: 2 });
    fireEvent.pointerMove(host, { clientX: 40, clientY: 60, pointerId: 2 });
    fireEvent.pointerUp(host, { clientX: 40, clientY: 60, pointerId: 2 });
    expect(getLivePanel(doc, panel)).toMatchObject({ width: 400, height: 360 });
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(getLivePanel(doc, panel)).toMatchObject({ width: 360, height: 300, left: 340 });
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(getLivePanel(doc, panel)).toMatchObject({ left: 300, top: 0 });

    const world = () => screen.getByTestId("canvas-world").style.transform, body = node.querySelector<HTMLElement>("[data-panel-scroll]")!;
    Object.defineProperties(body, { scrollHeight: { configurable: true, value: 600 }, clientHeight: { configurable: true, value: 260 } });
    body.scrollTop = 0;
    const w1 = world();
    fireEvent.wheel(body, { deltaY: 40 });
    expect(world()).toBe(w1);
    fireEvent.wheel(body, { deltaY: -40 });
    expect(world()).not.toBe(w1);
    const at = { ...getLivePanel(doc, panel)! };
    fireEvent.pointerDown(body, { button: 0, pointerType: "touch", clientX: 100, clientY: 200, pointerId: 7 });
    fireEvent.pointerMove(host, { pointerType: "touch", clientX: 100, clientY: 120, pointerId: 7 });
    fireEvent.pointerUp(host, { pointerType: "touch", clientX: 100, clientY: 120, pointerId: 7 });
    expect(getLivePanel(doc, panel)).toMatchObject({ left: at.left, top: at.top });
    cleanup();

    const s2 = seeded(BRIEF);
    renderCanvasHost(s2.doc, 1);
    fireEvent.keyDown((await within(screen.getByTestId(`canvas-live-panel-${s2.panel}`)).findAllByRole("textbox"))[0]!, { key: "Backspace" });
    expect(getLivePanel(s2.doc, s2.panel)).not.toBeNull();
    const h2 = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(h2, { button: 0, clientX: 700, clientY: 200, pointerId: 3 });
    fireEvent.pointerMove(h2, { clientX: 1100, clientY: 600, pointerId: 3 });
    fireEvent.pointerUp(h2, { pointerId: 3 });
    fireEvent.keyDown(h2, { key: "Backspace" });
    expect(getLivePanel(s2.doc, s2.panel)).toBeNull();
  });

  it("pins once beside selected frame, chains second pin, flies ghost, reveals off-screen & handles ItemGrid/Campaign/phone", async () => {
    expect(pinHostReady()).toBe(false);
    expect(pinGeneratedPanel({ libraryId: "chat", version: 1, source: PALETTE })).toMatchObject({ ok: false, reason: "no-canvas" });
    const doc = createCanvasDoc(), frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    renderCanvasHost(doc, 0.25);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 600, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    render(<div data-testid="agent-generated-block"><PinToCanvasButton panel={{ libraryId: "chat", version: 1, source: PALETTE }} /></div>);
    screen.getByTestId("agent-generated-block").getBoundingClientRect = rect(360, 260);
    const btn = screen.getByTestId("genui-pin-to-canvas") as HTMLButtonElement;
    act(() => { btn.focus(); btn.click(); });
    expect(screen.getByTestId("genui-pinned").textContent).toBe("Pinned");
    expect(document.activeElement).toBe(screen.getByTestId("genui-view-on-canvas"));
    await waitFor(() => expect(document.querySelectorAll("[data-testid=file-in-ghost]")).toHaveLength(0), { timeout: 3000 });
    act(() => void pinGeneratedPanel({ libraryId: "chat", version: 1, source: BRIEF }));
    expect(listLivePanels(doc).map((p) => p.targetIds)).toEqual([[frame], [frame]]);
    act(() => remove(doc, listLivePanels(doc).map((p) => p.id), LOCAL));
    expect(screen.queryByTestId("genui-pinned")).toBeNull();
    expect(pinGeneratedPanel({ libraryId: "chat", version: 1, source: "root = Unknown()" })).toMatchObject({ ok: false, reason: "unavailable" });
    cleanup();

    const img = { ...FIXTURES.image, cover: { media: { root: "library" as const, path: "p/a.jpg" }, width: 400, height: 500 } };
    fetchSpy.mockImplementation(async (u: string) => (String(u) === `/api/items/${encodeURIComponent(img.id)}` ? Response.json({ item: img }) : new Response("{}", { status: 404 })));
    const d2 = createCanvasDoc();
    pinLivePanel(d2, { libraryId: "chat", version: 1, source: `root = ItemGrid(${JSON.stringify([img.id])})`, targetIds: [], x: 0, y: 0, name: "Grid" }, LOCAL);
    renderCanvasHost(d2, 1);
    fireEvent.click(await screen.findByTestId("agent-result-place"));
    await waitFor(() => expect(listItemNodes(d2).map((n) => n.itemId)).toEqual([img.id]));
    cleanup();

    const d3 = createCanvasDoc();
    renderCanvasHost(d3, 1);
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    fireEvent.click(await screen.findByTestId("agent-expand"));
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    act(() => void pinGeneratedPanel({ libraryId: "chat", version: 1, source: PALETTE }));
    expect(listLivePanels(d3)[0]!.left).toBeCloseTo(-168, 0);
    cleanup();

    for (const [width, expectWidth, expectZoom] of [[390, 390 - 52 - 26, 1], [1200, 400, 0.5]] as const) {
      const d4 = createCanvasDoc();
      const sq = createFrame(d4, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Square" }, LOCAL);
      const st = createFrame(d4, { makeType: "ad", presetId: "ad-story", x: 1200, y: 0, name: "Story" }, LOCAL);
      renderCanvasHost(d4, 0.5, { width, height: 844 });
      render(<GeneratedBlock libraryId="campaign" version={1} source={`root = CampaignBrief("Spring", ${JSON.stringify([sq, st])}, "Hi", "", "")`} />);
      fireEvent.click(await screen.findByTestId("genui-pin-to-canvas"));
      const [p] = listLivePanels(d4);
      expect(p!.width).toBe(expectWidth);
      const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)/.exec(screen.getByTestId("canvas-world").style.transform)!;
      expect(Number(m[3])).toBe(expectZoom);
      if (width === 390) {
        const left = (p!.left - p!.width / 2) * Number(m[3]) + Number(m[1]);
        expect(left - 9).toBeGreaterThanOrEqual(52);
        expect(left + p!.width * Number(m[3]) + 9).toBeLessThanOrEqual(390);
      }
      cleanup();
    }
  });
});
