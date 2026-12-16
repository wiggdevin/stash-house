/**
 * Canvas audit B01: a drag owns its undo step until it settles. Duplicate, Delete, a nudge or Undo pressed while the
 * pointer is still down must not join that step: Escape would put the drag back and leave their writes with no undo.
 */
import { addCard, createCanvasDoc, listCards, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { moreTool } from "./more-tool";

const SIZE = { width: 1000, height: 800 };

function renderHost(doc = createCanvasDoc()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return host;
}
const place = (doc: ReturnType<typeof createCanvasDoc>, x: number, y: number) =>
  ops.placeItem(doc, { itemId: `item-${x}-${y}`, itemKind: "image", x, y, width: 200, height: 200, cache: { title: `At ${x},${y}` } }, LOCAL);

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

/** Press node `a`, drag it 60 to the right, and leave the pointer down. */
function holdDrag(host: HTMLElement, a: string) {
  fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
  for (const x of [520, 560]) fireEvent.pointerMove(host, { clientX: x, clientY: 400, pointerId: 1 });
}

describe("B01 keys during a held drag", () => {
  it("Duplicate then Escape leaves no copy without an undo step", () => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    const host = renderHost(doc);
    holdDrag(host, a);
    fireEvent.keyDown(host, { key: "d", metaKey: true });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(ops.listItemNodes(doc).map((n) => n.left)).toEqual([0]);
  });

  it("Undo waits until the drag ends", () => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    const host = renderHost(doc);
    // An earlier step: a nudge to 10.
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.keyDown(host, { key: "ArrowRight" });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(10);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 510, clientY: 400, pointerId: 1 });
    for (const x of [530, 570]) fireEvent.pointerMove(host, { clientX: x, clientY: 400, pointerId: 1 });
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    fireEvent.pointerUp(host, { clientX: 570, clientY: 400, pointerId: 1 });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(70);
    // The drag is one step and the nudge is still there to undo.
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(10);
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(0);
  });

  it("Delete and a nudge during the drag write nothing", () => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    const host = renderHost(doc);
    holdDrag(host, a);
    fireEvent.keyDown(host, { key: "ArrowRight" });
    fireEvent.keyDown(host, { key: "Delete" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(ops.listItemNodes(doc).map((n) => n.left)).toEqual([0]);
  });

  it("a press that has not moved ends, so Duplicate gets its own undo step", () => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    const host = renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.keyDown(host, { key: "d", metaKey: true });
    expect(ops.listItemNodes(doc)).toHaveLength(2);
    // The press is over: moving the pointer now drags nothing.
    fireEvent.pointerMove(host, { clientX: 560, clientY: 400, pointerId: 1 });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(ops.listItemNodes(doc)).toHaveLength(2);
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(ops.listItemNodes(doc).map((n) => n.left)).toEqual([0]);
  });

  it("a modifier key during a press does not end it: the drag still moves the card", () => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    const host = renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    for (const key of ["Alt", "Shift", "Meta"]) fireEvent.keyDown(host, { key });
    fireEvent.pointerMove(host, { clientX: 560, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 560, clientY: 400, pointerId: 1 });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(60);
  });

  it("a note card: Duplicate then Escape during its drag leaves one card where it was", () => {
    const doc = createCanvasDoc();
    const c = addCard(doc, { cardKind: "note", title: "Plan", x: 0, y: 0 }, LOCAL);
    const host = renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-card-${c}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    for (const x of [520, 560]) fireEvent.pointerMove(host, { clientX: x, clientY: 400, pointerId: 1 });
    fireEvent.keyDown(host, { key: "d", metaKey: true });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(listCards(doc).map((n) => n.left)).toEqual([0]);
  });
});

