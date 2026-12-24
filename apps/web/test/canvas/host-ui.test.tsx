import { addShape, createCanvasDoc, createFrame, frameChildren, getFrame, joinMake, LOCAL, ops, setFrameMake } from "@stash/doc";
import type { MakeType } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { moreTool } from "./more-tool";
import { summarize } from "@/agent-server/runner";
import type { CanvasAgentLayerProps } from "@/agent-ui/CanvasAgentLayer";
import { TOOL_LABELS } from "@/agent-ui/thread";
import { CanvasHost } from "@/canvas/CanvasHost";
import { DOCK_GAP, dockLayout, INSPECT_CHIP_WIDTH, INSPECTOR_MIN_H, inspectorYields } from "@/canvas/layout";
import { summaryFromItem } from "@/canvas/summary";
import { measure } from "@/canvas/useChrome";
import { onOpenAgentDock } from "@/library/hotkeys";
import { clearPicks, getPicks } from "@/maker/picks";
import { dropOnTarget } from "@/maker/site/item-drop";
import { NewFrameMenu } from "@/maker-canvas/NewFrameMenu";
import { dragNode, pickNode, rectOf, renderHost, stubFetch } from "./helpers";

const seams: { current: CanvasAgentLayerProps | null } = { current: null };
vi.mock("@/agent-ui/CanvasAgentLayer", () => ({
  CanvasAgentLayer: (p: CanvasAgentLayerProps) => { seams.current = p; return null; },
}));

const PRESETS: Record<MakeType, string> = {
  storyboard: "sb-wide", "app-screen": "app-iphone", motion: "motion-wide", ad: "ad-square",
  board: "board-free", site: "site-desktop", clip: "clip-wide", "brand-kit": "brand-page",
};
const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
const rect = (l: number, t: number, w: number, h: number) => () => new DOMRect(l, t, w, h);
const nextFrame = () => act(async () => { await new Promise(requestAnimationFrame); });
const src = (f: string) => readFileSync(join(__dirname, "../../src", f), "utf8");
const mountHost = (doc = createCanvasDoc(), viewportSize = { width: 1440, height: 900 }, zoom = 1) =>
  renderHost(doc, { viewportSize, initialViewport: { x: viewportSize.width / 2, y: viewportSize.height / 2, zoom } });

function openFrame(makeType: MakeType, view = { width: 1440, height: 900 }) {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType, presetId: PRESETS[makeType], x: 0, y: 0, name: "F" }, LOCAL);
  mountHost(doc, view, 0.2);
  pickNode(`maker-frame-${frame}`);
  if (view.width < 640) fireEvent.click(screen.getByTestId("maker-inspector-open"));
  return { doc, frame };
}

beforeEach(() => { stubFetch(); seams.current = null; });
afterEach(() => {
  cleanup(); clearPicks("test"); sessionStorage.removeItem("stash:inspector:advanced");
  vi.unstubAllGlobals(); vi.restoreAllMocks(); delete window.stash;
  for (const r of document.querySelectorAll("[data-agent-dock-root]")) r.remove();
});

