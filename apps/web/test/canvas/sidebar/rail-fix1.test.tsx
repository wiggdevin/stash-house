/**
 * Left rail fix round 1 (review 2026-12-11, 2 BLOCK and 6 WARN): the real host, agent layer and dock with the geometry
 * `fix2-host` gives them (the dock's anchor and the open dock take the box their inline style sets).
 */
import { createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { RAIL_WIDTH_NARROW } from "@/canvas/layout";
import { json, mockFetch } from "../../agent/ui/helpers";
import { dock, installGeometry, phone, PIN, pinDock, removeGeometry, renderHost, setWindow, settle, sidebar } from "./fix2-host";

const STORED = "stash.canvas.sidebar";

function board() {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  return { doc, frame };
}
function selectFrame(frame: string) {
  fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
}
async function openChat() {
  fireEvent.click(screen.getByTestId("agent-dock-toggle"));
  await waitFor(() => expect(dock().dataset.testid).toBe("agent-dock"));
  // One cycle for the dock to read its anchor, one for the chrome measure to read the dock.
  await settle();
  await settle();
}
const statusRight = () => screen.getByTestId("canvas-status").parentElement!.style.right;

beforeAll(installGeometry);
afterAll(removeGeometry);
beforeEach(() => {
  __resetAgentStores();
  localStorage.clear();
  mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const r of document.querySelectorAll("[data-agent-dock-root]")) r.remove();
  phone.pillH = 52;
  setWindow(1024, 768);
});

describe("BLOCK 1: the floating chat is no right column", () => {
  it("1440, a board selected: opening the unpinned chat keeps the Inspector and the sync status where they were", async () => {
    const { doc, frame } = board();
    renderHost(1440, doc);
    selectFrame(frame);
    await settle();
    const inspector = screen.getByTestId("maker-inspector");
    const before = { inspector: inspector.style.right, status: statusRight() };
    expect(before.inspector).toBe("12px");
    await openChat();
    expect(dock().hasAttribute("data-pinned")).toBe(false);
    expect({ inspector: screen.getByTestId("maker-inspector").style.right, status: statusRight() }).toEqual(before);
  });
});

describe("BLOCK 2: a phone is the viewport, not the dock's area; a resize never unpins", () => {
  it("pinned chat + Layers at 1440 keeps its pin at 964 (column) and 963 (sheet), and after growing back", async () => {
    localStorage.setItem(STORED, JSON.stringify({ open: true, tab: "layers", pinned: true }));
    const h = renderHost(1440, createCanvasDoc());
    await pinDock();
    await h.resize(964);
    expect(sidebar()!.dataset.fit).toBe("column");
    expect(dock().hasAttribute("data-pinned")).toBe(true);
    expect(dock().getAttribute("role")).not.toBe("dialog");
    await h.resize(963);
    expect(sidebar()!.dataset.fit).toBe("sheet");
    expect(dock().hasAttribute("data-pinned")).toBe(true);
    await h.resize(1440);
    expect(dock().hasAttribute("data-pinned")).toBe(true);
  });

  it.each([640, 660, 703])("%i px with Layers closed: the chat still offers Pin", async (w) => {
    renderHost(w, createCanvasDoc());
    await openChat();
    if (!within(dock()).queryByTestId("agent-pin")) fireEvent.click(await within(dock()).findByTestId("agent-expand"));
    expect(await within(dock()).findByTestId("agent-pin")).toBeTruthy();
  });
});

describe("WARN 3: at 390 the phone chips and the Inspector leave the rail switches tappable", () => {
  it("Inspect sits right of the rail; the open Inspector keeps the rail and its switches", async () => {
    const { doc, frame } = board();
    renderHost(390, doc);
    selectFrame(frame);
    await settle();
    const chip = screen.getByTestId("maker-inspector-open");
    expect(parseFloat(chip.style.left)).toBeGreaterThanOrEqual(RAIL_WIDTH_NARROW + 8);
    fireEvent.click(chip);
    await settle();
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    const rail = screen.getByTestId("canvas-rail");
    expect(rail.hidden).toBe(false);
    // The rail ends above the Inspector's bottom sheet (8px off the bottom, at most 46dvh tall).
    expect(rail.style.bottom).toBe("calc(46dvh + 16px)");
    fireEvent.click(screen.getByTestId("canvas-rail-layers"));
    await settle();
    expect(sidebar()!.dataset.fit).toBe("sheet");
  });

  it("Get direction starts right of the rail on a phone", async () => {
    const doc = createCanvasDoc();
    renderHost(390, doc);
    const card = screen.getByTestId("inspo-direction");
    expect(card.style.getPropertyValue("--dir-phone-left")).toBe(`${RAIL_WIDTH_NARROW + 8}px`);
    expect(card.className).not.toContain("max-sm:inset-x-2");
    expect(card.className).toContain("max-sm:left-(--dir-phone-left)");
  });
});

describe("WARN 4: on a phone the rail ends above the chat box as it grows", () => {
  it("a six-row draft (158px capsule) lifts the rail's end to 8px above it", async () => {
    renderHost(390, createCanvasDoc());
    await settle();
    expect(screen.getByTestId("canvas-rail").style.bottom).toBe(`${16 + 52 + 8}px`);
    phone.pillH = 158;
    await settle();
    await settle();
    expect(screen.getByTestId("canvas-rail").style.bottom).toBe(`${16 + 158 + 8}px`);
  });
});

describe("WARN 6: the empty-canvas hint sits between the left and right insets", () => {
  it("1440, Layers and pinned chat open: the hint clears both", async () => {
    localStorage.setItem(STORED, JSON.stringify({ open: true, tab: "layers", pinned: true }));
    renderHost(1440, createCanvasDoc());
    await pinDock();
    const hint = screen.getByTestId("canvas-empty");
    expect(hint.style.left).toBe(`${64 + parseFloat(sidebar()!.style.width)}px`);
    expect(hint.style.right).toBe(`${PIN}px`);
  });
});

describe("WARN 8: closing with the active rail switch keeps focus on it", () => {
  it("open Layers from the rail, switch to Assets in the panel, press the Assets switch: focus stays there", async () => {
    renderHost(1440, createCanvasDoc());
    const layers = screen.getByTestId("canvas-rail-layers");
    layers.focus();
    fireEvent.click(layers);
    await screen.findByTestId("canvas-sidebar");
    fireEvent.click(within(sidebar()!).getByTestId("canvas-sidebar-tab-assets"));
    const assets = screen.getByTestId("canvas-rail-assets");
    expect(assets.getAttribute("aria-pressed")).toBe("true");
    assets.focus();
    fireEvent.click(assets);
    await act(async () => undefined);
    expect(sidebar()).toBeNull();
    expect(document.activeElement).toBe(assets);
  });
});

