/**
 * W2-4b: rename and reorder in the Layers panel, on the real CanvasHost with a real doc. Each write goes through the
 * doc ops in the host's step() (one undo step), the canvas's own refusals show, the selection and the view stay, and a
 * peer's rename, reorder or delete during an edit neither steals the typed text nor throws.
 */
import { addLayer, addText, applySlotPlan, createCanvasDoc, createFrame, createSection, setParent, frameChildIds, get, LOCAL, ops, remove, rename, reorderInFrame, root, setLocked, setVisible, topLevel } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { onTestFinished, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { LayersPanel } from "@/canvas/sidebar/LayersPanel";
import { buildLayerRows } from "@/canvas/sidebar/layer-tree";
import { dropIntoFrame } from "@/maker-canvas/drop";

/** Inlined so the file runs on the base code. */
const SIDEBAR_KEY = "stash.canvas.sidebar";
const SIZE = { width: 1200, height: 800 };
const ROW_H = 32;

// jsdom has no PointerEvent: a MouseEvent with the pointer fields React reads.
beforeAll(() => {
  if (typeof window.PointerEvent === "function") return;
  class PE extends MouseEvent {
    pointerId: number;
    pointerType: string;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? "mouse";
    }
  }
  (window as unknown as { PointerEvent: unknown }).PointerEvent = PE;
});

function seed(doc = createCanvasDoc()) {
  const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
  const text = addText(doc, { frameId: frame, text: "Big sale this weekend", x: 10, y: 10, width: 300, height: 60 }, LOCAL);
  const image = addLayer(
    doc,
    { frameId: frame, itemId: FIXTURES.image.id, itemKind: "image", media: FIXTURES.image.payload.media, mediaKind: "image", x: 20, y: 100, width: 200, height: 200, name: "Hero shot" },
    LOCAL,
  );
  const one = ops.placeItem(doc, { itemId: "item-a", itemKind: "image", x: -450, y: -200, cache: { title: "Card one", width: 200, height: 200 } }, LOCAL);
  const two = ops.placeItem(doc, { itemId: "item-b", itemKind: "image", x: -350, y: -150, cache: { title: "Card two", width: 200, height: 200 } }, LOCAL);
  return { doc, frame, text, image, one, two };
}
type Seed = ReturnType<typeof seed>;

