/** N2a: lock and stack order for top-level cards and frames, by toolbar, frame inspector and keys. */
import { addLayer, addShape, addText, createCanvasDoc, createFrame, frameChildren, getFrame, listFrames, LOCAL, ops, setLocked } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { moreTool } from "./more-tool";

const SIZE = { width: 1200, height: 800 };
type Doc = ReturnType<typeof createCanvasDoc>;

function renderHost(doc: Doc) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: SIZE.width / 2, y: SIZE.height / 2, zoom: 0.25 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return host;
}

const card = (doc: Doc, x: number, title: string) =>
  ops.placeItem(doc, { itemId: `item-${title}`, itemKind: "image", x, y: 0, cache: { title, width: 400, height: 500 } }, LOCAL);
const frame = (doc: Doc, x: number, name: string) => createFrame(doc, { makeType: "board", presetId: "board-free", x, y: 0, name }, LOCAL);
const cards = (doc: Doc) => ops.listItemNodes(doc).map((n) => n.id);
const frames = (doc: Doc) => listFrames(doc).map((f) => f.id);
const cardOf = (doc: Doc, id: string) => ops.listItemNodes(doc).find((n) => n.id === id)!;

function pick(testId: string, pointerId = 1) {
  fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: 10, clientY: 10, pointerId });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId });
}
function drag(testId: string, pointerId = 2) {
  const host = screen.getByTestId("canvas-host");
  fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: 100, clientY: 100, pointerId });
  fireEvent.pointerMove(host, { clientX: 160, clientY: 140, pointerId });
  fireEvent.pointerMove(host, { clientX: 200, clientY: 180, pointerId });
  fireEvent.pointerUp(host, { clientX: 200, clientY: 180, pointerId });
}
const key = (el: Element, k: string, extra: Partial<KeyboardEventInit> = {}) => fireEvent.keyDown(el, { key: k, ...extra });
const undo = (host: HTMLElement) => {
  host.focus();
  key(host, "z", { metaKey: true });
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  sessionStorage.removeItem("stash:inspector:advanced");
  vi.unstubAllGlobals();
});

