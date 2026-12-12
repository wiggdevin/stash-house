/**
 * W2-4a fix batch 2, R1 and R2 (B2 and W6 residual): two sidebar modes. A column when the free band beside the right
 * column (pinned dock, docked Inspector) keeps MIN_FREE with the column at least TRAY_WIDTH.min; it reserves its shown
 * width for the toolbar, the fit, placement and the agent's visible band. Else a full-surface sheet that reserves
 * nothing and closes on a layer pick. The right column for the choice is the logical state (pinned, Inspector open),
 * never a measure of chrome the sheet hides, so the mode settles. The stored (preferred) width is not the shown width:
 * the resize handle clamps to the allowed maximum.
 */
import type { AgentContext } from "@stash/schema";
import { addText, createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BAND_MARGIN } from "@/agent-ui/dock/visibleBand";
import { __resetAgentStores } from "@/agent-ui/store";
import { MIN_FREE, RAIL_WIDTH, sidebarFit } from "@/canvas/layout";

/** The always-shown left rail (2026-12-11): the host budgets the width right of it. */
const R = RAIL_WIDTH;
import { estimateOf, json, mockFetch } from "../../agent/ui/helpers";
import { dock, installGeometry, layerBox, PIN, pinDock, removeGeometry, renderHost, setWindow, settle, sidebar } from "./fix2-host";

const reader: { current: (() => AgentContext) | null } = { current: null };
vi.mock("@/maker/site/start", async (orig) => ({
  ...(await orig<typeof import("@/maker/site/start")>()),
  registerCanvasChat: (_id: string, read: () => AgentContext) => {
    reader.current = read;
    return () => {};
  },
}));

const STORED = "stash.canvas.sidebar";
const WIDTH = "stash.tray.width";
/** A docked board Inspector: DOCK_WIDTH 280 + DOCK_GAP 12. */
const INSPECTOR = 292;

describe("R2: sidebarFit has two modes", () => {
  const T = [
    { w: 1440, right: 0, width: 360, mode: "column", shown: 360, max: 640 },
    { w: 1440, right: 0, width: 640, mode: "column", shown: 640, max: 640 },
    { w: 1024, right: PIN, width: 640, mode: "column", shown: 404, max: 404 },
    { w: 900, right: PIN, width: 360, mode: "column", shown: 280, max: 280 },
    { w: 899, right: PIN, width: 360, mode: "sheet", shown: 899, max: 640 },
    { w: 800, right: PIN, width: 360, mode: "sheet", shown: 800, max: 640 },
    { w: 680, right: PIN, width: 360, mode: "sheet", shown: 680, max: 640 },
    { w: 660, right: PIN, width: 360, mode: "sheet", shown: 660, max: 640 },
    { w: 800, right: INSPECTOR, width: 640, mode: "column", shown: 288, max: 288 },
    { w: 700, right: INSPECTOR, width: 360, mode: "sheet", shown: 700, max: 640 },
  ] as const;
  it.each(T)("$w px, right $right, width $width: $mode at $shown (max $max)", ({ w, right, width, mode, shown, max }) => {
    const fit = sidebarFit({ viewport: w, right, width, open: true, narrow: false, min: 280 });
    expect(fit).toEqual({ mode, width: shown, reserve: mode === "column" ? shown : 0, max });
    if (mode === "column") expect(w - shown - right).toBeGreaterThanOrEqual(MIN_FREE);
  });
  it("closed takes nothing; under 640 it is always a sheet; there is no overlay", () => {
    expect(sidebarFit({ viewport: 1440, right: 0, width: 360, open: false, narrow: false, min: 280 })).toMatchObject({ mode: "closed", width: 0, reserve: 0 });
    expect(sidebarFit({ viewport: 390, right: 0, width: 360, open: true, narrow: true, min: 280 })).toMatchObject({ mode: "sheet", width: 390, reserve: 0 });
    for (let w = 640; w <= 1440; w += 7)
      for (const right of [0, INSPECTOR, PIN]) expect(["column", "sheet"]).toContain(sidebarFit({ viewport: w, right, width: 640, open: true, narrow: false, min: 280 }).mode);
  });
});

function scene() {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const text = addText(doc, { frameId: frame, x: 1000, y: 40, width: 600, height: 120, text: "Edge" }, LOCAL);
  return { doc, frame, text };
}

beforeAll(installGeometry);
afterAll(removeGeometry);
beforeEach(() => {
  __resetAgentStores();
  localStorage.clear();
  reader.current = null;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setWindow(1024, 768);
});

const handle = () => screen.getByTestId("canvas-tray-resize");
const shownWidth = () => parseFloat(sidebar()!.style.width);