function renderHost(s: Seed, width = SIZE.width) {
  localStorage.setItem(SIDEBAR_KEY, JSON.stringify({ open: true, tab: "layers", pinned: true }));
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={s.doc} viewportSize={{ width, height: SIZE.height }} initialViewport={{ x: width / 2, y: 400, zoom: 1 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: SIZE.height, width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return utils;
}

const row = (id: string) => screen.getByTestId(`canvas-layer-row-${id}`);
const field = (id: string) => screen.getByTestId<HTMLInputElement>(`canvas-layer-rename-${id}`);
const nameOf = (doc: Y.Doc, id: string) => get<{ name?: string }>(doc, "artboards", id)?.name;
const panelIds = () => [...screen.getByTestId("canvas-layers").querySelectorAll<HTMLElement>("[data-layer-id]")].map((b) => b.dataset.layerId!);
/** Front-most first, as the panel lists it. */
const frameOrder = (doc: Y.Doc, frame: string) => [...frameChildIds(doc, frame)].reverse();
const cardOrder = (doc: Y.Doc, ids: string[]) => topLevel(doc).map((n) => n.id).filter((id) => ids.includes(id)).reverse();
/** The rendered stacking: later in the DOM paints on top, so the DOM order reversed is front-most first. */
const domOrder = (prefix: string, ids: string[]) =>
  [...document.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}"]`)].map((e) => e.dataset.testid!.slice(prefix.length)).filter((id) => ids.includes(id)).reverse();
const mod = { ctrlKey: true };
const undoKey = (id: string, redo = false) => fireEvent.keyDown(row(id), { key: "z", ...mod, shiftKey: redo });
const error = () => screen.queryByTestId("canvas-error")?.textContent ?? null;
const world = () => screen.getByTestId("canvas-world").style.transform;
const selectedRows = () => [...document.querySelectorAll("[data-layer-id][aria-current]")].map((e) => (e as HTMLElement).dataset.layerId);

function startRename(id: string, how: "dblclick" | "F2" | "Enter" = "F2") {
  const r = row(id);
  r.focus();
  // A real double-click: click (detail 1), click (detail 2), dblclick.
  if (how === "dblclick") {
    fireEvent.click(r, { detail: 1 });
    fireEvent.click(r, { detail: 2 });
    fireEvent.doubleClick(r, { detail: 2 });
  }
  else fireEvent.keyDown(r, { key: how });
  return field(id);
}
function type(el: HTMLInputElement, v: string) {
  fireEvent.change(el, { target: { value: v } });
}
/** A microtask turn: a blur commits on the next one. */
const flush = () => act(async () => void (await Promise.resolve()));

/** Rows 32px tall from 0; the list 0..300 x 0..1000. */
function mockRects() {
  // jsdom has no hit testing. Use the same synthetic 32px layout as the rects below.
  const hit = document.elementFromPoint;
  onTestFinished(() => { document.elementFromPoint = hit; });
  document.elementFromPoint = (_x, y) => document.querySelectorAll('[data-testid^="canvas-layer-row-"]')[Math.floor(y / ROW_H)] ?? null;
  const real = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const ul = this.closest<HTMLElement>('[data-testid="canvas-layers"]');
    if (this.dataset.testid === "canvas-layers") return { left: 0, top: 0, right: 300, bottom: 1000, width: 300, height: 1000, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    if (ul && this.dataset.testid?.startsWith("canvas-layer-row-")) {
      const all = [...ul.querySelectorAll<HTMLElement>('[data-testid^="canvas-layer-row-"]')];
      const top = all.indexOf(this) * ROW_H;
      return { left: 0, top, right: 300, bottom: top + ROW_H, width: 300, height: ROW_H, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    }
    return real.call(this);
  });
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], boards: [] }), { status: 200 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("rename (W2-4b)", () => {
  it.each([
    ["frame", "frame", "Summer ad"],
    ["text layer", "text", "Headline"],
    ["image layer", "image", "Main picture"],
    ["free card", "two", "Chair close-up"],
  ] as const)("a %s: Enter commits through rename(); focus returns to the row; the selection and the view stay", async (_l, key, next) => {
    const s = seed();
    renderHost(s);
    const id = s[key];
    const before = world();
    const sel = selectedRows();
    const input = startRename(id, key === "text" ? "Enter" : "F2");
    expect(document.activeElement).toBe(input);
    type(input, `  ${next}  `);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(nameOf(s.doc, id)).toBe(next);
    expect(within(row(id)).getByText(next)).toBeTruthy();
    expect(document.activeElement).toBe(row(id));
    expect(selectedRows()).toEqual(sel);
    expect(world()).toBe(before);
    expect(screen.queryByTestId(`canvas-layer-rename-${id}`)).toBeNull();
  });

  it("updates the canvas caption and accessible label on card rename and undo", () => {
    const s = seed();
    renderHost(s);
    const input = startRename(s.two);
    type(input, "Custom card");
    fireEvent.keyDown(input, { key: "Enter" });
    const caption = screen.getByTestId(`canvas-node-caption-${s.two}`);
    const node = screen.getByTestId(`canvas-node-${s.two}`);
    expect(caption.textContent).toContain("Custom card");
    expect(node.getAttribute("aria-label")).toBe("Image: Custom card");
    undoKey(s.two);
    expect(caption.textContent).toContain("Card two");
    expect(node.getAttribute("aria-label")).toBe("Image: Card two");
  });

  it("a real double-click (click, click, dblclick) at desktop width: the clicks pick (4a) and the dblclick opens the field; the rename keeps that view", () => {
    const s = seed();
    renderHost(s);
    const before = world();
    const input = startRename(s.two, "dblclick");
    expect(document.activeElement).toBe(input);
    // The clicks are 4a picks: the card is framed.
    expect(world()).not.toBe(before);
    const framed = world();
    type(input, "Chair");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(nameOf(s.doc, s.two)).toBe("Chair");
    expect(selectedRows()).toEqual([s.two]);
    expect(world()).toBe(framed);
    expect(document.activeElement).toBe(row(s.two));
  });

  it("in the sheet (390) the first click of a double-click picks and closes the sheet (4a), so the rename starts from F2, Enter or the rename button", () => {
    const s = seed();
    renderHost(s, 390);
    const r = row(s.two);
    fireEvent.click(r, { detail: 1 });
    expect(screen.queryByTestId(`canvas-layer-row-${s.two}`)).toBeNull();
    expect(screen.queryByTestId(`canvas-layer-rename-${s.two}`)).toBeNull();
  });

  it("Escape cancels with no write; blur commits; an empty name writes nothing; an IME composition never commits", async () => {
    const s = seed();
    renderHost(s);
    let input = startRename(s.frame);
    type(input, "Nope");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(nameOf(s.doc, s.frame)).toBe("Spring ad");
    expect(document.activeElement).toBe(row(s.frame));

    input = startRename(s.image);
    type(input, "Blurred name");
    fireEvent.blur(input);
    await flush();
    expect(nameOf(s.doc, s.image)).toBe("Blurred name");

    input = startRename(s.frame);
    type(input, "   ");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(nameOf(s.doc, s.frame)).toBe("Spring ad");
    expect(within(row(s.frame)).getByText("Spring ad")).toBeTruthy();

    input = startRename(s.two);
    fireEvent.compositionStart(input);
    type(input, "かな");
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(screen.getByTestId(`canvas-layer-rename-${s.two}`)).toBe(input);
    expect(nameOf(s.doc, s.two)).not.toBe("かな");
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(get<{ name?: string }>(s.doc, "artboards", s.two)?.name).toBe("かな");
  });

  it("a name is cut at 120; a text layer keeps its words label until named, and clearing a custom name returns to the words", () => {
    const s = seed();
    renderHost(s);
    let input = startRename(s.text);
    expect(input.maxLength).toBe(120);
    type(input, "x".repeat(130));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(nameOf(s.doc, s.text)).toBe("x".repeat(120));

    input = startRename(s.text);
    type(input, "Headline");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(within(row(s.text)).getByText("Headline")).toBeTruthy();
    input = startRename(s.text);
    type(input, "");
    fireEvent.keyDown(input, { key: "Enter" });
    // The derived name is written back, so the 4a rule (named from its words) applies again.
    expect(nameOf(s.doc, s.text)).toBe("Big sale this weekend");
    expect(within(row(s.text)).getByText("Big sale this weekend")).toBeTruthy();

    input = startRename(s.two);
    type(input, "Mine");
    fireEvent.keyDown(input, { key: "Enter" });
    input = startRename(s.two);
    type(input, "");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(nameOf(s.doc, s.two)).toBe("Card two");
  });

  it("a hidden node can be renamed; a locked one is refused with the canvas's lock notice and no field", () => {
    const s = seed();
    setVisible(s.doc, [s.one], false, LOCAL);
    setLocked(s.doc, [s.two], true, LOCAL);
    renderHost(s);
    const input = startRename(s.one);
    type(input, "Hidden but named");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(nameOf(s.doc, s.one)).toBe("Hidden but named");

    row(s.two).focus();
    fireEvent.keyDown(row(s.two), { key: "F2" });
    expect(screen.queryByTestId(`canvas-layer-rename-${s.two}`)).toBeNull();
    expect(error()).toBe("Rename: Card two is locked; unlock it first");
    expect(nameOf(s.doc, s.two)).not.toBe("Hidden but named");
  });

  it("each rename is one undo step: Cmd/Ctrl+Z on the row undoes it and Shift redoes it", () => {
    const s = seed();
    renderHost(s);
    let input = startRename(s.frame);
    type(input, "First");
    fireEvent.keyDown(input, { key: "Enter" });
    input = startRename(s.frame);
    type(input, "Second");
    fireEvent.keyDown(input, { key: "Enter" });
    undoKey(s.frame);
    expect(nameOf(s.doc, s.frame)).toBe("First");
    undoKey(s.frame);
    expect(nameOf(s.doc, s.frame)).toBe("Spring ad");
    undoKey(s.frame, true);
    expect(nameOf(s.doc, s.frame)).toBe("First");
    expect(document.activeElement).toBe(row(s.frame));
  });

  it("an engine slot layer (found by its dotted name) is refused: the maker would lose it", () => {
    const s = seed();
    rename(s.doc, s.text, "ad.headline", LOCAL);
    renderHost(s);
    row(s.text).focus();
    fireEvent.keyDown(row(s.text), { key: "F2" });
    expect(screen.queryByTestId(`canvas-layer-rename-${s.text}`)).toBeNull();
    expect(error()).toBe("Rename: Big sale this weekend is a maker slot; the maker finds it by this name");
    expect(nameOf(s.doc, s.text)).toBe("ad.headline");
  });

  it("host keys and Cmd/Ctrl+\\ do nothing while the field has focus", () => {
    const s = seed();
    renderHost(s);
    const input = startRename(s.two);
    for (const key of ["Delete", "Backspace", "v", "]", "ArrowDown"]) fireEvent.keyDown(input, { key });
    fireEvent.keyDown(input, { key: "\\", code: "Backslash", ...mod });
    fireEvent.keyDown(input, { key: "\\", code: "Backslash", metaKey: true });
    expect(screen.getByTestId("canvas-sidebar")).toBeTruthy();
    expect(get(s.doc, "artboards", s.two)).toBeTruthy();
    expect(screen.getByTestId(`canvas-layer-rename-${s.two}`)).toBe(input);
    expect(document.activeElement).toBe(input);
  });
});

describe("reorder (W2-4b)", () => {
  it("keys inside a frame: `]` forward, `[` back, Cmd/Ctrl for front and back; the list, the doc and the canvas agree; one undo step each", () => {
    const s = seed();
    renderHost(s);
    const layers = [s.text, s.image];
    expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);
    row(s.text).focus();
    fireEvent.keyDown(row(s.text), { key: "]" });
    expect(frameOrder(s.doc, s.frame)).toEqual([s.text, s.image]);
    expect(panelIds().filter((id) => layers.includes(id))).toEqual([s.text, s.image]);
    expect(domOrder("maker-node-", layers)).toEqual([s.text, s.image]);
    expect(document.activeElement).toBe(row(s.text));
    // Already front-most: nothing changes, no error.
    fireEvent.keyDown(row(s.text), { key: "]", ...mod });
    expect(frameOrder(s.doc, s.frame)).toEqual([s.text, s.image]);
    fireEvent.keyDown(row(s.text), { key: "[", ...mod });
    expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);
    expect(domOrder("maker-node-", layers)).toEqual([s.image, s.text]);
    undoKey(s.text);
    expect(frameOrder(s.doc, s.frame)).toEqual([s.text, s.image]);
    undoKey(s.text);
    expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);
    undoKey(s.text, true);
    expect(frameOrder(s.doc, s.frame)).toEqual([s.text, s.image]);
    expect(error()).toBeNull();
  });

  it("keys at top level move a card among cards only; the frame row keeps its place", () => {
    const s = seed();
    renderHost(s);
    const cards = [s.one, s.two];
    expect(cardOrder(s.doc, cards)).toEqual([s.two, s.one]);
    row(s.one).focus();
    fireEvent.keyDown(row(s.one), { key: "]" });
    expect(cardOrder(s.doc, cards)).toEqual([s.one, s.two]);
    expect(panelIds().filter((id) => cards.includes(id))).toEqual([s.one, s.two]);
    expect(domOrder("canvas-node-", cards)).toEqual([s.one, s.two]);
    undoKey(s.one);
    expect(cardOrder(s.doc, cards)).toEqual([s.two, s.one]);
  });

  it("a move across several places steps over a same-band node in a section (not a sibling) and is one undo step", () => {
    const s = seed();
    // Back to front: one, two, inner (in a section), three. The siblings in the list are three, two, one.
    const sec = createSection(s.doc, { left: -600, top: 100, width: 300, height: 300, name: "Group" }, LOCAL);
    const inner = ops.placeItem(s.doc, { itemId: "item-c", itemKind: "image", x: -550, y: 150, cache: { title: "Inner card", width: 100, height: 100 } }, LOCAL);
    setParent(s.doc, [inner], sec, LOCAL);
    const three = ops.placeItem(s.doc, { itemId: "item-d", itemKind: "image", x: -250, y: -100, cache: { title: "Card three", width: 200, height: 200 } }, LOCAL);
    renderHost(s);
    const cards = [s.one, s.two, three];
    expect(cardOrder(s.doc, [...cards, inner])).toEqual([three, inner, s.two, s.one]);
    row(s.one).focus();
    fireEvent.keyDown(row(s.one), { key: "]", ...mod });
    expect(cardOrder(s.doc, cards)).toEqual([s.one, three, s.two]);
    expect(panelIds().filter((id) => cards.includes(id))).toEqual([s.one, three, s.two]);
    expect(domOrder("canvas-node-", cards)).toEqual([s.one, three, s.two]);
    expect(get<{ parentId?: string | null }>(s.doc, "artboards", inner)?.parentId).toBe(sec);
    undoKey(s.one);
    expect(cardOrder(s.doc, [...cards, inner])).toEqual([three, inner, s.two, s.one]);
  });

  it("a locked node is refused with the canvas's Arrange notice; nothing moves", () => {
    const s = seed();
    setLocked(s.doc, [s.text], true, LOCAL);
    renderHost(s);
    row(s.text).focus();
    fireEvent.keyDown(row(s.text), { key: "]" });
    expect(error()).toBe("Arrange: Big sale this weekend is locked; unlock it first");
    expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);
  });

  describe("by pointer", () => {
    beforeEach(mockRects);
    const yOf = (id: string, part = 0.25) => row(id).getBoundingClientRect().top + ROW_H * part;
    const drag = (id: string, toY: number, end = true) => {
      fireEvent.pointerDown(row(id), { button: 0, pointerId: 1, pointerType: "mouse", clientY: yOf(id, 0.5) });
      fireEvent.pointerMove(window, { pointerId: 1, clientY: yOf(id, 0.5) + 10 });
      fireEvent.pointerMove(window, { pointerId: 1, clientY: toY });
      if (end) fireEvent.pointerUp(window, { pointerId: 1, clientY: toY });
    };

    it("inside a frame: a line shows between siblings; the drop moves the layer; the canvas restacks; one undo step; no pick", () => {
      const s = seed();
      renderHost(s);
      const layers = [s.text, s.image];
      drag(s.text, yOf(s.image, 0.25), false);
      const line = screen.getByTestId("canvas-layers-drop-line");
      expect(parseFloat(line.style.top)).toBe(row(s.image).getBoundingClientRect().top - 1);
      expect(row(s.text).closest("li")!.className).toContain("opacity-50");
      fireEvent.pointerUp(window, { pointerId: 1, clientY: yOf(s.image, 0.25) });
      fireEvent.click(row(s.text));
      expect(screen.queryByTestId("canvas-layers-drop-line")).toBeNull();
      expect(frameOrder(s.doc, s.frame)).toEqual([s.text, s.image]);
      expect(domOrder("maker-node-", layers)).toEqual([s.text, s.image]);
      expect(selectedRows()).toEqual([]);
      undoKey(s.text);
      expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);
    });

    it("at top level: a card dragged above the other card moves among cards", () => {
      const s = seed();
      renderHost(s);
      drag(s.one, yOf(s.two, 0.25));
      expect(cardOrder(s.doc, [s.one, s.two])).toEqual([s.one, s.two]);
      expect(domOrder("canvas-node-", [s.one, s.two])).toEqual([s.one, s.two]);
    });

    it("a drag across two places among cards is one move and one undo step", () => {
      const s = seed();
      const three = ops.placeItem(s.doc, { itemId: "item-d", itemKind: "image", x: -250, y: -100, cache: { title: "Card three", width: 200, height: 200 } }, LOCAL);
      renderHost(s);
      const cards = [s.one, s.two, three];
      expect(panelIds().filter((id) => cards.includes(id))).toEqual([three, s.two, s.one]);
      drag(s.one, yOf(three, 0.25));
      expect(cardOrder(s.doc, cards)).toEqual([s.one, three, s.two]);
      expect(panelIds().filter((id) => cards.includes(id))).toEqual([s.one, three, s.two]);
      undoKey(s.one);
      expect(cardOrder(s.doc, cards)).toEqual([three, s.two, s.one]);
    });

    it("across parents: a layer over a card row shows no line and the drop changes nothing; Escape cancels a drag", () => {
      const s = seed();
      renderHost(s);
      const frames = frameOrder(s.doc, s.frame);
      const tops = topLevel(s.doc).map((n) => n.id);
      drag(s.text, yOf(s.two, 0.25), false);
      expect(screen.queryByTestId("canvas-layers-drop-line")).toBeNull();
      fireEvent.pointerUp(window, { pointerId: 1, clientY: yOf(s.two, 0.25) });
      expect(frameOrder(s.doc, s.frame)).toEqual(frames);
      expect(topLevel(s.doc).map((n) => n.id)).toEqual(tops);
      expect(nameOf(s.doc, s.text)).toBe("Big sale this weekend");

      drag(s.text, yOf(s.image, 0.25), false);
      expect(screen.getByTestId("canvas-layers-drop-line")).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.pointerUp(window, { pointerId: 1, clientY: yOf(s.image, 0.25) });
      expect(frameOrder(s.doc, s.frame)).toEqual(frames);
    });

    it("a locked row does not drag: the Arrange notice shows", () => {
      const s = seed();
      setLocked(s.doc, [s.text], true, LOCAL);
      renderHost(s);
      drag(s.text, yOf(s.image, 0.25));
      expect(error()).toBe("Arrange: Big sale this weekend is locked; unlock it first");
      expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);
    });
  });
});