describe("B01 toolbar and menu actions during a held drag (review BLOCK)", () => {
  const HELD = "did nothing while a drag was held. Try again.";

  it("toolbar Delete, then Escape, then Cmd+Z leaves the card where it was", () => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    const host = renderHost(doc);
    holdDrag(host, a);
    fireEvent.click(screen.getByTestId("canvas-tool-delete"));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(ops.listItemNodes(doc).map((n) => n.left)).toEqual([0]);
  });

  it.each([
    ["delete", "Delete"],
    ["display", "Display"],
    ["add-note", "New note"],
    ["add-checklist", "New checklist"],
  ])("toolbar %s writes nothing and says why", (tool, what) => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    const host = renderHost(doc);
    const before = JSON.stringify(doc.getMap("artboards").toJSON());
    holdDrag(host, a);
    if (tool.startsWith("add-")) fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    fireEvent.click(moreTool(`canvas-tool-${tool}`));
    expect(screen.getByTestId("canvas-error").textContent).toBe(`${what} ${HELD}`);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(JSON.stringify(doc.getMap("artboards").toJSON())).toBe(before);
  });

  it("the New frame menu writes nothing during the drag", () => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    const host = renderHost(doc);
    const before = JSON.stringify(doc.getMap("artboards").toJSON());
    holdDrag(host, a);
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    fireEvent.click(screen.getByTestId("maker-new-frame-board-free"));
    expect(screen.getByTestId("canvas-error").textContent).toBe(`New frame ${HELD}`);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(JSON.stringify(doc.getMap("artboards").toJSON())).toBe(before);
  });

  it("toolbar Explode writes nothing during the drag of the kit", () => {
    const doc = createCanvasDoc();
    const k = ops.placeItem(doc, { itemId: "kit-1", itemKind: "design-kit", x: 0, y: 0, width: 200, height: 200, parts: ["palette", "prompt"], cache: { title: "Kit" } }, LOCAL);
    const host = renderHost(doc);
    holdDrag(host, k);
    fireEvent.click(moreTool("canvas-tool-explode"));
    expect(screen.getByTestId("canvas-error").textContent).toBe(`Explode ${HELD}`);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([k]);
  });

  it("toolbar Detach writes nothing during the drag of the part", () => {
    const doc = createCanvasDoc();
    const k = ops.placeItem(doc, { itemId: "kit-1", itemKind: "design-kit", x: 0, y: 0, width: 200, height: 200, parts: ["palette", "prompt"], cache: { title: "Kit" } }, LOCAL);
    const [palette] = ops.explode(doc, k, LOCAL);
    const host = renderHost(doc);
    holdDrag(host, palette!);
    fireEvent.click(moreTool("canvas-tool-detach"));
    expect(screen.getByTestId("canvas-error").textContent).toBe(`Detach ${HELD}`);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(ops.listItemNodes(doc).find((n) => n.part === "palette")).toMatchObject({ id: palette, detachedFrom: null, parentId: k });
  });
});

describe("B01 Lock, Arrange and Make motion during a held drag", () => {
  it.each([
    ["lock", "Lock"],
    ["arrange-front", "Arrange"],
    ["motion", "Make motion"],
  ])("toolbar %s writes nothing and says why", (tool, what) => {
    const doc = createCanvasDoc();
    place(doc, 300, 0);
    const a = place(doc, 0, 0);
    const host = renderHost(doc);
    const before = JSON.stringify(doc.getMap("artboards").toJSON());
    holdDrag(host, a);
    fireEvent.click(moreTool(`canvas-tool-${tool}`));
    expect(screen.getByTestId("canvas-error").textContent).toBe(`${what} did nothing while a drag was held. Try again.`);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(JSON.stringify(doc.getMap("artboards").toJSON())).toBe(before);
  });
});

describe("B01 keys refused during a held drag say why (review WARN)", () => {
  it.each([
    [{ key: "d", metaKey: true }, "Duplicate"],
    [{ key: "Delete" }, "Delete"],
    [{ key: "Backspace" }, "Delete"],
    [{ key: "ArrowRight" }, "Move"],
    [{ key: "z", metaKey: true }, "Undo"],
    [{ key: "z", metaKey: true, shiftKey: true }, "Redo"],
  ])("%o shows the notice, and it stays while the drag goes on", (key, what) => {
    const doc = createCanvasDoc();
    const a = place(doc, 0, 0);
    const host = renderHost(doc);
    holdDrag(host, a);
    // A held key's repeats say nothing: only the first press does.
    fireEvent.keyDown(host, { ...key, repeat: true });
    expect(screen.queryByTestId("canvas-error")).toBeNull();
    fireEvent.keyDown(host, key);
    expect(screen.getByTestId("canvas-error").textContent).toBe(`${what} did nothing while a drag was held. Try again.`);
    fireEvent.pointerMove(host, { clientX: 600, clientY: 400, pointerId: 1 });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(100);
    expect(screen.getByTestId("canvas-error").textContent).toBe(`${what} did nothing while a drag was held. Try again.`);
  });
});