describe("R1: the stored width is kept apart from the shown width", () => {
  beforeEach(() => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    localStorage.setItem(STORED, JSON.stringify({ open: true, tab: "layers", pinned: true }));
  });

  it("1440 with nothing on the right: a pointer drag and End grow it from 360", async () => {
    renderHost(1440, createCanvasDoc());
    await waitFor(() => expect(shownWidth()).toBe(360));
    fireEvent.pointerDown(handle(), { button: 0, clientX: 360, pointerId: 1 });
    fireEvent.pointerMove(handle(), { clientX: 460, pointerId: 1 });
    fireEvent.pointerUp(handle(), { clientX: 460, pointerId: 1 });
    expect(shownWidth()).toBe(460);
    expect(localStorage.getItem(WIDTH)).toBe("460");
    fireEvent.keyDown(handle(), { key: "End" });
    expect(shownWidth()).toBe(640);
    expect(localStorage.getItem(WIDTH)).toBe("640");
  });

  it("shrinks to 280, then grows again", async () => {
    renderHost(1440, createCanvasDoc());
    await waitFor(() => expect(shownWidth()).toBe(360));
    fireEvent.keyDown(handle(), { key: "Home" });
    expect(shownWidth()).toBe(280);
    fireEvent.pointerDown(handle(), { button: 0, clientX: 280, pointerId: 1 });
    fireEvent.pointerMove(handle(), { clientX: 500, pointerId: 1 });
    fireEvent.pointerUp(handle(), { clientX: 500, pointerId: 1 });
    expect(shownWidth()).toBe(500);
    expect(localStorage.getItem(WIDTH)).toBe("500");
  });

  it("a viewport shrink then grow gives the preferred width back; the handle stops at the allowed maximum", async () => {
    localStorage.setItem(WIDTH, "640");
    const h = renderHost(1440, createCanvasDoc());
    await waitFor(() => expect(shownWidth()).toBe(640));
    await h.resize(760);
    expect(sidebar()!.dataset.fit).toBe("column");
    expect(shownWidth()).toBe(760 - R - MIN_FREE);
    // End at 760 asks for 640: it stops at the allowed maximum (476 right of the rail), and that is what it stores.
    fireEvent.keyDown(handle(), { key: "End" });
    expect(shownWidth()).toBe(476);
    await h.resize(1440);
    expect(shownWidth()).toBe(476);
    localStorage.setItem(WIDTH, "640");
    cleanup();
    const h2 = renderHost(760, createCanvasDoc());
    await waitFor(() => expect(shownWidth()).toBe(476));
    await h2.resize(1440);
    expect(shownWidth()).toBe(640);
  });
});

/** The state that must not flip between measure cycles. */
const snapshot = () => ({
  fit: sidebar()?.dataset.fit ?? "closed",
  width: sidebar()?.style.width ?? "",
  dockHidden: dock().style.visibility === "hidden",
  sheetAttr: screen.getByTestId("canvas-host").hasAttribute("data-sheet-open"),
  left: sidebar()?.style.left ?? "",
});

/** The world band from the agent's send-time context, in screen x. */
function visibleScreenX(): { left: number; right: number } | null {
  const v = reader.current!().visible;
  if (!v) return null;
  const m = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(screen.getByTestId("canvas-world").style.transform)!;
  const [x, z] = [Number(m[1]), Number(m[3])];
  return { left: v.x * z + x, right: (v.x + v.width) * z + x };
}

// The column needs RAIL 64 + 280 + PIN 400 + MIN_FREE 220 = 964 px.
const WIDTHS = [640, 660, 679, 680, 799, 800, 899, 900, 963, 964, 1024];

