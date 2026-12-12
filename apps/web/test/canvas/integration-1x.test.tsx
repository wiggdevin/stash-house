/** Wave 1 integration seams between the canvas (1F) and Dock v2 (1B). */
import { createCanvasDoc, createFrame, getFrame, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasAgentLayerProps } from "@/agent-ui/CanvasAgentLayer";
import { SIZE as SIZE_SPRING } from "@/agent-ui/dock/motion";
import { CanvasHost } from "@/canvas/CanvasHost";
import { toolbarTransition } from "@/canvas/layout";
import { measure } from "@/canvas/useChrome";
import { onOpenAgentDock } from "@/library/hotkeys";

// The agent layer is replaced by a probe that keeps the seams CanvasHost hands it.
const seams: { current: CanvasAgentLayerProps | null } = { current: null };
vi.mock("@/agent-ui/CanvasAgentLayer", () => ({
  CanvasAgentLayer: (p: CanvasAgentLayerProps) => {
    seams.current = p;
    return null;
  },
}));

const VIEW = { width: 1440, height: 900 };
const rect = (left: number, top: number, width: number, height: number) => () =>
  ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

function renderHost(doc = createCanvasDoc(), view = VIEW) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={view} initialViewport={{ x: view.width / 2, y: view.height / 2, zoom: 1 }} />
    </QueryClientProvider>,
  );
  return { ...utils, doc };
}

/** A Dock v2 portal root as DockShell renders it: aside > pill (+ panel). */
function dockRoot(opts: { pinned?: boolean; hidden?: boolean; panel?: boolean } = {}) {
  const root = document.createElement("div");
  root.dataset.agentDockRoot = "";
  const aside = document.createElement("aside");
  if (opts.pinned) aside.dataset.pinned = "true";
  if (opts.hidden) aside.style.visibility = "hidden";
  // The floating dock may start right of the 64 px left rail (review rail BLOCK 1): it still takes no chat width.
  aside.getBoundingClientRect = opts.pinned ? rect(1040, 0, 400, 900) : rect(64, 0, 1376, 900);
  if (opts.pinned || opts.panel) aside.dataset.testid = "agent-dock";
  const pill = document.createElement("div");
  pill.dataset.testid = "agent-pill";
  pill.getBoundingClientRect = opts.pinned ? rect(1052, 832, 376, 56) : rect(460, 760, 520, 56);
  aside.appendChild(pill);
  if (opts.panel) {
    const panel = document.createElement("div");
    panel.dataset.testid = "agent-panel";
    panel.getBoundingClientRect = rect(460, 204, 520, 548);
    aside.appendChild(panel);
  }
  root.appendChild(aside);
  document.body.appendChild(root);
  return root;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
  seams.current = null;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const r of document.querySelectorAll("[data-agent-dock-root]")) r.remove();
});

describe("fix 1: the bottom chrome band counts the portalled dock", () => {
  function host() {
    const el = document.createElement("div");
    el.getBoundingClientRect = rect(0, 0, 1440, 900);
    const toolbar = document.createElement("div");
    toolbar.dataset.testid = "canvas-toolbar";
    toolbar.getBoundingClientRect = rect(520, 828, 400, 48);
    el.appendChild(toolbar);
    document.body.appendChild(el);
    return el;
  }

  it("includes the dock's pill (rest) and its panel (thread) above the toolbar", () => {
    const h = host();
    dockRoot();
    expect(measure(h)).toEqual({ chatWidth: 0, chrome: { left: 460, right: 980, top: 760 } });
    for (const r of document.querySelectorAll("[data-agent-dock-root]")) r.remove();
    dockRoot({ panel: true });
    expect(measure(h)).toEqual({ chatWidth: 0, chrome: { left: 460, right: 980, top: 204 } });
    h.remove();
  });

  it("counts a pinned dock as chat width, not band, and a hidden dock (phone sheet open) as nothing", () => {
    const h = host();
    // The canvas tools left the bottom band for the left rail (2026-12-11): a canvas-toolbar is no longer band.
    dockRoot({ pinned: true });
    expect(measure(h)).toEqual({ chatWidth: 400, chrome: null });
    for (const r of document.querySelectorAll("[data-agent-dock-root]")) r.remove();
    dockRoot({ hidden: true, panel: true });
    expect(measure(h)).toEqual({ chatWidth: 0, chrome: null });
    h.remove();
  });
});

describe("fix 2: `A` opens the dock on first load", () => {
  it("opens from <body> once, and not with a modifier, Shift, a repeat or while typing", () => {
    const open = vi.fn();
    const off = onOpenAgentDock(open);
    renderHost();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "a" });
    expect(open).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: "a", metaKey: true });
    fireEvent.keyDown(document.body, { key: "a", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "A", shiftKey: true });
    fireEvent.keyDown(document.body, { key: "a", repeat: true });
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: "a" });
    input.remove();
    expect(open).toHaveBeenCalledTimes(1);
    // With the canvas focused the host's own handler takes it: still one open per press.
    const h = screen.getByTestId("canvas-host");
    h.focus();
    fireEvent.keyDown(h, { key: "a" });
    expect(open).toHaveBeenCalledTimes(2);
    off();
  });

  it("does nothing while a phone sheet (the frame Inspector) hides the dock", () => {
    const open = vi.fn();
    const off = onOpenAgentDock(open);
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    renderHost(doc, { width: 390, height: 844 });
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    fireEvent.click(screen.getByTestId("maker-inspector-open"));
    expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(true);
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "a" });
    fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "a" });
    expect(open).not.toHaveBeenCalled();
    off();
  });
});

