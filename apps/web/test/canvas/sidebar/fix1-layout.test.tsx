/**
 * W2-4a fix batch 1, B2: one width budget for the left sidebar and the right column (pinned dock or docked Inspector).
 * The sidebar column is clamped so MIN_FREE (220px) of canvas stays free; when the minimum sidebar cannot fit beside
 * it, the sidebar covers the screen (sheet) and reserves nothing (fix batch 2 deleted the overlay mode). The toolbar
 * centres in and is capped to the real free band (never a negative band hidden as "no limit").
 */
import { createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { MIN_FREE, sidebarFit } from "@/canvas/layout";

const PIN = 400;
/** A docked board Inspector: DOCK_WIDTH 280 + DOCK_GAP 12. */
const INSPECTOR = 292;

/** The expected fit per viewport, stored width and right column (hand-worked from MIN_FREE 220 and the 280 minimum). */
const TABLE: { w: number; width: 360 | 640; right: "dock" | "inspector"; mode: string; shown: number; reserve: number; max: number }[] = [
  { w: 641, width: 360, right: "dock", mode: "sheet", shown: 641, reserve: 0, max: 640 },
  { w: 641, width: 640, right: "dock", mode: "sheet", shown: 641, reserve: 0, max: 640 },
  { w: 800, width: 360, right: "dock", mode: "sheet", shown: 800, reserve: 0, max: 640 },
  { w: 800, width: 640, right: "dock", mode: "sheet", shown: 800, reserve: 0, max: 640 },
  { w: 900, width: 360, right: "dock", mode: "column", shown: 280, reserve: 280, max: 280 },
  { w: 900, width: 640, right: "dock", mode: "column", shown: 280, reserve: 280, max: 280 },
  { w: 1024, width: 360, right: "dock", mode: "column", shown: 360, reserve: 360, max: 404 },
  { w: 1024, width: 640, right: "dock", mode: "column", shown: 404, reserve: 404, max: 404 },
  { w: 641, width: 360, right: "inspector", mode: "sheet", shown: 641, reserve: 0, max: 640 },
  { w: 641, width: 640, right: "inspector", mode: "sheet", shown: 641, reserve: 0, max: 640 },
  { w: 800, width: 360, right: "inspector", mode: "column", shown: 288, reserve: 288, max: 288 },
  { w: 800, width: 640, right: "inspector", mode: "column", shown: 288, reserve: 288, max: 288 },
  { w: 900, width: 360, right: "inspector", mode: "column", shown: 360, reserve: 360, max: 388 },
  { w: 900, width: 640, right: "inspector", mode: "column", shown: 388, reserve: 388, max: 388 },
  { w: 1024, width: 360, right: "inspector", mode: "column", shown: 360, reserve: 360, max: 512 },
  { w: 1024, width: 640, right: "inspector", mode: "column", shown: 512, reserve: 512, max: 512 },
];

describe("B2: sidebarFit (pure)", () => {
  it.each(TABLE)("$w px, width $width, $right: $mode at $shown", ({ w, width, right, mode, shown, reserve, max }) => {
    const r = right === "dock" ? PIN : INSPECTOR;
    const fit = sidebarFit({ viewport: w, right: r, width, open: true, narrow: w < 640, min: 280 });
    expect(fit).toEqual({ mode, width: shown, reserve, max });
    // A column always leaves the free band.
    if (mode === "column") expect(w - reserve - r).toBeGreaterThanOrEqual(MIN_FREE);
  });
  it("closed takes nothing; under 640 it is a sheet", () => {
    expect(sidebarFit({ viewport: 1440, right: 0, width: 360, open: false, narrow: false, min: 280 })).toEqual({ mode: "closed", width: 0, reserve: 0, max: 640 });
    expect(sidebarFit({ viewport: 390, right: 0, width: 360, open: true, narrow: true, min: 280 })).toEqual({ mode: "sheet", width: 390, reserve: 0, max: 640 });
  });
});

/** Renders with a docked board Inspector open on the right (a selected board). */
function renderAt(w: number, width: number) {
  localStorage.setItem("stash.canvas.sidebar", JSON.stringify({ open: true, tab: "layers", pinned: true }));
  localStorage.setItem("stash.tray.width", String(width));
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: w, height: 800 }} initialViewport={{ x: w / 2, y: 400, zoom: 1 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: w, bottom: 800, width: w, height: 800, x: 0, y: 0, toJSON: () => ({}) });
  fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerUp(host, { pointerId: 1 });
}

const toolbar = () => screen.getByTestId("canvas-toolbar");

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], boards: [] }), { status: 200 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/**
 * The mode comes from logical state (a pinned dock, an open Inspector), never from measured chrome, so a fake
 * measured dock cannot drive it: the dock rows run with the real pinned dock in fix2-width.test.tsx.
 */
describe("B2: the host shares one budget between the sidebar and the right column", () => {
  it.each(TABLE.filter((r) => r.right === "inspector"))("$w px, width $width, $right: $mode, the toolbar in the free band", async ({ w, width, mode, shown, reserve }) => {
    renderAt(w, width);
    if (mode === "sheet") {
      // No room beside the Inspector the selection opened: the sidebar closes, it never covers the board (lead fix).
      await waitFor(() => expect(screen.queryByTestId("canvas-sidebar")).toBeNull());
      expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(false);
      return;
    }
    const bar = await screen.findByTestId("canvas-sidebar");
    await waitFor(() => expect(bar.dataset.fit).toBe(mode));
    {
      await waitFor(() => expect(bar.style.width).toBe(`${shown}px`));
      expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(false);
    }
    // The docked Inspector stops above the toolbar, so the toolbar shares the bottom with nothing on the right.
    const chat = 0;
    await waitFor(() => expect(parseFloat(toolbar().style.left)).toBe(reserve + (w - reserve - chat) / 2));
    const max = parseFloat(toolbar().style.maxWidth);
    expect(max).toBe(w - reserve - chat - 32);
    expect(max).toBeGreaterThan(0);
    // No overlap: the sidebar's reserved column and the toolbar's band never cross.
    expect(parseFloat(toolbar().style.left) - max / 2).toBeGreaterThanOrEqual(reserve);
  });
});
