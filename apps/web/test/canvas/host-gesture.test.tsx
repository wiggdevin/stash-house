/** Canvas audit #2 and #10 in the host: marquee select, Space and middle-button pan, one undo step per drag. */
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

const SIZE = { width: 1000, height: 800 };

function renderHost(doc = createCanvasDoc()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} />
    </QueryClientProvider>,
  );
  // The host has its real size: moves use its bounds even with pointer capture.
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return doc;
}

// 200×200 world boxes; at zoom 1 with the view at (500, 400), world (x, y) is screen (x + 500, y + 400).
const place = (doc: ReturnType<typeof createCanvasDoc>, x: number, y: number) =>
  ops.placeItem(doc, { itemId: `item-${x}-${y}`, itemKind: "image", x, y, width: 200, height: 200, cache: { title: `At ${x},${y}` } }, LOCAL);
const isSelected = (id: string) => screen.getByTestId(`canvas-node-${id}`).dataset.selected === "true";
const world = () => screen.getByTestId("canvas-world").style.transform;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

describe("CanvasHost gestures", () => {
  it("allows a panel to scroll sideways only while it has room in that direction", () => {
    renderHost();
    const panel = document.createElement("div");
    panel.dataset.panelScroll = "";
    panel.style.overflowX = "auto";
    Object.defineProperties(panel, { clientWidth: { value: 100 }, scrollWidth: { value: 300 } });
    screen.getByTestId("canvas-host").appendChild(panel);
    const wheel = (deltaX: number) => fireEvent.wheel(panel, { deltaX, deltaY: 2, cancelable: true });
    const before = world();
    expect(wheel(-91)).toBe(false);
    expect(wheel(91)).toBe(true);
    panel.scrollLeft = 200;
    expect(wheel(91)).toBe(false);
    expect(wheel(-91)).toBe(true);
    expect(world()).toBe(before);
  });

  it("selects what a marquee drawn on the empty canvas touches, and Shift adds to it", () => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    const b = place(doc, 400, 0);
    const c = place(doc, 0, 300);
    renderHost(doc);
    const host = screen.getByTestId("canvas-host");

    fireEvent.pointerDown(host, { button: 0, clientX: 380, clientY: 280, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 1000, clientY: 420, pointerId: 1 });
    const m = screen.getByTestId("canvas-marquee");
    expect([m.style.left, m.style.top, m.style.width, m.style.height]).toEqual(["380px", "280px", "620px", "140px"]);
    fireEvent.pointerUp(host, { pointerId: 1 });
    expect(screen.queryByTestId("canvas-marquee")).toBeNull();
    expect([isSelected(a), isSelected(b), isSelected(c)]).toEqual([true, true, false]);
    // Nothing moved: a marquee is not a pan.
    expect(world()).toBe("translate(500px, 400px) scale(1)");

    fireEvent.pointerDown(host, { button: 0, shiftKey: true, clientX: 450, clientY: 650, pointerId: 2 });
    fireEvent.pointerMove(host, { clientX: 520, clientY: 720, pointerId: 2 });
    fireEvent.pointerUp(host, { pointerId: 2 });
    expect([isSelected(a), isSelected(b), isSelected(c)]).toEqual([true, true, true]);

    // A plain click on the empty canvas still clears the selection.
    fireEvent.pointerDown(host, { button: 0, clientX: 50, clientY: 50, pointerId: 3 });
    fireEvent.pointerUp(host, { pointerId: 3 });
    expect([isSelected(a), isSelected(b), isSelected(c)]).toEqual([false, false, false]);
  });

  it("pans with Space held, over a node too, without moving it; the cursor shows the hand", () => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    renderHost(doc);
    const host = screen.getByTestId("canvas-host");
    fireEvent.keyDown(host, { key: " " });
    expect(host.dataset.hand).toBe("grab");

    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    expect(host.dataset.hand).toBe("grabbing");
    fireEvent.pointerMove(host, { clientX: 560, clientY: 430, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    expect(world()).toBe("translate(560px, 430px) scale(1)");
    expect(ops.listItemNodes(doc)[0]!.left).toBe(0);
    expect(isSelected(a)).toBe(false);

    fireEvent.keyUp(host, { key: " " });
    expect(host.dataset.hand).toBeUndefined();
    // Without Space a drag on the node moves it again.
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 560, clientY: 430, pointerId: 2 });
    fireEvent.pointerMove(host, { clientX: 580, clientY: 430, pointerId: 2 });
    fireEvent.pointerUp(host, { clientX: 580, clientY: 430, pointerId: 2 });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(20);
  });

  it("leaves Space to a focused control", () => {
    renderHost();
    fireEvent.keyDown(screen.getByTestId("canvas-tool-delete"), { key: " " });
    expect(screen.getByTestId("canvas-host").dataset.hand).toBeUndefined();
  });

  it("pans with the middle button over a node", () => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    renderHost(doc);
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 1, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 450, clientY: 380, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    expect(world()).toBe("translate(450px, 380px) scale(1)");
    expect(ops.listItemNodes(doc)[0]!.left).toBe(0);
  });

  it("makes a drag one undo step that the next edit does not merge into", () => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    renderHost(doc);
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    for (const x of [510, 530, 560]) fireEvent.pointerMove(host, { clientX: x, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 560, clientY: 400, pointerId: 1 });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(60);
    // An arrow nudge right after the drag (well inside the 500ms capture window) is its own step.
    fireEvent.keyDown(host, { key: "ArrowRight" });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(70);
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(60);
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(0);
  });
});