describe("lock a card (N2a)", () => {
  it("locks by the toolbar button: no drag, no resize handle, no nudge, no delete; the lock mark shows; unlock restores them", () => {
    const doc = createCanvasDoc();
    const id = card(doc, 0, "Alpha");
    const host = renderHost(doc);
    pick(`canvas-node-${id}`);
    expect(screen.getByTestId(`canvas-node-resize-${id}`)).toBeTruthy();
    fireEvent.click(moreTool("canvas-tool-lock"));
    expect(cardOf(doc, id).locked).toBe(true);
    expect(moreTool("canvas-tool-lock").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId(`canvas-node-lock-${id}`).className).toContain("opacity-100");
    expect(screen.queryByTestId(`canvas-node-resize-${id}`)).toBeNull();
    const at = [cardOf(doc, id).left, cardOf(doc, id).top];
    drag(`canvas-node-${id}`);
    host.focus();
    key(host, "ArrowRight");
    key(host, "Delete");
    expect(cards(doc)).toEqual([id]);
    expect([cardOf(doc, id).left, cardOf(doc, id).top]).toEqual(at);

    // Unlock by Cmd+Shift+L: the card moves, resizes and deletes again.
    pick(`canvas-node-${id}`);
    host.focus();
    key(host, "L", { metaKey: true, shiftKey: true });
    expect(cardOf(doc, id).locked).toBe(false);
    expect(screen.queryByTestId(`canvas-node-lock-${id}`)).toBeNull();
    expect(screen.getByTestId(`canvas-node-resize-${id}`)).toBeTruthy();
    drag(`canvas-node-${id}`);
    expect(cardOf(doc, id).left).not.toBe(at[0]);
    host.focus();
    key(host, "Delete");
    expect(cards(doc)).toEqual([]);
  });

  it("locks every selected node at once and unlocks them together", () => {
    const doc = createCanvasDoc();
    const a = card(doc, 0, "A");
    const f = frame(doc, 3000, "F");
    setLocked(doc, [a], true, LOCAL);
    const host = renderHost(doc);
    pick(`canvas-node-${a}`);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${f}`), { button: 0, clientX: 10, clientY: 10, pointerId: 3, shiftKey: true });
    fireEvent.pointerUp(host, { pointerId: 3 });
    // Mixed selection: Lock locks all; the order buttons wait for one node.
    expect(moreTool("canvas-tool-lock").getAttribute("aria-checked")).toBe("false");
    expect((moreTool("canvas-tool-arrange-front") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(moreTool("canvas-tool-lock"));
    expect([cardOf(doc, a).locked, getFrame(doc, f)!.locked]).toEqual([true, true]);
    fireEvent.click(moreTool("canvas-tool-lock"));
    expect([cardOf(doc, a).locked, getFrame(doc, f)!.locked]).toEqual([false, false]);
  });
});

describe("lock a frame (N2a)", () => {
  it("locks from the frame inspector: no drag, no resize, no nudge, no delete, mark shown; unlock restores them", () => {
    const doc = createCanvasDoc();
    const f = frame(doc, 0, "Board");
    const host = renderHost(doc);
    pick(`maker-frame-${f}`);
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    expect(screen.getByTestId(`maker-resize-${f}`)).toBeTruthy();
    fireEvent.click(screen.getByTestId("maker-frame-lock"));
    expect(getFrame(doc, f)!.locked).toBe(true);
    expect(screen.getByTestId("maker-frame-lock").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId(`maker-frame-lock-mark-${f}`).className).toContain("opacity-100");
    expect(screen.queryByTestId(`maker-resize-${f}`)).toBeNull();
    for (const w of ["front", "forward", "backward", "back"]) expect((screen.getByTestId(`maker-frame-arrange-${w}`) as HTMLButtonElement).disabled).toBe(true);
    const at = [getFrame(doc, f)!.left, getFrame(doc, f)!.top];
    drag(`maker-frame-${f}`);
    host.focus();
    key(host, "ArrowDown");
    key(host, "Backspace");
    expect(frames(doc)).toEqual([f]);
    expect([getFrame(doc, f)!.left, getFrame(doc, f)!.top]).toEqual(at);

    pick(`maker-frame-${f}`);
    host.focus();
    key(host, "l", { ctrlKey: true, shiftKey: true });
    expect(getFrame(doc, f)!.locked).toBe(false);
    expect(screen.getByTestId(`maker-resize-${f}`)).toBeTruthy();
    drag(`maker-frame-${f}`);
    expect(getFrame(doc, f)!.left).not.toBe(at[0]);
  });

  it("dragging a locked layer moves neither the layer nor its frame (UX baseline row 15)", () => {
    const doc = createCanvasDoc();
    const f = frame(doc, 0, "Board");
    const s = addShape(doc, { frameId: f, shape: "rect", x: 100, y: 100, width: 600, height: 600, name: "Block" }, LOCAL);
    setLocked(doc, [s], true, LOCAL);
    renderHost(doc);
    const f0 = getFrame(doc, f)!;
    const s0 = frameChildren(doc, f).find((k) => k.id === s)!;
    drag(`maker-node-${s}`);
    expect(getFrame(doc, f)).toMatchObject({ left: f0.left, top: f0.top });
    expect(frameChildren(doc, f).find((k) => k.id === s)).toMatchObject({ left: s0.left, top: s0.top });
  });
});

describe("stack order (N2a)", () => {
  it("orders a card by each toolbar button within the card stack", () => {
    const doc = createCanvasDoc();
    const [a, b, c] = [card(doc, 0, "A"), card(doc, 100, "B"), card(doc, 200, "C")];
    renderHost(doc);
    pick(`canvas-node-${a}`);
    fireEvent.click(moreTool("canvas-tool-arrange-forward"));
    expect(cards(doc)).toEqual([b, a, c]);
    fireEvent.click(moreTool("canvas-tool-arrange-front"));
    expect(cards(doc)).toEqual([b, c, a]);
    fireEvent.click(moreTool("canvas-tool-arrange-backward"));
    expect(cards(doc)).toEqual([b, a, c]);
    fireEvent.click(moreTool("canvas-tool-arrange-back"));
    expect(cards(doc)).toEqual([a, b, c]);
  });

  it("orders a frame by each inspector button and by the toolbar; cards stay above frames", () => {
    const doc = createCanvasDoc();
    const [f1, f2, f3] = [frame(doc, 0, "F1"), frame(doc, 200, "F2"), frame(doc, 400, "F3")];
    const k = card(doc, 0, "Over");
    renderHost(doc);
    pick(`maker-frame-${f3}`);
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    fireEvent.click(screen.getByTestId("maker-frame-arrange-back"));
    expect(frames(doc)).toEqual([f3, f1, f2]);
    fireEvent.click(screen.getByTestId("maker-frame-arrange-forward"));
    expect(frames(doc)).toEqual([f1, f3, f2]);
    fireEvent.click(screen.getByTestId("maker-frame-arrange-front"));
    expect(frames(doc)).toEqual([f1, f2, f3]);
    fireEvent.click(moreTool("canvas-tool-arrange-backward"));
    expect(frames(doc)).toEqual([f1, f3, f2]);
    expect(cards(doc)).toEqual([k]);
    // The DOM draws the frame band below the card band.
    const world = screen.getByTestId("canvas-world");
    const order = [...world.querySelectorAll("[data-testid^=maker-frame-], [data-testid^=canvas-node-]")].map((e) => e.getAttribute("data-testid"));
    expect(order.indexOf(`canvas-node-${k}`)).toBeGreaterThan(order.indexOf(`maker-frame-${f2}`));
  });

  it("a locked card does not reorder: buttons off, keys report it", () => {
    const doc = createCanvasDoc();
    const [a, b] = [card(doc, 0, "A"), card(doc, 100, "B")];
    setLocked(doc, [a], true, LOCAL);
    const host = renderHost(doc);
    pick(`canvas-node-${a}`);
    expect((moreTool("canvas-tool-arrange-front") as HTMLButtonElement).disabled).toBe(true);
    host.focus();
    key(host, "]");
    expect(cards(doc)).toEqual([a, b]);
    expect(screen.getByTestId("canvas-error").textContent).toContain("A is locked");
  });
});

describe("arrange and lock keys (N2a)", () => {
  it("] [ Cmd+] Cmd+[ order a card and a frame, and their defaults go (Cmd+[ is browser Back)", () => {
    const doc = createCanvasDoc();
    const [a, b, c] = [card(doc, 0, "A"), card(doc, 100, "B"), card(doc, 200, "C")];
    const [f1, f2] = [frame(doc, 0, "F1"), frame(doc, 3000, "F2")];
    const host = renderHost(doc);
    pick(`canvas-node-${a}`);
    host.focus();
    expect(key(host, "]")).toBe(false); // fireEvent returns false when the default was prevented
    expect(cards(doc)).toEqual([b, a, c]);
    key(host, "]", { metaKey: true });
    expect(cards(doc)).toEqual([b, c, a]);
    key(host, "[");
    expect(cards(doc)).toEqual([b, a, c]);
    expect(key(host, "[", { ctrlKey: true })).toBe(false);
    expect(cards(doc)).toEqual([a, b, c]);

    pick(`maker-frame-${f1}`);
    host.focus();
    key(host, "]");
    expect(frames(doc)).toEqual([f2, f1]);
    key(host, "[", { metaKey: true });
    expect(frames(doc)).toEqual([f1, f2]);
  });

  it("the keys order a frame layer through reorderInFrame", () => {
    const doc = createCanvasDoc();
    const f = frame(doc, 0, "Board");
    const s1 = addShape(doc, { frameId: f, shape: "rect", x: 100, y: 100, width: 300, height: 300, name: "One" }, LOCAL);
    const s2 = addShape(doc, { frameId: f, shape: "rect", x: 600, y: 100, width: 300, height: 300, name: "Two" }, LOCAL);
    const host = renderHost(doc);
    pick(`maker-node-${s1}`);
    host.focus();
    key(host, "]", { metaKey: true });
    expect(frameChildren(doc, f).map((n) => n.id)).toEqual([s2, s1]);
    key(host, "L", { metaKey: true, shiftKey: true });
    expect(frameChildren(doc, f).find((n) => n.id === s1)!.locked).toBe(true);
    undo(host);
    expect([frameChildren(doc, f).map((n) => n.id), frameChildren(doc, f).find((n) => n.id === s1)!.locked]).toEqual([[s2, s1], false]);
    undo(host);
    expect(frameChildren(doc, f).map((n) => n.id)).toEqual([s1, s2]);
  });

  it("act and prevent the default only with a selection they apply to and the canvas focused, as Delete and nudge (review B3)", () => {
    const doc = createCanvasDoc();
    const [f1, f2] = [frame(doc, 0, "F1"), frame(doc, 3000, "F2")];
    const host = renderHost(doc);
    // Nothing selected: the browser keeps Cmd+[ / Cmd+] (Back / Forward) and the plain keys, on the canvas and on body.
    host.focus();
    for (const [k, extra] of [["[", { metaKey: true }], ["]", { ctrlKey: true }], ["]", {}], ["L", { metaKey: true, shiftKey: true }]] as const) {
      expect(key(host, k, extra)).toBe(true);
      expect(key(document.body, k, extra)).toBe(true);
    }
    // A selection but focus on body (it left the canvas): nothing changes and the browser keeps the key.
    pick(`maker-frame-${f1}`);
    (document.activeElement as HTMLElement | null)?.blur();
    expect(key(document.body, "]")).toBe(true);
    expect(key(document.body, "[", { metaKey: true })).toBe(true);
    expect(key(document.body, "L", { metaKey: true, shiftKey: true })).toBe(true);
    expect([frames(doc), getFrame(doc, f1)!.locked]).toEqual([[f1, f2], false]);
    // On an inspector control (a hotkey boundary, where Delete does nothing either): the browser keeps it.
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    const lockButton = screen.getByTestId("maker-frame-lock");
    lockButton.focus();
    expect(key(lockButton, "]")).toBe(true);
    expect(key(lockButton, "L", { metaKey: true, shiftKey: true })).toBe(true);
    expect([frames(doc), getFrame(doc, f1)!.locked]).toEqual([[f1, f2], false]);
    // Back on the canvas with the selection: they act and the default goes.
    host.focus();
    expect(key(host, "]")).toBe(false);
    expect(frames(doc)).toEqual([f2, f1]);
    // Two selected: the order keys do not apply (the browser keeps them); Lock does.
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${f2}`), { button: 0, clientX: 10, clientY: 10, pointerId: 7, shiftKey: true });
    fireEvent.pointerUp(host, { pointerId: 7 });
    host.focus();
    expect(key(host, "[", { metaKey: true })).toBe(true);
    expect(frames(doc)).toEqual([f2, f1]);
    expect(key(host, "L", { metaKey: true, shiftKey: true })).toBe(false);
    expect([getFrame(doc, f1)!.locked, getFrame(doc, f2)!.locked]).toEqual([true, true]);
  });

  it("act with focus on a resize handle or a toolbar button, so Cmd+[ never reaches the browser after a resize or a click", () => {
    const doc = createCanvasDoc();
    const [a, b] = [card(doc, 0, "A"), card(doc, 100, "B")];
    const host = renderHost(doc);
    pick(`canvas-node-${a}`);
    const handle = screen.getByTestId(`canvas-node-resize-${a}-w`);
    handle.focus();
    expect(key(handle, "]")).toBe(false);
    expect(cards(doc)).toEqual([b, a]);
    expect(key(handle, "[", { metaKey: true })).toBe(false);
    expect(cards(doc)).toEqual([a, b]);
    // A rail button: More, where focus lands after a pick from its menu (round 2).
    const tool = screen.getByTestId("canvas-tool-more");
    tool.focus();
    expect(key(tool, "]", { metaKey: true })).toBe(false);
    expect(cards(doc)).toEqual([b, a]);
    expect(key(tool, "L", { metaKey: true, shiftKey: true })).toBe(false);
    expect(cardOf(doc, a).locked).toBe(true);
    // Locking from a handle removes the handle: focus goes to the canvas, so the same key unlocks again.
    key(tool, "L", { metaKey: true, shiftKey: true });
    const again = screen.getByTestId(`canvas-node-resize-${a}-w`);
    again.focus();
    key(again, "L", { metaKey: true, shiftKey: true });
    expect(cardOf(doc, a).locked).toBe(true);
    expect(document.activeElement).toBe(host);
    expect(key(host, "L", { metaKey: true, shiftKey: true })).toBe(false);
    expect(cardOf(doc, a).locked).toBe(false);
  });

  it("ignores the keys while composing (isComposing, keyCode 229), with Alt, and in a text field, a chat box or an editing text layer", () => {
    const doc = createCanvasDoc();
    const [a, b] = [card(doc, 0, "A"), card(doc, 100, "B")];
    const host = renderHost(doc);
    pick(`canvas-node-${a}`);
    host.focus();
    key(host, "]", { isComposing: true });
    key(host, "]", { keyCode: 229 });
    key(host, "]", { altKey: true });
    key(host, "L", { metaKey: true, shiftKey: true, isComposing: true });
    expect(cards(doc)).toEqual([a, b]);
    expect(cardOf(doc, a).locked).toBe(false);

    // Inputs inside the host, a chat textarea outside it and a contenteditable text editor keep their keys.
    const input = document.createElement("input");
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    host.append(input, editor);
    const chat = document.createElement("textarea");
    document.body.append(chat);
    for (const el of [input, editor, chat]) {
      el.focus();
      expect(key(el, "]")).toBe(true);
      expect(key(el, "L", { metaKey: true, shiftKey: true })).toBe(true);
    }
    expect(cards(doc)).toEqual([a, b]);
    expect(cardOf(doc, a).locked).toBe(false);
    chat.remove();
  });
});

