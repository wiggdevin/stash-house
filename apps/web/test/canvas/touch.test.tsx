/** Canvas audit #5: pinch zoom and 44px toolbar targets on a phone. */
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { pinchViewport } from "@/canvas/gesture";
import { MAX_ZOOM, screenToWorld } from "@/canvas/viewport";

describe("pinchViewport", () => {
  const start = { x: 100, y: 50, zoom: 1 };
  it("zooms by the finger spread about the midpoint", () => {
    const v = pinchViewport(start, { x: 100, y: 100 }, { x: 200, y: 100 }, { x: 50, y: 100 }, { x: 250, y: 100 });
    expect(v.zoom).toBe(2);
    // The world point under the start midpoint (150, 100) stays there.
    expect(screenToWorld(v, { x: 150, y: 100 })).toEqual(screenToWorld(start, { x: 150, y: 100 }));
  });
  it("pans with the midpoint at the same spread", () => {
    expect(pinchViewport(start, { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 30, y: 40 }, { x: 130, y: 40 })).toEqual({ x: 130, y: 90, zoom: 1 });
  });
  it("clamps the zoom and survives two fingers on one spot", () => {
    expect(pinchViewport(start, { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 0 }, { x: 1000, y: 0 }).zoom).toBe(MAX_ZOOM);
    expect(pinchViewport(start, { x: 5, y: 5 }, { x: 5, y: 5 }, { x: 5, y: 5 }, { x: 9, y: 9 }).zoom).toBe(1);
  });
});

describe("CanvasHost on a phone", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete window.stash;
  });
  const renderAt = (width: number, doc = createCanvasDoc()) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CanvasHost canvasId="t" doc={doc} viewportSize={{ width, height: 800 }} initialViewport={{ x: 0, y: 0, zoom: 1 }} />
      </QueryClientProvider>,
    );
    return doc;
  };
  const world = () => screen.getByTestId("canvas-world").style.transform;
  const touch = (type: "pointerDown" | "pointerMove" | "pointerUp", el: Element, id: number, x: number, y: number) =>
    fireEvent[type](el, { pointerId: id, pointerType: "touch", button: 0, clientX: x, clientY: y });

  it("pinches to zoom about the fingers, even when a finger lands on a node, without moving the node", () => {
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "i", itemKind: "image", x: 150, y: 100, width: 100, height: 100, cache: { title: "A" } }, LOCAL);
    renderAt(390, doc);
    const host = screen.getByTestId("canvas-host");
    touch("pointerDown", screen.getByTestId(`canvas-node-${a}`), 1, 150, 100);
    touch("pointerDown", host, 2, 250, 100);
    touch("pointerMove", host, 2, 350, 100); // spread 100 → 200: zoom 2 about the midpoint
    touch("pointerUp", host, 2, 350, 100);
    touch("pointerUp", host, 1, 150, 100);
    // Start midpoint (200, 100) is world (200, 100); the new midpoint is (250, 100), so x = 250 - 200·2.
    expect(world()).toBe("translate(-150px, -100px) scale(2)");
    expect(ops.listItemNodes(doc)[0]!.left).toBe(150);
  });

  it("gives every toolbar target 44px and no shrink, and drops tools that cannot act yet", () => {
    renderAt(390);
    const bar = screen.getByTestId("canvas-toolbar");
    const buttons = [...bar.querySelectorAll("button")];
    for (const b of buttons) expect(b.className, b.dataset.testid).toMatch(/\b(size-11|h-11)\b/);
    for (const b of buttons) expect(b.className + (b.parentElement === bar ? "" : b.parentElement!.className)).toMatch(/\bshrink-0\b/);
    const ids = buttons.map((b) => b.dataset.testid);
    // Round 2 (2026-12-11): on a phone the library, zoom buttons, Fit and Snap sit in More; the % button still fits.
    expect(ids).toEqual(["canvas-tool-zoom", "canvas-tool-new-frame", "canvas-tool-more", "canvas-tool-settings"]);
  });

  it("keeps the full toolbar on a wide screen", () => {
    renderAt(1440);
    const ids = [...screen.getByTestId("canvas-toolbar").querySelectorAll("button")].map((b) => b.dataset.testid);
    expect(ids).toContain("canvas-tool-zoom-in");
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    expect(screen.getByTestId("canvas-tool-add-text")).toBeTruthy();
    expect(ids).toContain("canvas-tool-delete");
  });
});