describe("sheet mode (390 wide)", () => {
  it("rename and reorder work from 44px rows with a rename button and a handle; the sheet stays open", () => {
    const s = seed();
    renderHost(s, 390);
    const bar = screen.getByTestId("canvas-sidebar");
    expect(row(s.text).className).toContain("h-11");
    expect(screen.getByTestId(`canvas-layer-handle-${s.text}`).className).toContain("touch-none");
    fireEvent.click(screen.getByTestId(`canvas-layer-rename-button-${s.text}`));
    const input = field(s.text);
    type(input, "Headline");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(nameOf(s.doc, s.text)).toBe("Headline");
    expect(screen.getByTestId("canvas-sidebar")).toBe(bar);
    row(s.text).focus();
    fireEvent.keyDown(row(s.text), { key: "]" });
    expect(frameOrder(s.doc, s.frame)).toEqual([s.text, s.image]);
    expect(screen.getByTestId("canvas-sidebar")).toBe(bar);
    undoKey(s.text);
    expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);
    expect(screen.getByTestId("canvas-sidebar")).toBe(bar);
  });
});

describe("sync (two docs)", () => {
  function pair() {
    const s = seed();
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(s.doc));
    s.doc.on("update", (u: Uint8Array, origin: unknown) => origin !== "peer" && Y.applyUpdate(peer, u, "peer"));
    peer.on("update", (u: Uint8Array, origin: unknown) => origin !== "peer" && act(() => Y.applyUpdate(s.doc, u, "peer")));
    return { s, peer };
  }

  it("a remote rename and reorder show in the panel; during an edit they keep the typed text and the focus", () => {
    const { s, peer } = pair();
    renderHost(s);
    rename(peer, s.two, "Peer named", LOCAL);
    expect(within(row(s.two)).getByText("Peer named")).toBeTruthy();
    reorderInFrame(peer, s.text, "front", LOCAL);
    expect(panelIds().filter((id) => [s.text, s.image].includes(id))).toEqual([s.text, s.image]);

    const input = startRename(s.text);
    type(input, "Mine, half typed");
    rename(peer, s.text, "Peer text", LOCAL);
    reorderInFrame(peer, s.text, "back", LOCAL);
    expect(field(s.text)).toBe(input);
    expect(input.value).toBe("Mine, half typed");
    expect(document.activeElement).toBe(input);
    expect(panelIds().filter((id) => [s.text, s.image].includes(id))).toEqual([s.image]);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(nameOf(s.doc, s.text)).toBe("Mine, half typed");
    expect(nameOf(peer, s.text)).toBe("Mine, half typed");
  });

  it("a remote delete during an edit ends it without an error; focus goes to a row", async () => {
    const { s, peer } = pair();
    renderHost(s);
    const input = startRename(s.two);
    type(input, "Doomed");
    remove(peer, [s.two], LOCAL);
    await waitFor(() => expect(screen.queryByTestId(`canvas-layer-rename-${s.two}`)).toBeNull());
    await flush();
    expect(error()).toBeNull();
    expect(get(s.doc, "artboards", s.two)).toBeFalsy();
    expect((document.activeElement as HTMLElement | null)?.dataset.layerId).toBeTruthy();
  });
});