describe("undo (N2a)", () => {
  it("each lock and reorder is one undo step, even back to back", () => {
    const doc = createCanvasDoc();
    const [a, b, c] = [card(doc, 0, "A"), card(doc, 100, "B"), card(doc, 200, "C")];
    const host = renderHost(doc);
    pick(`canvas-node-${a}`);
    host.focus();
    key(host, "]");
    key(host, "]");
    key(host, "L", { metaKey: true, shiftKey: true });
    expect([cards(doc), cardOf(doc, a).locked]).toEqual([[b, c, a], true]);
    undo(host);
    expect([cards(doc), cardOf(doc, a).locked]).toEqual([[b, c, a], false]);
    undo(host);
    expect(cards(doc)).toEqual([b, a, c]);
    undo(host);
    expect(cards(doc)).toEqual([a, b, c]);
  });

  it("a frame reorder and lock from the inspector undo one at a time", () => {
    const doc = createCanvasDoc();
    const [f1, f2] = [frame(doc, 0, "F1"), frame(doc, 3000, "F2")];
    const host = renderHost(doc);
    pick(`maker-frame-${f1}`);
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    fireEvent.click(screen.getByTestId("maker-frame-arrange-front"));
    fireEvent.click(screen.getByTestId("maker-frame-lock"));
    undo(host);
    expect([frames(doc), getFrame(doc, f1)!.locked]).toEqual([[f2, f1], false]);
    undo(host);
    expect(frames(doc)).toEqual([f1, f2]);
  });
});

