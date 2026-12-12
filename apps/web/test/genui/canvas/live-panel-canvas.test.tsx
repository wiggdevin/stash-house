/** Slice 2A: pinned panels on the canvas (render, click, deleted target, cull, select, move, resize, keys, pin). */
import { createCanvasDoc, createFrame, getFrame, getLivePanel, listItemNodes, listLivePanels, LOCAL, pinLivePanel, remove } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { LivePanelNode } from "@/genui/canvas/LivePanelNode";
import { pinFrameFor, pinGeneratedPanel, pinHostReady } from "@/genui/canvas/pin";
import { PinToCanvasButton } from "@/genui/canvas/PinToCanvasButton";
import { GeneratedBlock } from "@/genui/GeneratedBlock";

const RECT = (w: number, h: number) => () => ({ left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0, toJSON: () => ({}) });
const PALETTE = 'root = Palette("Tidewater", ["#0B3D4F", "#F2E8D5", "#C2563A"])';
const BRIEF = 'root = CampaignBrief("Spring launch")';

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }));
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function seeded(source = PALETTE) {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: -600, y: 0, name: "Spring ad" }, LOCAL);
  const panel = pinLivePanel(doc, { libraryId: "chat", version: 1, source, targetIds: [frame], x: 300, y: 0, name: "Tidewater" }, LOCAL);
  return { doc, frame, panel };
}

function renderHost(doc = createCanvasDoc(), zoom = 0.5, size = { width: 1200, height: 800 }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={size} initialViewport={{ x: size.width / 2, y: size.height / 2, zoom }} />
    </QueryClientProvider>,
  );
  screen.getByTestId("canvas-host").getBoundingClientRect = RECT(size.width, size.height);
  return { ...utils, doc };
}
const agentCalls = () => fetchSpy.mock.calls.filter(([u]) => String(u).includes("/api/agent")).length;