describe("make-first inspector, footer, and media drops", () => {
  it.each([
    ["storyboard", "maker-panel-storyboard"], ["app-screen", "maker-panel-app-screen"], ["motion", "motion-transport"],
    ["ad", "ad-template"], ["brand-kit", "brand-build"], ["board", "maker-board-palette"], ["clip", "clip-create"], ["site", "site-start"],
  ] as const)("%s puts make panel first, collapses settings, and places motion render bar in footer", async (makeType, panel) => {
    for (const view of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      openFrame(makeType, view);
      const edit = await waitFor(() => screen.getByTestId(panel));
      expect([before(edit, screen.getByTestId("maker-frame-settings")), before(edit, screen.getByTestId("make-save")), screen.queryByTestId("maker-frame-w")]).toEqual([true, true, null]);
      const toggle = screen.getByTestId("maker-frame-settings-toggle");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(toggle);
      expect([toggle.getAttribute("aria-expanded"), !!screen.getByTestId("maker-inspector-frame")]).toEqual(["true", true]);
      if (makeType === "motion") {
        const bar = await waitFor(() => screen.getByTestId("motion-render"));
        expect([screen.getByTestId("maker-inspector-foot").contains(bar), screen.getByTestId("maker-inspector-body").contains(bar), bar.className.includes("sticky")]).toEqual([true, false, false]);
      }
      cleanup(); sessionStorage.removeItem("stash:inspector:advanced");
    }
  });

  it("edits frame name/dimensions/fill, remembers Advanced, hides/restores ad draft, and traps Tab/Escape on phone", () => {
    const { doc, frame } = openFrame("ad"), ui = within(screen.getByTestId("maker-inspector"));
    expect(ui.getByText("Ad · 1080 × 1080 px")).toBeTruthy();
    expect(ui.getAllByRole("textbox")).toEqual([ui.getByTestId("ad-headline")]);
    fireEvent.click(ui.getByRole("button", { name: "Rename frame F" }));
    fireEvent.change(ui.getByLabelText("Frame name"), { target: { value: "After hours" } });
    fireEvent.keyDown(ui.getByLabelText("Frame name"), { key: "Enter" });
    expect(getFrame(doc, frame)?.name).toBe("After hours");

    fireEvent.click(ui.getByRole("button", { name: "Advanced" }));
    fireEvent.change(ui.getByLabelText("Size"), { target: { value: "ad-portrait" } });
    expect(getFrame(doc, frame)?.height).toBe(1350);
    for (const [label, value] of [["W", "800"], ["H", "900"], ["Fill", "#abcdef"]] as const) {
      fireEvent.change(ui.getByLabelText(label), { target: { value } });
      fireEvent.blur(ui.getByLabelText(label));
    }
    expect(getFrame(doc, frame)).toMatchObject({ width: 800, height: 900, background: "#abcdef" });

    fireEvent.change(ui.getByRole("textbox", { name: "Subline" }), { target: { value: "Keep draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Hide Ad tools" }));
    expect(screen.queryByRole("textbox", { name: "Subline" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show Ad tools" }));
    expect((screen.getByRole("textbox", { name: "Subline" }) as HTMLTextAreaElement).value).toBe("Keep draft");
    cleanup(); sessionStorage.removeItem("stash:inspector:advanced");

    openFrame("board", { width: 390, height: 844 });
    const inspector = screen.getByTestId("maker-inspector"), first = inspector.querySelector<HTMLElement>("header button")!;
    first.focus();
    expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(false);
    const last = document.activeElement!;
    expect(inspector.contains(last) && last !== first).toBe(true);
    expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(first);

    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    const field = screen.getByTestId<HTMLInputElement>("maker-frame-w"), orig = field.value;
    field.focus(); fireEvent.change(field, { target: { value: "123" } }); fireEvent.keyDown(field, { key: "Escape" });
    expect(field.value).toBe(orig);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect([screen.queryByTestId("maker-inspector"), document.activeElement]).toEqual([null, screen.getByTestId("maker-inspector-open")]);
    fireEvent.click(screen.getByTestId("maker-inspector-open"));
    expect(screen.getByRole("button", { name: "Advanced" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("validates ad/brand drops, Layers drags, Escape cancel, and late-resolving lookup order", async () => {
    const item = { ...summaryFromItem(FIXTURES.image), cover: FIXTURES.image.payload };
    const remote = { ...item, id: "remote", cover: { ...item.cover, media: { root: "remote" as const, url: "https://example.invalid/cover" } } };
    const video = { ...item, id: "video", kind: "video" as const };

    openFrame("ad"); fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    for (const name of ["Background", "Contact sheet background", "Components"]) {
      const target = screen.getByRole("group", { name });
      for (const bad of [remote, video]) {
        act(() => dropOnTarget(target, name === "Components" ? [item, bad] : [bad]));
        expect(getPicks("test")).toEqual([]);
        expect(within(target).queryByRole("alert")?.textContent ?? "").toMatch(/image/i);
      }
    }
    act(() => dropOnTarget(screen.getByRole("group", { name: "Background" }), [item]));
    expect([getPicks("test")[0]?.role, (screen.getByTestId("ad-template-overlay") as HTMLButtonElement).disabled]).toEqual(["background", false]);
    act(() => dropOnTarget(screen.getByRole("group", { name: "Components" }), [item]));
    expect(getPicks("test")[0]?.role).toBe("component");
    cleanup(); clearPicks("test");

    openFrame("brand-kit");
    act(() => dropOnTarget(screen.getByRole("group", { name: "Brand sources" }), [item]));
    expect(getPicks("test")[0]?.role).toBe("background");
    act(() => dropOnTarget(screen.getByRole("group", { name: "Brand logos" }), [item]));
    expect(getPicks("test")[0]?.role).toBe("component");
    cleanup(); clearPicks("test");

    const hit = document.elementFromPoint;
    try {
      openFrame("ad");
      const plainBg = screen.getByRole("group", { name: "Background" });
      document.elementFromPoint = () => plainBg;
      fireEvent.pointerDown(document.body, { button: 0, pointerId: 9, clientX: 50, clientY: 50 });
      fireEvent.pointerMove(window, { pointerId: 9, clientX: 1200, clientY: 200, buttons: 1 });
      expect(plainBg.hasAttribute("data-drop-active")).toBe(false);
      cleanup();

      const { doc } = openFrame("ad"), full = { ...FIXTURES.image, cover: FIXTURES.image.payload };
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ item: full })));
      let id = "";
      act(() => { id = ops.placeItem(doc, { itemId: full.id, itemKind: "image", x: 700, y: 0, cache: { title: full.title } }, LOCAL); });
      fireEvent.click(screen.getByRole("button", { name: "Show layers" }));
      const row = screen.getByTestId(`canvas-layer-row-${id}`), bg = screen.getByRole("group", { name: "Background" });
      let cap = false; row.setPointerCapture = () => { cap = true; }; row.releasePointerCapture = () => { cap = false; }; row.hasPointerCapture = () => cap;
      document.elementFromPoint = () => bg;
      fireEvent.pointerDown(row, { pointerId: 2, button: 0, clientX: 100, clientY: 200 });
      fireEvent.pointerMove(row, { pointerId: 2, buttons: 1, clientX: 1200, clientY: 202 });
      expect(bg.hasAttribute("data-drop-active")).toBe(true);
      fireEvent.keyDown(row, { key: "Escape" }); fireEvent.pointerUp(row, { pointerId: 2 });
      expect(bg.hasAttribute("data-drop-active")).toBe(false);

      let resolve!: (r: Response) => void;
      vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(new Promise<Response>((r) => { resolve = r; })).mockImplementation(async () => Response.json({ item: full })));
      fireEvent.pointerDown(row, { pointerId: 3, button: 0, clientX: 100, clientY: 200 });
      fireEvent.pointerMove(row, { pointerId: 3, buttons: 1, clientX: 100, clientY: 290 });
      fireEvent.pointerUp(row, { pointerId: 3, clientX: 100, clientY: 290 });
      act(() => dropOnTarget(bg, [{ ...summaryFromItem(full), id: "newer" }]));
      await act(async () => { resolve(Response.json({ item: full })); });
      expect(getPicks("test").map((p) => p.itemId)).toEqual(["newer"]);
    } finally { document.elementFromPoint = hit; }
  });
});

describe("dock seams, inspector slot, floating thread, touch targets, and labels", () => {
  function addDockRoot(opts: { pinned?: boolean; hidden?: boolean; panel?: boolean } = {}) {
    const root = document.createElement("div"); root.dataset.agentDockRoot = "";
    const aside = document.createElement("aside");
    if (opts.pinned) aside.dataset.pinned = "true";
    if (opts.hidden) aside.style.visibility = "hidden";
    aside.getBoundingClientRect = opts.pinned ? rect(1040, 0, 400, 900) : rect(64, 0, 1376, 900);
    if (opts.pinned || opts.panel) aside.dataset.testid = "agent-dock";
    const pill = document.createElement("div"); pill.dataset.testid = "agent-pill";
    pill.getBoundingClientRect = opts.pinned ? rect(1052, 832, 376, 56) : rect(460, 760, 520, 56);
    aside.appendChild(pill);
    if (opts.panel) {
      const panel = document.createElement("div"); panel.dataset.testid = "agent-panel";
      panel.getBoundingClientRect = rect(460, 204, 520, 548); aside.appendChild(panel);
    }
    root.appendChild(aside); document.body.appendChild(root); return root;
  }

  it("measures portalled dock chrome, handles 'A' shortcut, highlights/focuses nodes, and handles frame 8-handles & group bounds", () => {
    const h = document.createElement("div"); h.getBoundingClientRect = rect(0, 0, 1440, 900); document.body.appendChild(h);
    for (const [opts, expected] of [
      [{}, { chatWidth: 0, chrome: { left: 460, right: 980, top: 760 } }],
      [{ panel: true }, { chatWidth: 0, chrome: { left: 460, right: 980, top: 204 } }],
      [{ pinned: true }, { chatWidth: 400, chrome: null }],
      [{ hidden: true, panel: true }, { chatWidth: 0, chrome: null }],
    ] as const) {
      const r = addDockRoot(opts); expect(measure(h)).toEqual(expected); r.remove();
    }
    h.remove();

    const open = vi.fn(), off = onOpenAgentDock(open), doc = createCanvasDoc();
    const item = ops.placeItem(doc, { itemId: "i1", itemKind: "image", x: 0, y: 0, cache: { title: "One", width: 400, height: 500 } }, LOCAL);
    const far = ops.placeItem(doc, { itemId: "i2", itemKind: "image", x: 20_000, y: 20_000, cache: { title: "Far", width: 400, height: 500 } }, LOCAL);
    const f1 = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const f2 = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "B" }, LOCAL);
    mountHost(doc);

    fireEvent.keyDown(document.body, { key: "a" });
    fireEvent.keyDown(document.body, { key: "a", metaKey: true });
    fireEvent.keyDown(document.body, { key: "A", shiftKey: true });
    fireEvent.keyDown(document.body, { key: "a", repeat: true });
    expect(open).toHaveBeenCalledTimes(1); off();

    pickNode(`maker-frame-${f1}`);
    for (const dir of ["n", "ne", "e", "s", "sw", "w", "nw"]) expect(screen.getByTestId(`maker-resize-${f1}-${dir}`)).toBeTruthy();
    const b0 = getFrame(doc, f1)!;
    dragNode(`maker-resize-${f1}-nw`, [100, 100], [140, 160], { pointerId: 2 });
    const b1 = getFrame(doc, f1)!;
    expect([b1.width, b1.height]).toEqual([b0.width - 40, b0.height - 60]);
    expect(b1.left + b1.width / 2).toBeCloseTo(b0.left + b0.width / 2);

    pickNode(`maker-frame-${f2}`, 3, { shiftKey: true });
    expect([!!screen.getByTestId("canvas-group-bounds"), screen.queryByTestId(`maker-resize-${f1}`)]).toEqual([true, null]);

    act(() => seams.current!.highlightNodeIds!([item, f1, "gone"]));
    const ring = screen.getByTestId(`canvas-highlight-${item}`);
    expect([ring.style.boxShadow, ring.classList.contains("text-white")]).toEqual([expect.stringMatching(/ [1-9][\d.]*px/), true]);
    expect(screen.queryByTestId("canvas-highlight-gone")).toBeNull();
    fireEvent.pointerDown(screen.getByTestId("canvas-host"), { button: 0, clientX: 5, clientY: 5, pointerId: 1 });
    expect(screen.queryByTestId(`canvas-highlight-${item}`)).toBeNull();
    act(() => { seams.current!.focusNodes!([far]); seams.current!.highlightNodeIds!([far]); });
    expect([screen.getByTestId(`canvas-node-${far}`).dataset.selected, !!screen.getByTestId(`canvas-highlight-${far}`)]).toEqual(["true", true]);
  });

  it("shares right slot between pinned dock and Inspector and yields when squashed", async () => {
    const size = { width: 1100, height: 800 };
    const docked = (top: number) => dockLayout(size, { docked: true, panel: false, chatWidth: 0, chrome: { left: 290, right: 810, top } });
    expect(size.height - docked(200).bottom - DOCK_GAP).toBeLessThan(INSPECTOR_MIN_H);
    expect([
      inspectorYields(size, docked(736), { narrow: false, pinned: false, inspectWins: false }),
      inspectorYields(size, docked(200), { narrow: false, pinned: false, inspectWins: false }),
      inspectorYields(size, docked(200), { narrow: true, pinned: false, inspectWins: false }),
      inspectorYields(size, docked(200), { narrow: false, pinned: false, inspectWins: true }),
    ]).toEqual([false, true, false, false]);

    openFrame("board");
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    act(() => seams.current!.onPinnedChange!(true));
    expect([screen.queryByTestId("maker-inspector"), !!screen.getByTestId("maker-panel-slot")]).toEqual([null, true]);
    const chip = screen.getByTestId("maker-inspector-open"), req = seams.current!.closeRequest ?? 0;
    await waitFor(() => expect(parseFloat((screen.getByTestId("canvas-status").parentElement as HTMLElement).style.right)).toBeGreaterThanOrEqual(parseFloat(chip.style.right) + INSPECT_CHIP_WIDTH + DOCK_GAP), { timeout: 2000 });
    fireEvent.click(chip);
    expect(seams.current!.closeRequest).toBe(req + 1);
    act(() => { seams.current!.onPinnedChange!(false); seams.current!.onOpenChange!(false); });
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
  });

  it("handles floating thread reveal, Fit clearance, wheel pan preservation, 44px touch targets, and plain labels", async () => {
    const doc = createCanvasDoc(), id = ops.placeItem(doc, { itemId: "card", itemKind: "image", x: 0, y: 0, width: 120, height: 80, cache: { title: "Card" } }, LOCAL);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CanvasHost canvasId="fit" doc={doc} viewportSize={{ width: 1440, height: 900 }} />
        <div data-agent-dock-root><aside data-testid="agent-dock" data-dock-view="thread"><div data-testid="agent-panel" /></aside></div>
      </QueryClientProvider>,
    );
    const host = screen.getByTestId("canvas-host"), dock = screen.getByTestId("agent-dock"), panelEl = screen.getByTestId("agent-panel");
    host.getBoundingClientRect = () => rectOf(1440, 900); panelEl.getBoundingClientRect = rect(1000, 500, 400, 308);
    fireEvent.resize(window); await nextFrame(); fireEvent.transitionEnd(dock); await nextFrame();
    const canvas = window.stash!.canvas!;
    expect(canvas.viewport()).toEqual({ x: 752, y: 450, zoom: 1 });
    fireEvent.wheel(host, { deltaX: -480, deltaY: -200 });
    const panned = canvas.viewport();
    panelEl.getBoundingClientRect = rect(1000, 300, 400, 508);
    fireEvent.transitionEnd(dock); await nextFrame();
    expect(canvas.viewport()).toEqual(panned);

    const cover = new DOMRect(492, 200, 520, 608);
    panelEl.getBoundingClientRect = () => cover;
    fireEvent.click(moreTool("canvas-tool-fit"));
    const { x, y, zoom } = canvas.viewport();
    expect(x >= cover.left && x <= cover.right && y >= cover.top && y <= cover.bottom).toBe(false);
    dragNode(`canvas-node-${id}`, [x, y], [x + 30, y], { pointerId: 1 });
    expect(ops.listItemNodes(doc)[0]!.left).toBeCloseTo(30 / zoom);
    cleanup();

    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    render(<NewFrameMenu onCreate={() => {}} />);
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    const menu = screen.getByTestId("maker-new-frame-menu");
    for (const r of menu.querySelectorAll("[role=menuitem]")) expect(r.className).toContain("max-sm:min-h-11 pointer-coarse:min-h-11");
    await waitFor(() => expect(menu.getAttribute("data-more")).toBe("true"));
    expect(menu.style.maskImage).toContain("linear-gradient");
    cleanup();

    const d2 = createCanvasDoc(), f = createFrame(d2, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 0, name: "Home" }, LOCAL);
    setFrameMake(d2, f, "m_" + "c".repeat(32), LOCAL);
    joinMake(d2, createFrame(d2, { makeType: "app-screen", presetId: "app-iphone", x: 600, y: 0, name: "Detail" }, LOCAL), "m_" + "c".repeat(32), 1, LOCAL);
    const still = addShape(d2, { frameId: f, shape: "rect", x: 0, y: 0, width: 10, height: 10, name: "sb.still" }, LOCAL);
    addShape(d2, { frameId: f, shape: "rect", x: 0, y: 0, width: 10, height: 10, name: "app.statusbar.signal-4" }, LOCAL);
    mountHost(d2, { width: 1440, height: 900 }, 0.6);
    expect((await screen.findByTestId("app-play-chip")).className).toMatch(/pointer-coarse:before:-inset-y-\[11px\]/);
    pickNode(`maker-frame-${f}`);
    const list = await waitFor(() => screen.getByTestId("maker-layers"));
    expect(list.textContent).toContain("Still image"); expect(list.textContent).toContain("Status bar · Signal bar 4");
    expect(frameChildren(d2, f).find((k) => k.id === still)?.name).toBe("sb.still");
    expect(TOOL_LABELS.animate_nodes).toBe("Animate layers");
    expect(Object.values(TOOL_LABELS).join(" ")).not.toMatch(/\bnodes\b/);
    expect(summarize("get_canvas", JSON.stringify({ nodes: [1, 2, 3], sections: [] }))).toBe("0 frames, 3 items, 0 sections");
    expect(src("maker/MakeActions.tsx")).toMatch(/pointer-coarse:min-h-11/);
    expect(src("maker/panels/app-screen.tsx")).toMatch(/data-testid="app-sheet-link" className="[^"]*pointer-coarse:min-h-11/);
    expect(src("maker/panels/storyboard.tsx")).toContain('"Export MP4"');
  });
});