describe("fix 3: highlightNodeIds outlines nodes on the canvas", () => {
  it("draws an off-white outline on the named items and frames, and the next press on the canvas clears it", () => {
    const doc = createCanvasDoc();
    const item = ops.placeItem(doc, { itemId: "i1", itemKind: "image", x: 0, y: 0, cache: { title: "One", width: 400, height: 500 } }, LOCAL);
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 3000, y: 0, name: "Board" }, LOCAL);
    renderHost(doc);
    expect(screen.queryByTestId(`canvas-highlight-${item}`)).toBeNull();
    act(() => seams.current!.highlightNodeIds!([item, frame, "gone"]));
    const mark = screen.getByTestId(`canvas-highlight-${item}`);
    expect(mark.style.boxShadow).toContain("rgb(var(--white))");
    // The node's box grown by 6 screen px (zoom 1) on every side.
    const node = screen.getByTestId(`canvas-node-${item}`);
    const px = (v: string) => parseFloat(v);
    expect([px(mark.style.left), px(mark.style.top), px(mark.style.width), px(mark.style.height)]).toEqual([
      px(node.style.left) - 6,
      px(node.style.top) - 6,
      px(node.style.width) + 12,
      px(node.style.height) + 12,
    ]);
    expect(screen.getByTestId(`canvas-highlight-${frame}`)).toBeTruthy();
    expect(screen.queryByTestId("canvas-highlight-gone")).toBeNull();
    fireEvent.pointerDown(screen.getByTestId("canvas-host"), { button: 0, clientX: 5, clientY: 5, pointerId: 1 });
    expect(screen.queryByTestId(`canvas-highlight-${item}`)).toBeNull();
  });

  it("focusNodes then highlightNodeIds (the done capsule's View) selects, fits and outlines the placed nodes", () => {
    const doc = createCanvasDoc();
    const far = ops.placeItem(doc, { itemId: "i2", itemKind: "image", x: 20_000, y: 20_000, cache: { title: "Far", width: 400, height: 500 } }, LOCAL);
    renderHost(doc);
    expect(screen.queryByTestId(`canvas-node-${far}`)).toBeNull();
    act(() => {
      seams.current!.focusNodes!([far]);
      seams.current!.highlightNodeIds!([far]);
    });
    expect(screen.getByTestId(`canvas-node-${far}`).dataset.selected).toBe("true");
    expect(screen.getByTestId(`canvas-highlight-${far}`)).toBeTruthy();
  });
});

describe("fix 4: the toolbar re-centres on the dock's SIZE spring", () => {
  it("uses the dock's own constant, and is instant under reduced motion", () => {
    expect(toolbarTransition(false)).toBe(SIZE_SPRING);
    expect(toolbarTransition(true)).toEqual({ duration: 0 });
  });
});

describe("fix 6: frames get the eight resize handles", () => {
  it("hides each frame's own handles while two frames are selected: only the group handles show (review 1z W12)", () => {
    const doc = createCanvasDoc();
    const a = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "A" }, LOCAL);
    const b = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "B" }, LOCAL);
    renderHost(doc);
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${a}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    expect(screen.getByTestId(`maker-resize-${a}`)).toBeTruthy();
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${b}`), { button: 0, shiftKey: true, clientX: 10, clientY: 10, pointerId: 2 });
    fireEvent.pointerUp(host, { pointerId: 2 });
    expect(screen.getByTestId("canvas-group-bounds")).toBeTruthy();
    expect(screen.getByTestId("canvas-group-resize")).toBeTruthy();
    for (const id of [a, b]) {
      expect(screen.queryByTestId(`maker-resize-${id}`)).toBeNull();
      for (const h of ["n", "ne", "e", "s", "sw", "w", "nw"]) expect(screen.queryByTestId(`maker-resize-${id}-${h}`)).toBeNull();
    }
  });

  it("shows eight handles on a selected frame, and a north-west drag moves the top-left corner", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    renderHost(doc);
    const f = screen.getByTestId(`maker-frame-${frame}`);
    fireEvent.pointerDown(f, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    expect(screen.getByTestId(`maker-resize-${frame}`).getAttribute("aria-label")).toBe("Resize frame Board");
    for (const h of ["n", "ne", "e", "s", "sw", "w", "nw"]) expect(screen.getByTestId(`maker-resize-${frame}-${h}`)).toBeTruthy();
    const before = getFrame(doc, frame)!;
    const right = before.left + before.width / 2;
    const bottom = before.top + before.height / 2;
    fireEvent.pointerDown(screen.getByTestId(`maker-resize-${frame}-nw`), { button: 0, clientX: 100, clientY: 100, pointerId: 2 });
    fireEvent.pointerMove(screen.getByTestId("canvas-host"), { clientX: 140, clientY: 160, pointerId: 2 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { clientX: 140, clientY: 160, pointerId: 2 });
    const after = getFrame(doc, frame)!;
    expect(after.width).toBe(before.width - 40);
    expect(after.height).toBe(before.height - 60);
    // The opposite corner stays put.
    expect(after.left + after.width / 2).toBeCloseTo(right);
    expect(after.top + after.height / 2).toBeCloseTo(bottom);
  });
});