describe("a pinned panel rehydrates from the node alone", () => {
  it("renders the chat card with its label and makes no request at all", async () => {
    const { doc, panel } = seeded();
    render(
      <LivePanelNode doc={doc} panel={getLivePanel(doc, panel)!} frames={new Map()} zoom={1} selected={false} handles onPointerDown={() => {}} onResizeDown={() => {}} />,
    );
    expect(await screen.findByText("Tidewater")).toBeTruthy();
    expect(screen.getByText(/Made by the agent/).textContent).toBe("Made by the agent · Tidewater");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("live panels in the canvas host", () => {
  it("applies the palette to its target frame on click; shared state says so; a second click is off", async () => {
    const { doc, frame, panel } = seeded();
    renderHost(doc);
    const node = screen.getByTestId(`canvas-live-panel-${panel}`);
    // The button names the frame, so no line repeats it under the button (2Y NIT 16).
    const apply = await within(node).findByRole("button", { name: "Apply to Spring ad" });
    expect(within(node).queryByTestId("canvas-live-panel-target")).toBeNull();
    fireEvent.click(apply);
    expect(getLivePanel(doc, panel)!.state).toEqual({ applied: ["#0b3d4f", "#f2e8d5", "#c2563a"], appliedTo: frame });
    expect(getFrame(doc, frame)!.background).not.toBeNull();
    await waitFor(() => expect(within(screen.getByTestId(`canvas-live-panel-${panel}`)).getByRole("button", { name: "Palette applied" })).toBeTruthy());
    expect((within(screen.getByTestId(`canvas-live-panel-${panel}`)).getByRole("button", { name: "Palette applied" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId(`canvas-live-panel-${panel}`).dataset.applied).toBe("true");
    expect(agentCalls()).toBe(0);
  });

  it("after the target frame is deleted a click does nothing and says why", async () => {
    const { doc, frame, panel } = seeded();
    renderHost(doc);
    const apply = await within(screen.getByTestId(`canvas-live-panel-${panel}`)).findByRole("button", { name: /Apply/ });
    act(() => remove(doc, [frame], LOCAL));
    expect(screen.getByTestId("canvas-live-panel-target").textContent).toBe("Its frame was deleted");
    expect((apply as HTMLButtonElement).disabled).toBe(true);
    const before = JSON.stringify(listLivePanels(doc));
    fireEvent.click(apply);
    expect(JSON.stringify(listLivePanels(doc))).toBe(before);
    expect(screen.queryByTestId("canvas-error")).toBeNull();
  });

  it("culls a panel that is off screen and draws a chip when it is small on screen", () => {
    const { doc, panel } = seeded();
    const far = pinLivePanel(doc, { libraryId: "chat", version: 1, source: PALETTE, targetIds: [], x: 50_000, y: 0 }, LOCAL);
    renderHost(doc, 0.2);
    expect(screen.queryByTestId(`canvas-live-panel-${far}`)).toBeNull();
    // 360 world px at 0.2 = 72 screen px: a labelled chip.
    expect(screen.getByTestId(`canvas-live-panel-${panel}`).dataset.lod).toBe("chip");
  });

  it("selects, moves with the pointer and resizes from a handle, one undo step each", () => {
    const { doc, panel } = seeded();
    renderHost(doc, 1);
    const host = screen.getByTestId("canvas-host");
    const node = screen.getByTestId(`canvas-live-panel-${panel}`);
    fireEvent.pointerDown(node, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 140, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 140, clientY: 80, pointerId: 1 });
    expect(getLivePanel(doc, panel)).toMatchObject({ left: 340, top: -20 });
    expect(screen.getByTestId(`canvas-live-panel-${panel}`).dataset.selected).toBe("true");
    const handle = screen.getByTestId(`canvas-live-panel-resize-${panel}`);
    fireEvent.pointerDown(handle, { button: 0, clientX: 0, clientY: 0, pointerId: 2 });
    fireEvent.pointerMove(host, { clientX: 40, clientY: 60, pointerId: 2 });
    fireEvent.pointerUp(host, { clientX: 40, clientY: 60, pointerId: 2 });
    expect(getLivePanel(doc, panel)).toMatchObject({ width: 400, height: 360 });
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(getLivePanel(doc, panel)).toMatchObject({ width: 360, height: 300, left: 340 });
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(getLivePanel(doc, panel)).toMatchObject({ left: 300, top: 0 });
  });

  it("a body that scrolls takes the wheel and a finger; at its end, or when it fits, the canvas pans and the panel drags (request 10 d)", async () => {
    const { doc, panel } = seeded();
    renderHost(doc, 1);
    const host = screen.getByTestId("canvas-host");
    const world = () => screen.getByTestId("canvas-world").style.transform;
    const body = (await screen.findByTestId(`canvas-live-panel-${panel}`)).querySelector<HTMLElement>("[data-panel-scroll]")!;
    expect(body.className.split(" ")).toEqual(expect.arrayContaining(["overflow-auto", "touch-pan-y", "overscroll-contain"]));
    // It fits: the wheel pans the canvas.
    const w0 = world();
    fireEvent.wheel(body, { deltaY: 40 });
    expect(world()).not.toBe(w0);
    // Content taller than the body: the wheel is the body's, both ways while it can move, and the canvas stays.
    Object.defineProperties(body, { scrollHeight: { configurable: true, value: 600 }, clientHeight: { configurable: true, value: 260 } });
    body.scrollTop = 0;
    const w1 = world();
    fireEvent.wheel(body, { deltaY: 40 });
    expect(world()).toBe(w1);
    fireEvent.wheel(body, { deltaY: -40 });
    expect(world()).not.toBe(w1); // at the top already: up pans
    body.scrollTop = 340; // at the end
    const w2 = world();
    fireEvent.wheel(body, { deltaY: -40 });
    expect(world()).toBe(w2);
    fireEvent.wheel(body, { deltaY: 40 });
    expect(world()).not.toBe(w2);
    // A finger on the scrolling body selects the panel and does not drag it; a mouse still drags.
    const at = { ...getLivePanel(doc, panel)! };
    fireEvent.pointerDown(body, { button: 0, pointerType: "touch", clientX: 100, clientY: 200, pointerId: 7 });
    fireEvent.pointerMove(host, { pointerType: "touch", clientX: 100, clientY: 120, pointerId: 7 });
    fireEvent.pointerUp(host, { pointerType: "touch", clientX: 100, clientY: 120, pointerId: 7 });
    expect(getLivePanel(doc, panel)).toMatchObject({ left: at.left, top: at.top });
    expect(screen.getByTestId(`canvas-live-panel-${panel}`).dataset.selected).toBe("true");
    fireEvent.pointerDown(body, { button: 0, pointerType: "mouse", clientX: 100, clientY: 200, pointerId: 8 });
    fireEvent.pointerMove(host, { pointerType: "mouse", clientX: 100, clientY: 120, pointerId: 8 });
    fireEvent.pointerUp(host, { pointerType: "mouse", clientX: 100, clientY: 120, pointerId: 8 });
    expect(getLivePanel(doc, panel)).toMatchObject({ left: at.left, top: at.top - 80 });
  });

  it("is picked by the marquee and deleted with Backspace, but typing in its fields does not delete it", async () => {
    const { doc, panel } = seeded(BRIEF);
    renderHost(doc, 1);
    const node = screen.getByTestId(`canvas-live-panel-${panel}`);
    fireEvent.pointerDown(node, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    const field = (await within(node).findAllByRole("textbox"))[0]!;
    fireEvent.keyDown(field, { key: "Backspace" });
    expect(getLivePanel(doc, panel)).not.toBeNull();
    fireEvent.change(field, { target: { value: "Grow sign-ups" } });
    fireEvent.change(within(node).getAllByRole("textbox")[1]!, { target: { value: "Runners" } });
    fireEvent.click(within(node).getByRole("button", { name: "Send brief" }));
    expect(getLivePanel(doc, panel)!.state).toEqual({ objective: "Grow sign-ups", audience: "Runners" });
    expect(agentCalls()).toBe(0);
    // Marquee over the panel from empty canvas (panel spans screen x 720–1080, y 250–550 at zoom 1).
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(host, { button: 0, clientX: 700, clientY: 200, pointerId: 3 });
    fireEvent.pointerMove(host, { clientX: 1100, clientY: 600, pointerId: 3 });
    fireEvent.pointerUp(host, { pointerId: 3 });
    expect(screen.getByTestId(`canvas-live-panel-${panel}`).dataset.selected).toBe("true");
    fireEvent.keyDown(host, { key: "Backspace" });
    expect(getLivePanel(doc, panel)).toBeNull();
  });
});

describe("pin to canvas", () => {
  it("needs an open canvas, then pins once, bound to the selected frame, beside it, and selects it", async () => {
    expect(pinHostReady()).toBe(false);
    expect(pinGeneratedPanel({ libraryId: "chat", version: 1, source: PALETTE })).toMatchObject({ ok: false, reason: "no-canvas" });
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    renderHost(doc, 0.25);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 600, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    render(<PinToCanvasButton panel={{ libraryId: "chat", version: 1, source: PALETTE }} />);
    const button = screen.getByTestId("genui-pin-to-canvas") as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    act(() => button.focus());
    act(() => button.click());
    // Pinned: a check and "View on canvas" replace the pin button, so there is no second pin (3z NIT 17), and focus
    // moves to View on canvas instead of dropping to the page (2Y NIT 20).
    expect(screen.getByTestId("genui-pinned").textContent).toBe("Pinned");
    expect(screen.queryByTestId("genui-pin-to-canvas")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("genui-view-on-canvas"));
    expect(listLivePanels(doc)).toHaveLength(1);
    const pinned = listLivePanels(doc);
    expect(pinned).toHaveLength(1);
    const f = getFrame(doc, frame)!;
    expect(pinned[0]).toMatchObject({ targetIds: [frame], name: "Tidewater", source: PALETTE });
    expect(pinned[0]!.left - pinned[0]!.width / 2).toBeGreaterThanOrEqual(f.left + f.width / 2);
    await waitFor(() => expect(screen.getByTestId(`canvas-live-panel-${pinned[0]!.id}`).dataset.selected).toBe("true"));
    // The panel is deleted (or undone): the button turns back on and the status goes (2Y NIT 20).
    act(() => remove(doc, [pinned[0]!.id], LOCAL));
    expect(screen.queryByTestId("genui-pinned")).toBeNull();
    act(() => (screen.getByTestId("genui-pin-to-canvas") as HTMLButtonElement).click());
    expect(listLivePanels(doc)).toHaveLength(1);
  });

  it("pans the view so a panel pinned off screen is shown, not culled", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    renderHost(doc, 1);
    // The second pin goes right of the first, past the screen edge and the cull margin at zoom 1.
    let last: ReturnType<typeof pinGeneratedPanel> | undefined;
    for (let i = 0; i < 2; i++) {
      fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 600, clientY: 400, pointerId: 1 });
      fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
      let r: ReturnType<typeof pinGeneratedPanel> | undefined;
      act(() => void (r = pinGeneratedPanel({ libraryId: "chat", version: 1, source: PALETTE })));
      expect(r).toMatchObject({ ok: true });
      last = r;
      // Mounted in the same commit, hidden: no one-frame flash in place before the file-in starts.
      expect(screen.getByTestId(`canvas-live-panel-${(r as { id: string }).id}`).style.opacity).toBe("0");
    }
    const second = listLivePanels(doc).sort((a, b) => b.left - a.left)[0]!;
    expect(second.left - second.width / 2).toBeGreaterThan(600 + 200);
    await waitFor(() => expect(screen.getByTestId(`canvas-live-panel-${second.id}`).dataset.selected).toBe("true"));
    // The file-in then fades it in and clears the inline opacity.
    await act(async () => void (await (last as Extract<typeof last, { ok: true }>).motion));
    expect(screen.getByTestId(`canvas-live-panel-${second.id}`).style.opacity).not.toBe("0");
  });

  it("the button flies a ghost out of the generated block it sits in, then removes it", async () => {
    const doc = createCanvasDoc();
    renderHost(doc, 0.5);
    render(
      <div data-testid="agent-generated-block">
        <PinToCanvasButton panel={{ libraryId: "chat", version: 1, source: PALETTE }} />
      </div>,
    );
    const block = screen.getByTestId("agent-generated-block");
    block.getBoundingClientRect = () => ({ left: 40, top: 40, right: 400, bottom: 300, width: 360, height: 260, x: 40, y: 40, toJSON: () => ({}) });
    act(() => (screen.getByTestId("genui-pin-to-canvas") as HTMLButtonElement).click());
    await waitFor(() => expect(document.querySelectorAll("[data-testid=file-in-ghost]")).toHaveLength(1));
    await waitFor(() => expect(document.querySelectorAll("[data-testid=file-in-ghost]")).toHaveLength(0), { timeout: 3000 });
    expect(listLivePanels(doc)).toHaveLength(1);
  });

  it("a second pin in a row binds to the frame the selected pinned panel is bound to (slice 2x request 3)", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    renderHost(doc, 0.25);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 600, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    // The first pin selects the new panel; the second runs with that selection, not the frame.
    act(() => void pinGeneratedPanel({ libraryId: "chat", version: 1, source: PALETTE }));
    act(() => void pinGeneratedPanel({ libraryId: "chat", version: 1, source: BRIEF }));
    expect(listLivePanels(doc).map((p) => p.targetIds)).toEqual([[frame], [frame]]);
  });

  it("pinFrameFor: the active frame, else a selected panel's live target, else nothing", () => {
    const { doc, frame, panel } = seeded();
    expect(pinFrameFor(doc, frame, [])).toBe(frame);
    expect(pinFrameFor(doc, null, [panel])).toBe(frame);
    expect(pinFrameFor(doc, null, ["nope"])).toBeNull();
    remove(doc, [frame], LOCAL);
    expect(pinFrameFor(doc, frame, [panel])).toBeNull();
  });

  it("with the dock pinned, a pin with no frame lands in the canvas left of the pinned column", async () => {
    const doc = createCanvasDoc();
    renderHost(doc, 1);
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    fireEvent.click(await screen.findByTestId("agent-expand"));
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    act(() => void pinGeneratedPanel({ libraryId: "chat", version: 1, source: PALETTE }));
    const [p] = listLivePanels(doc);
    // 1200 wide, the 64px left rail, 400 pinned (2026-12-11): the free canvas centre is screen x (64 + 800) / 2 = 432,
    // world x 432 - 600 = -168 at zoom 1.
    expect(p!.left).toBeCloseTo(-168, 0);
    expect(p!.left + p!.width / 2 + 600).toBeLessThanOrEqual(1200 - 400);
  });

  it("a pinned ItemGrid's Place adds the item to the canvas (slice 2x)", async () => {
    const img = { ...FIXTURES.image, cover: { media: { root: "library" as const, path: "p/a.jpg" }, width: 400, height: 500 } };
    fetchSpy.mockImplementation(async (u: string) =>
      String(u) === `/api/items/${encodeURIComponent(img.id)}` ? new Response(JSON.stringify({ item: img }), { status: 200 }) : new Response("{}", { status: 404 }),
    );
    const doc = createCanvasDoc();
    pinLivePanel(doc, { libraryId: "chat", version: 1, source: `root = ItemGrid(${JSON.stringify([img.id])})`, targetIds: [], x: 0, y: 0, name: "Grid" }, LOCAL);
    renderHost(doc, 1);
    expect(listItemNodes(doc)).toHaveLength(0);
    fireEvent.click(await screen.findByTestId("agent-result-place"));
    await waitFor(() => expect(listItemNodes(doc).map((n) => n.itemId)).toEqual([img.id]));
  });

  it("Pin on a chat campaign brief binds the ad frames it names and sits beside them (slice 2x request 10)", async () => {
    const doc = createCanvasDoc();
    const sq = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Square" }, LOCAL);
    const st = createFrame(doc, { makeType: "ad", presetId: "ad-story", x: 1200, y: 0, name: "Story" }, LOCAL);
    renderHost(doc);
    const source = `root = CampaignBrief("Spring drop", ${JSON.stringify([sq, st])}, "Old light", "", "")`;
    render(<GeneratedBlock libraryId="campaign" version={1} source={source} />);
    fireEvent.click(await screen.findByTestId("genui-pin-to-canvas"));
    const [p] = listLivePanels(doc);
    expect(p).toMatchObject({ libraryId: "campaign", targetIds: [sq, st] });
    const right = Math.max(...[sq, st].map((id) => getFrame(doc, id)!).map((f) => f.left + f.width / 2));
    expect(p!.left - p!.width / 2).toBeGreaterThan(right);
    expect(await screen.findByTestId("campaign-update")).toBeTruthy();
  });

  it("on a phone a pin fits right of the rail at 100%, centred with its handles on screen; on a desktop the campaign keeps 400 and the zoom (request 10 d, review rail WARN 5)", () => {
    const world = () => {
      const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)/.exec(screen.getByTestId("canvas-world").style.transform)!;
      return { x: Number(m[1]), zoom: Number(m[3]) };
    };
    // 390: the band right of the 52px rail less 9px handle + 4px air on each side is 312 wide.
    for (const [width, expectWidth, expectZoom] of [[390, 390 - 52 - 2 * 13, 1], [1200, 400, 0.5]] as const) {
      const doc = createCanvasDoc();
      const sq = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Square" }, LOCAL);
      const st = createFrame(doc, { makeType: "ad", presetId: "ad-story", x: 1200, y: 0, name: "Story" }, LOCAL);
      renderHost(doc, 0.5, { width, height: 844 });
      act(() => void pinGeneratedPanel({ libraryId: "campaign", version: 1, source: `root = CampaignBrief("Spring", ${JSON.stringify([sq, st])}, "Hi", "", "")` }));
      const [p] = listLivePanels(doc);
      expect(p!.width).toBe(expectWidth);
      const v = world();
      expect(v.zoom).toBe(expectZoom);
      if (width === 390) {
        const left = (p!.left - p!.width / 2) * v.zoom + v.x;
        const right = left + p!.width * v.zoom;
        // Centred in the band right of the 52px rail (x 65..377), so the resize handles that overhang the box by 9px
        // stay clear of the rail and on screen.
        expect(Math.abs(left - 52 - (390 - right))).toBeLessThanOrEqual(1);
        expect(left - 9).toBeGreaterThanOrEqual(52);
        expect(right + 9).toBeLessThanOrEqual(390);
      }
      cleanup();
    }
  });

  it("refuses a source this client cannot render", () => {
    renderHost(createCanvasDoc());
    expect(pinGeneratedPanel({ libraryId: "chat", version: 1, source: "root = Unknown()" })).toMatchObject({ ok: false, reason: "unavailable" });
  });
});