describe("fix batch 1 (W2-4b review)", () => {
  /** Two synced docs; the peer's updates wait in a queue until `deliver()` applies them in one act (one render). */
  function queued() {
    const s = seed();
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(s.doc));
    const q: Uint8Array[] = [];
    s.doc.on("update", (u: Uint8Array, origin: unknown) => origin !== "peer" && Y.applyUpdate(peer, u, "peer"));
    peer.on("update", (u: Uint8Array, origin: unknown) => origin !== "peer" && q.push(u));
    const deliver = () => act(() => void q.splice(0).forEach((u) => Y.applyUpdate(s.doc, u, "peer")));
    return { s, peer, deliver };
  }
  const shape = (slot: string) => ({ slot, type: "shape" as const, x: 0, y: 0, width: 10, height: 10, shape: "rect" as const, style: { fill: "#000000", stroke: null, strokeWidth: 0, radius: 0 } });

  it("B1: a new name a maker owns is refused (typed or the reset value); the ordinary layer survives the next plan update", () => {
    const s = seed();
    renderHost(s);
    for (const owned of ["ad.headline", "brand.swatch.0", "sb.still"]) {
      const input = startRename(s.text);
      type(input, owned);
      fireEvent.keyDown(input, { key: "Enter" });
      expect(error()).toBe(`Rename: "${owned}" is a maker slot name; a maker would take that layer over`);
      expect(nameOf(s.doc, s.text)).toBe("Big sale this weekend");
    }
    act(() => void applySlotPlan(s.doc, s.frame, "ad.", "#ffffff", [shape("ad.box")], LOCAL));
    expect(get(s.doc, "artboards", s.text)).toMatchObject({ name: "Big sale this weekend" });
    expect(row(s.text)).toBeTruthy();

    // The reset value: a text whose words are an owned name, named "Headline"; clearing it would write "ad.promo".
    let t = "";
    act(() => void (t = addText(s.doc, { frameId: s.frame, text: "ad.promo", x: 0, y: 0, width: 100, height: 40, name: "Headline" }, LOCAL)));
    const input = startRename(t);
    type(input, "");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(error()).toBe('Rename: "ad.promo" is a maker slot name; a maker would take that layer over');
    expect(nameOf(s.doc, t)).toBe("Headline");
    act(() => void applySlotPlan(s.doc, s.frame, "ad.", "#ffffff", [shape("ad.box")], LOCAL));
    expect(get(s.doc, "artboards", t)).toBeTruthy();
  });

  it("B2: a peer locks the node while the field is open: no write, the lock notice", () => {
    const { s, peer, deliver } = queued();
    renderHost(s);
    const input = startRename(s.text);
    type(input, "Mine");
    setLocked(peer, [s.text], true, LOCAL);
    deliver();
    fireEvent.keyDown(field(s.text), { key: "Enter" });
    expect(nameOf(s.doc, s.text)).toBe("Big sale this weekend");
    expect(error()).toBe("Rename: Big sale this weekend is locked; unlock it first");
  });

  it("B2: the node is replaced under the same id (a peer deletes it and undoes) while the field is open: no write", () => {
    const { s, peer, deliver } = queued();
    renderHost(s);
    const um = new Y.UndoManager(root(peer, "artboards"), { trackedOrigins: new Set([LOCAL]) });
    const input = startRename(s.two);
    type(input, "Mine");
    remove(peer, [s.two], LOCAL);
    um.undo();
    deliver();
    expect(get(s.doc, "artboards", s.two)).toBeTruthy();
    fireEvent.keyDown(field(s.two), { key: "Enter" });
    expect(nameOf(s.doc, s.two)).toBe("Card two");
    expect(error()).toBe("Rename: Card two changed while you typed; nothing was renamed");
  });

  it("B2: a peer renames the node into a maker slot while the field is open: no write, the slot notice", () => {
    const { s, peer, deliver } = queued();
    renderHost(s);
    const input = startRename(s.text);
    type(input, "Mine");
    rename(peer, s.text, "ad.headline", LOCAL);
    deliver();
    fireEvent.keyDown(field(s.text), { key: "Enter" });
    expect(nameOf(s.doc, s.text)).toBe("ad.headline");
    expect(error()).toMatch(/^Rename: .* is a maker slot; the maker finds it by this name$/);
  });

  it("B3: clearing a custom name writes back a cached title of 201 characters cut to 120 (the schema max is 200)", () => {
    const s = seed();
    const long = "T".repeat(201);
    const c = ops.placeItem(s.doc, { itemId: "item-long", itemKind: "image", x: 600, y: 0, name: "Mine", cache: { title: long, width: 200, height: 200 } }, LOCAL);
    renderHost(s);
    const input = startRename(c);
    type(input, "");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(error()).toBeNull();
    expect(nameOf(s.doc, c)).toBe("T".repeat(120));
  });

  it("W6: an untouched field writes nothing on Enter or blur, even after a peer renamed the node", async () => {
    const { s, peer, deliver } = queued();
    renderHost(s);
    startRename(s.two);
    rename(peer, s.two, "Peer named", LOCAL);
    deliver();
    fireEvent.keyDown(field(s.two), { key: "Enter" });
    expect(nameOf(s.doc, s.two)).toBe("Peer named");
    expect(document.activeElement).toBe(row(s.two));

    const input = startRename(s.one);
    rename(peer, s.one, "Peer one", LOCAL);
    deliver();
    fireEvent.blur(input);
    await flush();
    expect(nameOf(s.doc, s.one)).toBe("Peer one");
  });

  it("W6: a blur during an IME composition cancels; a blur by Tab keeps focus where it went", async () => {
    const s = seed();
    renderHost(s);
    const input = startRename(s.two);
    fireEvent.compositionStart(input);
    type(input, "日本");
    fireEvent.blur(input);
    await flush();
    expect(nameOf(s.doc, s.two)).toBe("Card two");
    expect(screen.queryByTestId(`canvas-layer-rename-${s.two}`)).toBeNull();

    const other = startRename(s.one);
    type(other, "Tabbed away");
    const next = row(s.two);
    next.focus();
    fireEvent.blur(other);
    await flush();
    expect(nameOf(s.doc, s.one)).toBe("Tabbed away");
    expect(document.activeElement).toBe(next);
  });

  it("W7: a text made by a real font drop is labelled by its words (4a), not by its family", () => {
    const s = seed();
    const font = { ...FIXTURES["font-family"], payload: { ...FIXTURES["font-family"].payload, sampleText: "Sample words" } };
    const [t] = dropIntoFrame(s.doc, s.frame, [font], { x: 0, y: 0 }).ids;
    expect(get(s.doc, "artboards", t!)).toMatchObject({ name: "Geist", fontFamily: "Geist", text: "Sample words" });
    renderHost(s);
    expect(within(row(t!)).getByText("Sample words")).toBeTruthy();
  });

  it("W5: a frame of an app flow is not renamable from the panel; its row says why", () => {
    const s = seed();
    const app = createFrame(s.doc, { makeType: "app-screen", presetId: "app-iphone", name: "Screen", x: 3000, y: 0, makeId: "m_" + "d".repeat(32) }, LOCAL);
    renderHost(s);
    const why = "Screen is an app screen; its flow finds its states by this name";
    expect(row(app).title).toBe(why);
    row(app).focus();
    fireEvent.keyDown(row(app), { key: "F2" });
    expect(screen.queryByTestId(`canvas-layer-rename-${app}`)).toBeNull();
    expect(error()).toBe(`Rename: ${why}`);
    expect(nameOf(s.doc, app)).toBe("Screen");
  });

  it("W4: three layers with tied keys (added at once on three peers): Cmd+] moves the back one to the front", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Tied" }, LOCAL);
    const base = Y.encodeStateAsUpdate(doc);
    const ids = [0, 1, 2].map((i) => {
      const d = new Y.Doc();
      Y.applyUpdate(d, base);
      const id = addText(d, { frameId: frame, text: `Tie ${i}`, x: 10, y: 10 + i * 50, width: 200, height: 40 }, LOCAL);
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(d));
      return id;
    });
    expect(new Set(ids.map((id) => get<{ orderIndex: string }>(doc, "artboards", id)!.orderIndex)).size).toBe(1);
    renderHost({ doc } as Seed);
    const back = frameOrder(doc, frame).at(-1)!;
    row(back).focus();
    fireEvent.keyDown(row(back), { key: "]", ...mod });
    expect(frameOrder(doc, frame)[0]).toBe(back);
    expect(panelIds().filter((id) => ids.includes(id))[0]).toBe(back);
    // One undo step puts it back.
    undoKey(back);
    expect(frameOrder(doc, frame).at(-1)).toBe(back);
  });

  it("NIT: the last row deleted by a peer during a rename sends focus to the Layers tab", async () => {
    const doc = createCanvasDoc();
    const only = ops.placeItem(doc, { itemId: "solo", itemKind: "image", x: 0, y: 0, cache: { title: "Solo", width: 100, height: 100 } }, LOCAL);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    peer.on("update", (u: Uint8Array) => act(() => Y.applyUpdate(doc, u, "peer")));
    renderHost({ doc } as Seed);
    const input = startRename(only);
    type(input, "Doomed");
    remove(peer, [only], LOCAL);
    await waitFor(() => expect(screen.getByTestId("canvas-layers-empty")).toBeTruthy());
    await flush();
    const tab = document.activeElement as HTMLElement;
    expect(tab.getAttribute("role")).toBe("tab");
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(tab.closest('[data-testid="canvas-sidebar"]')).toBeTruthy();
  });

  it("NIT: with no edit wiring the rows have no edit controls (no keys, no reason titles, no sheet buttons)", () => {
    const s = seed();
    rename(s.doc, s.text, "ad.headline", LOCAL);
    const rows = buildLayerRows({ frames: [get(s.doc, "artboards", s.frame)!], children: new Map([[s.frame, frameChildIds(s.doc, s.frame).map((id) => get(s.doc, "artboards", id)!)]]), items: [], sections: [] } as unknown as Parameters<typeof buildLayerRows>[0]);
    render(<LayersPanel rows={rows} selected={[]} onPick={() => {}} sheet />);
    expect(document.querySelector("[aria-keyshortcuts]")).toBeNull();
    expect(row(s.text).title).toBe("");
    expect(screen.queryByTestId(`canvas-layer-rename-button-${s.text}`)).toBeNull();
    expect(screen.queryByTestId(`canvas-layer-handle-${s.text}`)).toBeNull();
  });

  describe("drag against live siblings (W1, W2)", () => {
    beforeEach(mockRects);
    const yOf = (id: string, part = 0.25) => row(id).getBoundingClientRect().top + ROW_H * part;
    const press = (id: string, toY: number, x = 10) => {
      fireEvent.pointerDown(row(id), { button: 0, pointerId: 1, pointerType: "mouse", clientX: x, clientY: yOf(id, 0.5) });
      fireEvent.pointerMove(window, { pointerId: 1, clientX: x, clientY: yOf(id, 0.5) + 10 });
      fireEvent.pointerMove(window, { pointerId: 1, clientX: x, clientY: toY });
    };
    const up = (y: number, x = 10) => fireEvent.pointerUp(window, { pointerId: 1, clientX: x, clientY: y });
    const line = () => screen.queryByTestId("canvas-layers-drop-line");
    const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));

    it("a release outside the list in X moves nothing", () => {
      const s = seed();
      renderHost(s);
      press(s.text, yOf(s.image), 10);
      expect(line()).toBeTruthy();
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 400, clientY: yOf(s.image) });
      expect(line()).toBeNull();
      up(yOf(s.image), 400);
      expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);
    });

    it("Escape cancels: the line goes, the release's own click does not pick, the next real click does", async () => {
      const s = seed();
      renderHost(s);
      press(s.text, yOf(s.image));
      fireEvent.keyDown(window, { key: "Escape" });
      expect(line()).toBeNull();
      up(yOf(s.text, 0.5));
      fireEvent.click(row(s.text));
      expect(selectedRows()).toEqual([]);
      await tick();
      fireEvent.click(row(s.two));
      expect(selectedRows()).toEqual([s.two]);
      expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);
    });

    it("a refused (locked) drag released off the rows leaves no armed swallow: the next real click picks", async () => {
      const s = seed();
      setLocked(s.doc, [s.text], true, LOCAL);
      renderHost(s);
      press(s.text, yOf(s.image));
      expect(error()).toBe("Arrange: Big sale this weekend is locked; unlock it first");
      up(yOf(s.image), 400);
      await tick();
      fireEvent.click(row(s.two));
      expect(selectedRows()).toEqual([s.two]);
    });

    it("pointercancel and window blur end the drag with no move", () => {
      const s = seed();
      renderHost(s);
      press(s.text, yOf(s.image));
      fireEvent.pointerCancel(window, { pointerId: 1 });
      expect(line()).toBeNull();
      up(yOf(s.image));
      press(s.text, yOf(s.image));
      fireEvent.blur(window);
      expect(line()).toBeNull();
      up(yOf(s.image));
      expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);
    });

    it("a peer adds a layer during the drag: the drop lands where the pointer is, by row", () => {
      const { s, peer, deliver } = queued();
      renderHost(s);
      press(s.text, yOf(s.image));
      const added = addText(peer, { frameId: s.frame, text: "Peer words", x: 0, y: 0, width: 100, height: 40 }, LOCAL);
      deliver();
      // The new layer is front-most: the image row moved down; the line follows the image row.
      expect(parseFloat(line()!.style.top)).toBe(row(s.image).getBoundingClientRect().top - 1);
      up(yOf(s.image));
      expect(frameOrder(s.doc, s.frame)).toEqual([added, s.text, s.image]);
    });

    it("a peer reorders during the drag: the line follows its target row and the drop lands before it", () => {
      const { s, peer, deliver } = queued();
      const third = addText(s.doc, { frameId: s.frame, text: "Third words", x: 0, y: 0, width: 100, height: 40 }, LOCAL);
      renderHost(s);
      expect(frameOrder(s.doc, s.frame)).toEqual([third, s.image, s.text]);
      press(s.text, yOf(s.image));
      reorderInFrame(peer, third, "back", LOCAL);
      deliver();
      expect(parseFloat(line()!.style.top)).toBe(row(s.image).getBoundingClientRect().top - 1);
      up(yOf(s.image));
      expect(frameOrder(s.doc, s.frame)).toEqual([s.text, s.image, third]);
    });

    it("a peer deletes the target during the drag: the line goes and the release moves nothing", () => {
      const { s, peer, deliver } = queued();
      renderHost(s);
      press(s.text, yOf(s.image));
      const y = yOf(s.image);
      remove(peer, [s.image], LOCAL);
      deliver();
      expect(line()).toBeNull();
      up(y);
      expect(frameOrder(s.doc, s.frame)).toEqual([s.text]);
      expect(error()).toBeNull();
    });

    it("a peer moves the dragged card into a section during the drag: the release moves nothing in either group", () => {
      const { s, peer, deliver } = queued();
      const sec = createSection(s.doc, { left: 2000, top: 2000, width: 400, height: 400, name: "Moodboard" }, LOCAL);
      ops.placeItem(s.doc, { itemId: "item-x", itemKind: "image", x: 2100, y: 2100, parentId: sec, cache: { title: "In section", width: 100, height: 100 } }, LOCAL);
      renderHost(s);
      // Before Card two: slot 0 among the top-level cards.
      press(s.one, yOf(s.two));
      expect(line()).toBeTruthy();
      setParent(peer, [s.one], sec, LOCAL);
      deliver();
      const keys = () => Object.fromEntries(topLevel(s.doc).concat(Object.values(root(s.doc, "artboards").toJSON()) as never[]).map((n: { id: string; orderIndex: string; parentId: string | null }) => [n.id, `${n.parentId}:${n.orderIndex}`]));
      const before = keys();
      up(yOf(s.two));
      expect(keys()).toEqual(before);
      expect(get<{ parentId: string }>(s.doc, "artboards", s.one)!.parentId).toBe(sec);
      expect(error()).toBeNull();
    });
  });
});