describe("R2: with the real pinned dock the mode settles, and each mode keeps the canvas it reports clear", () => {
  beforeEach(() => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/generate/estimate": () => json({ estimate: estimateOf() }),
    });
    localStorage.setItem(STORED, JSON.stringify({ open: true, tab: "layers", pinned: true }));
  });

  it.each(WIDTHS)("%i px", async (w) => {
    const { doc, frame, text } = scene();
    const h = renderHost(1440, doc);
    await pinDock();
    await h.resize(w);
    const column = w - R - PIN - MIN_FREE >= 280;
    const reserve = column ? Math.min(360, w - R - PIN - MIN_FREE) : 0;
    // Stable across two more measure cycles: no flip of mode, width, the dock's visibility or the panel's edge.
    const a = snapshot();
    await settle();
    const b = snapshot();
    await settle();
    expect(snapshot()).toEqual(a);
    expect(b).toEqual(a);
    expect(a.fit).toBe(column ? "column" : "sheet");
    expect(a.dockHidden).toBe(!column);
    expect(a.sheetAttr).toBe(!column);
    if (column) {
      expect(a.width).toBe(`${reserve}px`);
      // The column starts right of the rail.
      expect(a.left).toBe(`${R}px`);
      // The agent's visible band is in the exposed band.
      const band = visibleScreenX()!;
      expect(band.left).toBeGreaterThanOrEqual(R + reserve + BAND_MARGIN - 1);
      expect(band.right).toBeLessThanOrEqual(w - PIN - BAND_MARGIN + 1);
    } else {
      // The sheet covers the canvas: the agent is told nothing is visible.
      expect(visibleScreenX()).toBeNull();
    }
    // A layer pick fits the layer into the exposed band; the sheet closes first.
    fireEvent.click(within(sidebar()!).getByTestId(`canvas-layer-row-${text}`));
    await settle();
    if (column) expect(sidebar()).not.toBeNull();
    else expect(sidebar()).toBeNull();
    expect(dock().style.visibility).not.toBe("hidden");
    const box = layerBox(doc, frame, text);
    expect(box.left).toBeGreaterThanOrEqual((column ? R + reserve : 0) - 1);
    expect(box.right).toBeLessThanOrEqual(w - PIN + 1);
  });

  it("resizing across the switch both ways (964 ↔ 963 ↔ 660) settles each time", async () => {
    const h = renderHost(1440, createCanvasDoc());
    await pinDock();
    for (const [w, mode] of [[964, "column"], [963, "sheet"], [660, "sheet"], [964, "column"], [963, "sheet"], [1024, "column"]] as const) {
      await h.resize(w);
      const a = snapshot();
      await settle();
      expect(snapshot()).toEqual(a);
      expect(a.fit).toBe(mode);
      expect(a.dockHidden).toBe(mode === "sheet");
    }
  });

  it.each([964, 1024])("%i px column: generation is placed in the exposed band", async (w) => {
    const h = renderHost(1440, createCanvasDoc(), true);
    await pinDock();
    await h.resize(w);
    const reserve = R + Math.min(360, w - R - PIN - MIN_FREE);
    fireEvent.click(within(dock()).getByTestId("agent-image-toggle"));
    fireEvent.change(await within(dock()).findByTestId("prompt-input"), { target: { value: "a chair" } });
    fireEvent.click(within(dock()).getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    const f = (globalThis.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls.find(([u, i]) => String(u).startsWith("/api/generate/estimate") && i?.method === "POST")!;
    const canvas = (JSON.parse(String(f[1].body)) as { canvas: { x: number } }).canvas;
    const m = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(screen.getByTestId("canvas-world").style.transform)!;
    const sx = canvas.x * Number(m[3]) + Number(m[1]);
    expect(sx).toBeGreaterThan(reserve);
    expect(sx).toBeLessThan(w - PIN);
  });

  it("700 px, no pin: a column until a layer pick opens the Inspector; the pick then closes the sheet and fits left of the Inspector", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    localStorage.setItem(STORED, JSON.stringify({ open: true, tab: "layers", pinned: true }));
    const { doc, frame, text } = scene();
    renderHost(700, doc);
    await settle();
    expect(sidebar()!.dataset.fit).toBe("column");
    fireEvent.click(within(sidebar()!).getByTestId(`canvas-layer-row-${text}`));
    await settle();
    expect(sidebar()).toBeNull();
    const box = layerBox(doc, frame, text);
    expect(box.left).toBeGreaterThanOrEqual(-1);
    expect(box.right).toBeLessThanOrEqual(700 - INSPECTOR + 1);
  });

  it("700 px, no pin: a board selected on the canvas opens its Inspector and the sidebar closes instead of covering the board", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    localStorage.setItem(STORED, JSON.stringify({ open: true, tab: "layers", pinned: true }));
    const { doc, frame } = scene();
    renderHost(700, doc);
    await settle();
    expect(sidebar()!.dataset.fit).toBe("column");
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    await settle();
    await settle();
    expect(sidebar()).toBeNull();
    expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(false);
  });

  it("an Inspector on the right counts as logical state too: 900 px with a board selected is a 324 column", async () => {
    const { doc, frame } = scene();
    renderHost(900, doc);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    await settle();
    const a = snapshot();
    await settle();
    expect(snapshot()).toEqual(a);
    expect(a).toMatchObject({ fit: "column", width: `${900 - R - INSPECTOR - MIN_FREE}px`, sheetAttr: false });
    act(() => undefined);
  });
});