describe("no lock or arrange during a pointer gesture (N2a review B2)", () => {
  const press = (testId: string, pointerId = 4, at = 100) => fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: at, clientY: at, pointerId });
  const moveTo = (host: HTMLElement, x: number, y: number, pointerId = 4) => fireEvent.pointerMove(host, { clientX: x, clientY: y, pointerId });

  it("move + Cmd+Shift+L + Escape + Cmd+Z: the lock is ignored, the move goes back, undo brings back nothing", () => {
    const doc = createCanvasDoc();
    const a = card(doc, 0, "A");
    const host = renderHost(doc);
    press(`canvas-node-${a}`);
    moveTo(host, 160, 140);
    host.focus();
    expect(cardOf(doc, a).left).not.toBe(0);
    key(host, "L", { metaKey: true, shiftKey: true });
    expect(cardOf(doc, a).locked).toBe(false);
    fireEvent.click(moreTool("canvas-tool-lock"));
    expect(cardOf(doc, a).locked).toBe(false);
    key(host, "Escape");
    expect([cardOf(doc, a).left, cardOf(doc, a).locked]).toEqual([0, false]);
    undo(host);
    expect([cards(doc), cardOf(doc, a).left, cardOf(doc, a).locked]).toEqual([[a], 0, false]);
    // The gesture is over: the lock works again.
    pick(`canvas-node-${a}`);
    host.focus();
    key(host, "L", { metaKey: true, shiftKey: true });
    expect(cardOf(doc, a).locked).toBe(true);
  });

  it("move + ] + Escape: the reorder is ignored and the card is back where it was", () => {
    const doc = createCanvasDoc();
    const [a, b] = [card(doc, 0, "A"), card(doc, 600, "B")];
    const host = renderHost(doc);
    press(`canvas-node-${a}`);
    moveTo(host, 160, 140);
    host.focus();
    key(host, "]");
    key(host, "]", { metaKey: true });
    expect(cards(doc)).toEqual([a, b]);
    key(host, "Escape");
    expect([cards(doc), cardOf(doc, a).left]).toEqual([[a, b], 0]);
    pick(`canvas-node-${a}`);
    host.focus();
    key(host, "]");
    expect(cards(doc)).toEqual([b, a]);
  });

  it("on pointer release the move is one undo step without the ignored lock or reorder", () => {
    const doc = createCanvasDoc();
    const [a, b] = [card(doc, 0, "A"), card(doc, 600, "B")];
    const host = renderHost(doc);
    press(`canvas-node-${a}`);
    moveTo(host, 160, 140);
    host.focus();
    key(host, "L", { metaKey: true, shiftKey: true });
    key(host, "]");
    fireEvent.pointerUp(host, { clientX: 200, clientY: 180, pointerId: 4 });
    const moved = cardOf(doc, a).left;
    expect([moved !== 0, cards(doc), cardOf(doc, a).locked]).toEqual([true, [a, b], false]);
    undo(host);
    expect([cardOf(doc, a).left, cards(doc), cardOf(doc, a).locked]).toEqual([0, [a, b], false]);
  });

  it("while a released move settles its frame membership, the actions are ignored", () => {
    // The item fetch never answers: the released move waits (settles) for it.
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const doc = createCanvasDoc();
    // Released over the frame, the card would become a layer: that needs its library item first.
    const f = frame(doc, 1200, "F");
    const [a, b] = [card(doc, -1600, "A"), card(doc, -2400, "B")];
    const host = renderHost(doc);
    press(`canvas-node-${a}`, 4, 200);
    moveTo(host, 600, 300);
    moveTo(host, 900, 400);
    fireEvent.pointerUp(host, { clientX: 900, clientY: 400, pointerId: 4 });
    // Still settling: moved, not yet a layer.
    expect([frameChildren(doc, f), cardOf(doc, a).left !== -1600]).toEqual([[], true]);
    const order = cards(doc);
    host.focus();
    // Each one alone (two lock toggles would cancel out).
    key(host, "L", { metaKey: true, shiftKey: true });
    expect(cardOf(doc, a).locked).toBe(false);
    key(host, "]");
    expect(cards(doc)).toEqual(order);
    fireEvent.click(moreTool("canvas-tool-lock"));
    expect(cardOf(doc, a).locked).toBe(false);
  });

  it("resize and group resize: the actions are ignored until the gesture ends, and Escape puts the size back", () => {
    const doc = createCanvasDoc();
    const [a, b] = [card(doc, 0, "A"), card(doc, 600, "B")];
    const host = renderHost(doc);
    pick(`canvas-node-${a}`);
    const w0 = cardOf(doc, a).width;
    press(`canvas-node-resize-${a}`);
    moveTo(host, 160, 140);
    host.focus();
    key(host, "L", { metaKey: true, shiftKey: true });
    key(host, "]");
    expect([cards(doc), cardOf(doc, a).locked]).toEqual([[a, b], false]);
    key(host, "Escape");
    expect(cardOf(doc, a).width).toBe(w0);
    undo(host);
    expect([cards(doc), cardOf(doc, a).locked, cardOf(doc, a).width]).toEqual([[a, b], false, w0]);

    // Group resize.
    pick(`canvas-node-${a}`);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${b}`), { button: 0, clientX: 10, clientY: 10, pointerId: 8, shiftKey: true });
    fireEvent.pointerUp(host, { pointerId: 8 });
    press("canvas-group-resize", 9);
    moveTo(host, 160, 140, 9);
    host.focus();
    key(host, "L", { metaKey: true, shiftKey: true });
    expect([cardOf(doc, a).locked, cardOf(doc, b).locked]).toEqual([false, false]);
    fireEvent.pointerUp(host, { clientX: 160, clientY: 140, pointerId: 9 });
    // Ended: the lock works again, as its own undo step after the resize.
    host.focus();
    key(host, "L", { metaKey: true, shiftKey: true });
    expect([cardOf(doc, a).locked, cardOf(doc, b).locked]).toEqual([true, true]);
    undo(host);
    expect([cardOf(doc, a).locked, cardOf(doc, b).locked]).toEqual([false, false]);
    expect(cardOf(doc, a).width).not.toBe(w0);
  });
});

describe("lock blocks the Display resize, keeps a locked part, shows its mark, and Delete (N2a review B1, B4, B5, W4)", () => {
  it("a locked card keeps its display and size: the Display button is off with the reason, both directions", () => {
    const doc = createCanvasDoc();
    const a = card(doc, 0, "A");
    renderHost(doc);
    pick(`canvas-node-${a}`);
    const display = () => moreTool("canvas-tool-display") as HTMLButtonElement;
    for (const to of ["sheet", "card"] as const) {
      fireEvent.click(moreTool("canvas-tool-lock"));
      const before = cardOf(doc, a);
      expect(display().disabled).toBe(true);
      expect(display().getAttribute("aria-label") ?? display().title).toMatch(/locked/i);
      fireEvent.click(display());
      expect([cardOf(doc, a).display, cardOf(doc, a).width, cardOf(doc, a).height]).toEqual([before.display, before.width, before.height]);
      // Unlocked, Display works: card -> sheet, then (next round) sheet -> card.
      fireEvent.click(moreTool("canvas-tool-lock"));
      expect(display().disabled).toBe(false);
      fireEvent.click(display());
      expect(cardOf(doc, a).display).toBe(to);
    }
    expect(() => {
      setLocked(doc, [a], true, LOCAL);
      ops.setDisplay(doc, a, "sheet", LOCAL);
    }).toThrow(/locked/);
  });

  it("deleting a kit with a locked attached part is refused whole, with a notice naming the part (key and toolbar)", () => {
    const doc = createCanvasDoc();
    const kit = ops.placeItem(doc, { itemId: "kit", itemKind: "design-kit", x: 0, y: 0, cache: { title: "Kit", width: 400, height: 500 }, parts: ["palette"] }, LOCAL);
    const [p] = ops.explode(doc, kit, LOCAL);
    const other = card(doc, 2000, "Other");
    const host = renderHost(doc);
    pick(`canvas-node-${p}`);
    fireEvent.click(moreTool("canvas-tool-lock"));
    pick(`canvas-node-${kit}`);
    host.focus();
    key(host, "Delete");
    expect(cards(doc)).toEqual(expect.arrayContaining([kit, p, other]));
    expect(screen.getByTestId("canvas-error").textContent).toContain("the Palette part of Kit is locked; unlock it first");
    expect(screen.getByTestId(`canvas-node-${kit}`).getAttribute("data-selected")).toBe("true");
    // Toolbar, with an unlocked card in the selection: that card goes, the kit and its part stay, kit still selected.
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${other}`), { button: 0, clientX: 10, clientY: 10, pointerId: 7, shiftKey: true });
    fireEvent.pointerUp(host, { pointerId: 7 });
    fireEvent.click(screen.getByTestId("canvas-tool-delete"));
    expect(cards(doc).sort()).toEqual([kit, p].sort());
    expect(screen.getByTestId("canvas-error").textContent).toContain("the Palette part of Kit is locked; unlock it first");
    expect(screen.getByTestId(`canvas-node-${kit}`).getAttribute("data-selected")).toBe("true");
  });

  it("a selected locked card shows its mark at the dot level of detail; unselected, the dot has none", () => {
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "tiny", itemKind: "image", x: 0, y: 0, cache: { title: "Tiny", width: 400, height: 500 } }, LOCAL);
    ops.resizeNode(doc, a, 40, 50, LOCAL);
    const host = renderHost(doc);
    pick(`canvas-node-${a}`);
    fireEvent.click(moreTool("canvas-tool-lock"));
    expect(screen.getByTestId(`canvas-node-${a}`).getAttribute("data-lod")).toBe("dot");
    expect(screen.getByTestId(`canvas-node-lock-${a}`).className).toContain("opacity-100");
    host.focus();
    key(host, "Escape");
    expect(screen.queryByTestId(`canvas-node-lock-${a}`)).toBeNull();
  });

  it("Delete is off for a locked-only selection and keeps it selected; a mixed one deletes the unlocked and keeps the locked selected", () => {
    const doc = createCanvasDoc();
    const [a, b] = [card(doc, 0, "A"), card(doc, 600, "B")];
    const host = renderHost(doc);
    pick(`canvas-node-${a}`);
    fireEvent.click(moreTool("canvas-tool-lock"));
    const del = screen.getByTestId("canvas-tool-delete") as HTMLButtonElement;
    expect(del.disabled).toBe(true);
    host.focus();
    key(host, "Delete");
    expect(cards(doc)).toEqual([a, b]);
    expect(screen.getByTestId(`canvas-node-${a}`).getAttribute("data-selected")).toBe("true");
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${b}`), { button: 0, clientX: 10, clientY: 10, pointerId: 7, shiftKey: true });
    fireEvent.pointerUp(host, { pointerId: 7 });
    expect((screen.getByTestId("canvas-tool-delete") as HTMLButtonElement).disabled).toBe(false);
    host.focus();
    key(host, "Backspace");
    expect(cards(doc)).toEqual([a]);
    expect(screen.getByTestId(`canvas-node-${a}`).getAttribute("data-selected")).toBe("true");
  });
});

describe("the layer inspector's Arrange and row Lock use the guarded path (N2a fix batch 2, review WARN 1)", () => {
  const button = (id: string) => screen.getByTestId(id) as HTMLButtonElement;
  const press = (el: Element, pointerId = 4, x = 100, y = 100) => fireEvent.pointerDown(el, { button: 0, clientX: x, clientY: y, pointerId });
  const motion = (host: Element, pointerId = 4, x = 160, y = 140) => fireEvent.pointerMove(host, { clientX: x, clientY: y, pointerId });
  const release = (host: Element, pointerId = 4, x = 160, y = 140) => fireEvent.pointerUp(host, { clientX: x, clientY: y, pointerId });
  const layers = (doc: Doc, f: string) => frameChildren(doc, f).map((k) => k.id);
  const lockedLayer = (doc: Doc, f: string, id: string) => frameChildren(doc, f).find((k) => k.id === id)!.locked === true;

  it("an Arrange button does nothing while a layer move is held; Escape returns the move", () => {
    const doc = createCanvasDoc();
    const f = frame(doc, 0, "F");
    const t = addText(doc, { frameId: f, text: "A", width: 300, height: 100 }, LOCAL);
    addShape(doc, { frameId: f, shape: "rect", x: 600, y: 100, width: 100, height: 100 }, LOCAL);
    const host = renderHost(doc);
    pick(`maker-node-${t}`);
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    const before = layers(doc, f);
    press(screen.getByTestId(`maker-node-${t}`));
    motion(host);
    fireEvent.click(button("maker-arrange-front"));
    expect(layers(doc, f)).toEqual(before);
    host.focus();
    key(host, "Escape");
    expect(layers(doc, f)).toEqual(before);
    fireEvent.click(button("maker-arrange-front"));
    expect(layers(doc, f)).toEqual([...before].reverse()); // the gesture is over: Arrange works again
  });

  it("a row Lock does nothing while a layer move is held, and works again after it", () => {
    const doc = createCanvasDoc();
    const f = frame(doc, 0, "F");
    const t = addText(doc, { frameId: f, text: "A", width: 300, height: 100 }, LOCAL);
    const host = renderHost(doc);
    pick(`maker-node-${t}`);
    press(screen.getByTestId(`maker-node-${t}`));
    motion(host);
    fireEvent.click(button(`maker-layer-lock-${t}`));
    expect(lockedLayer(doc, f, t)).toBe(false);
    host.focus();
    key(host, "Escape");
    expect(lockedLayer(doc, f, t)).toBe(false);
    fireEvent.click(button(`maker-layer-lock-${t}`));
    expect(lockedLayer(doc, f, t)).toBe(true);
  });

  it("Arrange and row Lock do nothing while a released layer move waits for the library (settling)", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const doc = createCanvasDoc();
    const f = frame(doc, -1600, "F");
    const t = addLayer(doc, { frameId: f, itemId: "photo", itemKind: "image", media: { root: "library", path: "media/stub.jpg" }, mediaKind: "image", x: 100, y: 100, width: 200, height: 200 }, LOCAL);
    addShape(doc, { frameId: f, shape: "rect", x: 600, y: 100, width: 100, height: 100 }, LOCAL);
    const host = renderHost(doc);
    pick(`maker-node-${t}`);
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    const before = layers(doc, f);
    press(screen.getByTestId(`maker-node-${t}`), 4, 200, 250);
    motion(host, 4, 500, 300);
    motion(host, 4, 1000, 400);
    release(host, 4, 1000, 400);
    fireEvent.click(button("maker-arrange-front"));
    expect(layers(doc, f)).toEqual(before);
    fireEvent.click(button(`maker-layer-lock-${t}`));
    expect(lockedLayer(doc, f, t)).toBe(false);
    host.focus();
    key(host, "Escape");
    expect(layers(doc, f)).toEqual(before);
    expect(lockedLayer(doc, f, t)).toBe(false);
  });

  it("two Bring forward clicks are two undo steps: one undo leaves [1,0,2]", () => {
    const doc = createCanvasDoc();
    const f = frame(doc, 0, "F");
    const ids = [0, 1, 2].map((i) => addText(doc, { frameId: f, text: `T${i}`, width: 300, height: 100, x: i * 300 }, LOCAL));
    const order = () => layers(doc, f).map((id) => ids.indexOf(id));
    const host = renderHost(doc);
    pick(`maker-node-${ids[0]}`);
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    fireEvent.click(button("maker-arrange-forward"));
    expect(order()).toEqual([1, 0, 2]);
    fireEvent.click(button("maker-arrange-forward"));
    expect(order()).toEqual([1, 2, 0]);
    undo(host);
    expect(order()).toEqual([1, 0, 2]);
  });

  it("a row Lock locks its own layer, not the selected one", () => {
    const doc = createCanvasDoc();
    const f = frame(doc, 0, "F");
    const a = addText(doc, { frameId: f, text: "A", width: 300, height: 100 }, LOCAL);
    const b = addText(doc, { frameId: f, text: "B", width: 300, height: 100, x: 400 }, LOCAL);
    renderHost(doc);
    pick(`maker-node-${a}`);
    fireEvent.click(button(`maker-layer-lock-${b}`));
    expect([lockedLayer(doc, f, a), lockedLayer(doc, f, b)]).toEqual([false, true]);
  });
});
