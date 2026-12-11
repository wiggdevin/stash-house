/**
 * Forward compatibility (W3 cards slice 1): the canvas of a release that does not know a node type opens a document
 * that holds one: it draws the rest, the layer list builds, and select all, marquee, move and delete keep working.
 */
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";

const SIZE = { width: 1200, height: 800 };

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

describe("a node type this release does not know", () => {
  it("opens, lists layers, marquee-selects and deletes around it without a crash", async () => {
    const doc = createCanvasDoc();
    const m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({
      id: "fx1", type: "future-kind", name: "Later", orderIndex: "a0", parentId: null,
      left: 0, top: 0, width: 200, height: 120, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, rows: [{ a: 1 }],
    })) m.set(k, v);
    doc.getMap("artboards").set("fx1", m);
    const item = ops.placeItem(doc, { itemId: "i1", itemKind: "image", x: 300, y: 0, cache: { title: "Img", width: 100, height: 100 } }, LOCAL);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 600, y: 400, zoom: 1 }} />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId(`canvas-node-${item}`)).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    fireEvent.click(await screen.findByTestId("canvas-sidebar-tab-layers"));
    expect(screen.getByTestId("canvas-sidebar")).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-sidebar-close"));
    const host = screen.getByTestId("canvas-host");
    // A marquee over both: only the known node is picked; Delete removes it and leaves the unknown one.
    fireEvent.pointerDown(host, { button: 0, clientX: 300, clientY: 200, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 1100, clientY: 600, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    fireEvent.keyDown(host, { key: "Delete" });
    expect(doc.getMap("artboards").has(item)).toBe(false);
    expect(doc.getMap("artboards").has("fx1")).toBe(true);
  });
});
