/** N5 snapping in the canvas host: open-canvas moves, the owner's three-edge example, resize, Alt, the toggle, Escape, undo. */
import { addLayer, addShape, createCanvasDoc, createFrame, getFrame, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { CanvasHost, SNAP_STORAGE_KEY } from "@/canvas/CanvasHost";

const SIZE = { width: 1200, height: 800 };
const host = () => screen.getByTestId("canvas-host");

function renderHost(doc: Y.Doc, vp = { x: 600, y: 400, zoom: 1 }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={vp} />
    </QueryClientProvider>,
  );
  host().getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return utils;
}

const card = (doc: Y.Doc, x: number, y: number, w = 200, h = 200, itemId = `item-${x}-${y}`) =>
  ops.placeItem(doc, { itemId, itemKind: "image", x, y, width: w, height: h, cache: { title: itemId } }, LOCAL);
/** A node's edge-based world box. */
const boxOf = (doc: Y.Doc, id: string) => {
  const n = (doc.getMap("artboards").get(id) as { toJSON(): { left: number; top: number; width: number; height: number; type: string; parentId: string | null } }).toJSON();
  return { left: n.left - n.width / 2, top: n.top - n.height / 2, width: n.width, height: n.height, type: n.type, parentId: n.parentId };
};
const press = (testId: string, x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: x, clientY: y, pointerId: 1, ...extra });
const move = (x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerMove(host(), { clientX: x, clientY: y, pointerId: 1, ...extra });
const up = (x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerUp(host(), { clientX: x, clientY: y, pointerId: 1, ...extra });
const guides = () => screen.queryAllByTestId("canvas-guide").map((g) => `${g.dataset.axis}${g.dataset.at}`).sort();

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  delete window.stash;
});

// At zoom 1 with the view at (600, 400), world (x, y) is screen (x + 600, y + 400); the threshold is 6 world px.
describe("snapping on the open canvas (N5)", () => {
  it("snaps a top-level card to a neighbour card's edge, shows the guide mid-drag and drops it on release", () => {
    const doc = createCanvasDoc();
    const a = card(doc, 0, 0); // box -100..100
    const b = card(doc, 400, 300); // box 300..500, 200..400
    renderHost(doc);
    press(`canvas-node-${b}`, 1000, 700);
    // 196 left: b's left edge at 104, 4 px from a's right edge (100).
    move(1000 - 196, 700);
    expect(boxOf(doc, b).left).toBe(100);
    expect(guides()).toEqual(["x100"]);
    up(1000 - 196, 700);
    expect(boxOf(doc, b).left).toBe(100);
    expect(guides()).toEqual([]);
    expect(boxOf(doc, a).left).toBe(-100);
  });

  it("moves a frame next to another frame and snaps it to that frame's edge", () => {
    const doc = createCanvasDoc();
    const f1 = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "One" }, LOCAL);
    const f2 = createFrame(doc, { makeType: "board", presetId: "board-free", x: 4000, y: 0, name: "Two" }, LOCAL);
    const a = getFrame(doc, f1)!;
    const b = getFrame(doc, f2)!;
    renderHost(doc, { x: 600, y: 400, zoom: 0.1 });
    // A gap of 4000 - width between them; move b left until its left edge is 40 world px (4 screen px) from a's right.
    const gap = b.left - b.width / 2 - (a.left + a.width / 2);
    const dxScreen = -(gap - 40) / 10;
    const sx = 600 + b.left * 0.1;
    press(`maker-frame-${f2}`, sx, 400);
    move(sx + dxScreen, 400);
    const now = getFrame(doc, f2)!;
    expect(now.left - now.width / 2).toBe(a.left + a.width / 2);
    expect(guides()).toContain(`x${a.left + a.width / 2}`);
    up(sx + dxScreen, 400);
  });

  it("a multi-selection snaps by its bounding box", () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0); // box -100..100
    const b = card(doc, 400, 300);
    const c = card(doc, 700, 300); // selection box 300..800
    renderHost(doc);
    press(`canvas-node-${b}`, 1000, 700);
    up(1000, 700);
    press(`canvas-node-${c}`, 1300, 700, { shiftKey: true });
    up(1300, 700);
    press(`canvas-node-${b}`, 1000, 700);
    move(1000 - 197, 700);
    expect(boxOf(doc, b).left).toBe(100);
    expect(boxOf(doc, c).left).toBe(400);
    up(1000 - 197, 700);
  });

  it("snaps a resized card's moving edge to a neighbour and keeps the other side still", () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0); // box -100..100
    const b = card(doc, 400, 0); // box 300..500
    renderHost(doc);
    press(`canvas-node-${b}`, 1000, 400);
    up(1000, 400);
    // West handle at the left edge (screen 900): drag 196 left, the edge lands at 104 and snaps to 100.
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-resize-${b}-w`), { button: 0, clientX: 900, clientY: 400, pointerId: 1 });
    move(900 - 196, 400);
    expect(boxOf(doc, b)).toMatchObject({ left: 100, width: 400 });
    expect(guides()).toEqual(["x100"]);
    up(900 - 196, 400);
    expect(boxOf(doc, b)).toMatchObject({ left: 100, width: 400 });
    expect(guides()).toEqual([]);
  });

  it("snaps a resized frame's moving edge to a neighbour frame and keeps the other side still", () => {
    const doc = createCanvasDoc();
    const f1 = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "One" }, LOCAL);
    const f2 = createFrame(doc, { makeType: "board", presetId: "board-free", x: 4000, y: 0, name: "Two" }, LOCAL);
    const a = getFrame(doc, f1)!;
    const b = getFrame(doc, f2)!;
    const aRight = a.left + a.width / 2;
    const bLeft = b.left - b.width / 2;
    const bRight = b.left + b.width / 2;
    renderHost(doc, { x: 600, y: 400, zoom: 0.1 });
    press(`maker-frame-${f2}`, 600 + b.left * 0.1, 400);
    up(600 + b.left * 0.1, 400);
    // West handle at b's left edge: drag it until the edge is 40 world px (4 screen px) right of a's right edge.
    const sx = 600 + bLeft * 0.1;
    fireEvent.pointerDown(screen.getByTestId(`maker-resize-${f2}-w`), { button: 0, clientX: sx, clientY: 400, pointerId: 1 });
    move(sx - (bLeft - aRight - 40) / 10, 400);
    const now = getFrame(doc, f2)!;
    expect(now.left - now.width / 2).toBe(aRight);
    expect(now.left + now.width / 2).toBe(bRight);
    expect(guides()).toContain(`x${aRight}`);
    up(sx - (bLeft - aRight - 40) / 10, 400);
    expect(guides()).toEqual([]);
  });

  it("a doc swap mid-drag drops the guides, and a later Escape writes to neither doc (4c74718d)", () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 400, 300);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (d: Y.Doc) => (
      <QueryClientProvider client={client}>
        <CanvasHost canvasId="test" doc={d} viewportSize={SIZE} initialViewport={{ x: 600, y: 400, zoom: 1 }} />
      </QueryClientProvider>
    );
    const { rerender } = render(tree(doc));
    host().getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
    press(`canvas-node-${b}`, 1000, 700);
    move(1000 - 196, 700);
    expect(guides()).toEqual(["x100"]);
    const atSwap = boxOf(doc, b);
    const fresh = createCanvasDoc();
    const c = card(fresh, 400, 300);
    rerender(tree(fresh));
    expect(guides()).toEqual([]);
    expect(screen.queryAllByTestId("maker-guide")).toHaveLength(0);
    fireEvent.keyDown(host(), { key: "Escape" });
    move(1000 - 300, 700);
    up(1000 - 300, 700);
    expect(boxOf(doc, b)).toEqual(atSwap);
    expect(boxOf(fresh, c)).toMatchObject({ left: 300, top: 200 });
    expect(guides()).toEqual([]);
  });

  it("Alt inverts snapping for the drag, both ways", () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 400, 300);
    renderHost(doc);
    press(`canvas-node-${b}`, 1000, 700);
    move(1000 - 196, 700, { altKey: true });
    expect(boxOf(doc, b).left).toBe(104);
    expect(guides()).toEqual([]);
    up(1000 - 196, 700, { altKey: true });
    fireEvent.click(screen.getByTestId("canvas-tool-snap"));
    // Off: a plain drag does not snap, Alt makes it snap.
    press(`canvas-node-${b}`, 1000 - 196, 700);
    move(1000 - 196 - 1, 700);
    expect(boxOf(doc, b).left).toBe(103);
    move(1000 - 196 - 2, 700, { altKey: true });
    expect(boxOf(doc, b).left).toBe(100);
    up(1000 - 196 - 2, 700, { altKey: true });
  });

  it("the toggle (toolbar and S key) turns snapping and guides off, and is remembered per browser", async () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 400, 300);
    const first = renderHost(doc);
    const tool = () => screen.getByTestId("canvas-tool-snap");
    expect(tool().getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(tool());
    expect(tool().getAttribute("aria-pressed")).toBe("false");
    expect(window.localStorage.getItem(SNAP_STORAGE_KEY)).toBe("off");
    press(`canvas-node-${b}`, 1000, 700);
    move(1000 - 196, 700);
    expect(boxOf(doc, b).left).toBe(104);
    expect(guides()).toEqual([]);
    up(1000 - 196, 700);
    // A new page in the same browser starts off.
    first.unmount();
    renderHost(doc);
    await waitFor(() => expect(tool().getAttribute("aria-pressed")).toBe("false"));
    // S on the canvas turns it on, S with nothing focused turns it off again; never while typing.
    host().focus();
    fireEvent.keyDown(host(), { key: "s" });
    expect(tool().getAttribute("aria-pressed")).toBe("true");
    expect(window.localStorage.getItem(SNAP_STORAGE_KEY)).toBe("on");
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "s" });
    expect(tool().getAttribute("aria-pressed")).toBe("false");
    // Cmd+S and Ctrl+S are not the toggle, on the canvas or with nothing focused.
    fireEvent.keyDown(document.body, { key: "s", metaKey: true });
    fireEvent.keyDown(document.body, { key: "s", ctrlKey: true });
    host().focus();
    fireEvent.keyDown(host(), { key: "s", metaKey: true });
    fireEvent.keyDown(host(), { key: "s", ctrlKey: true });
    expect(tool().getAttribute("aria-pressed")).toBe("false");
    const field = document.createElement("input");
    document.body.appendChild(field);
    fireEvent.keyDown(field, { key: "s" });
    expect(tool().getAttribute("aria-pressed")).toBe("false");
    field.remove();
  });

  it("Escape during a snapped move or resize puts the start values back and drops the guides", () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 400, 300);
    renderHost(doc);
    const start = boxOf(doc, b);
    press(`canvas-node-${b}`, 1000, 700);
    move(1000 - 196, 700);
    expect(boxOf(doc, b).left).toBe(100);
    fireEvent.keyDown(host(), { key: "Escape" });
    expect(boxOf(doc, b)).toEqual(start);
    expect(guides()).toEqual([]);
    // The rest of the press does nothing.
    move(1000 - 300, 700);
    up(1000 - 300, 700);
    expect(boxOf(doc, b)).toEqual(start);
    // Still selected: Escape cancelled the gesture only.
    expect(screen.getByTestId(`canvas-node-${b}`).dataset.selected).toBe("true");
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-resize-${b}-w`), { button: 0, clientX: 900, clientY: 700, pointerId: 1 });
    move(900 - 196, 700);
    expect(boxOf(doc, b)).toMatchObject({ left: 100, width: 400 });
    fireEvent.keyDown(host(), { key: "Escape" });
    expect(boxOf(doc, b)).toEqual(start);
    expect(guides()).toEqual([]);
    up(900 - 196, 700);
    expect(boxOf(doc, b)).toEqual(start);
  });

  it("undo takes a snapped move back in one step", () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 400, 300);
    renderHost(doc);
    const start = boxOf(doc, b);
    press(`canvas-node-${b}`, 1000, 700);
    for (let i = 1; i <= 196; i += 15) move(1000 - i, 700 - i / 4);
    move(1000 - 196, 700 - 98);
    up(1000 - 196, 700 - 98);
    expect(boxOf(doc, b).left).toBe(100);
    host().focus();
    fireEvent.keyDown(host(), { key: "z", metaKey: true });
    expect(boxOf(doc, b)).toEqual(start);
  });
});

/**
 * The owner's example: a full-width section at the top of a frame; the first card snaps to the frame's left edge and
 * the section's bottom; the second to the frame's right edge, the section's bottom and the first card's right edge.
 * The second card is as wide as the room between the first card and the frame's right edge, so one move meets both.
 */
describe("the three-edge example (N5)", () => {
  // Zoom 0.25 with the view at (600, 400): world (x, y) is screen (600 + x/4, 400 + y/4); the threshold is 24 world px.
  const VP = { x: 600, y: 400, zoom: 0.25 };
  function frameWithSection() {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const f = getFrame(doc, frame)!;
    addShape(doc, { frameId: frame, shape: "rect", x: 0, y: 0, width: f.width, height: 400, name: "Section" }, LOCAL);
    const fl = f.left - f.width / 2;
    const ft = f.top - f.height / 2;
    return { doc, frame, f, fl, ft, fr: fl + f.width };
  }

  it("works with cards that start outside the frame: each joins it, snapped", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) =>
        String(url).includes(`/api/items/${FIXTURES.image.id}`) ? new Response(JSON.stringify({ item: FIXTURES.image }), { status: 200 }) : new Response("{}", { status: 404 }),
      ),
    );
    const { doc, frame, fl, ft, fr } = frameWithSection();
    expect(fl).toBe(-1200);
    const c1 = card(doc, -2000, 0, 800, 600, FIXTURES.image.id); // box -2400..-1600, -300..300
    const c2 = card(doc, -2000, 1500, 1600, 500, FIXTURES.image.id); // box -2800..-1200, 1250..1750
    renderHost(doc, VP);
    // Card 1: left edge to fl + 8, top to the section's bottom (ft + 400) + 8.
    press(`canvas-node-${c1}`, 100, 400);
    const d1 = { x: (fl + 8 - -2400) / 4, y: (ft + 400 + 8 - -300) / 4 };
    move(100 + d1.x, 400 + d1.y);
    expect(boxOf(doc, c1)).toMatchObject({ left: fl, top: ft + 400 });
    expect(guides()).toEqual([`x${fl}`, `y${ft + 400}`].sort());
    up(100 + d1.x, 400 + d1.y);
    await waitFor(() => expect(boxOf(doc, c1)).toMatchObject({ type: "layer", parentId: frame, left: fl, top: ft + 400 }));
    // Card 2: left edge 8 px right of card 1's right edge, top 6 px under the section.
    const c1r = fl + 800;
    expect(c1r + 1600).toBe(fr);
    press(`canvas-node-${c2}`, 100, 775);
    const d2 = { x: (c1r + 8 - -2800) / 4, y: (ft + 400 + 6 - 1250) / 4 };
    move(100 + d2.x, 775 + d2.y);
    expect(boxOf(doc, c2)).toMatchObject({ left: c1r, top: ft + 400 });
    expect(guides()).toEqual([`x${c1r}`, `x${fr}`, `y${ft + 400}`].sort());
    up(100 + d2.x, 775 + d2.y);
    await waitFor(() => expect(boxOf(doc, c2)).toMatchObject({ type: "layer", parentId: frame, left: c1r, top: ft + 400 }));
    expect(boxOf(doc, c2).left + boxOf(doc, c2).width).toBe(fr);
  });

  it("works with cards that start inside the frame as layers", () => {
    const { doc, frame, fl, ft, fr } = frameWithSection();
    const media = { root: "store" as const, path: "uploads/a.jpg" };
    const l1 = addLayer(doc, { frameId: frame, itemId: "fx-image", itemKind: "image", media, mediaKind: "image", x: 200, y: 1600, width: 800, height: 600, name: "One" }, LOCAL);
    const l2 = addLayer(doc, { frameId: frame, itemId: "fx-image", itemKind: "image", media, mediaKind: "image", x: 600, y: 1800, width: 1600, height: 500, name: "Two" }, LOCAL);
    renderHost(doc, VP);
    // Layer 1 (frame-local 200, 1600) to local (8, 408): 192 left, 1192 up = 48 and 298 screen px.
    const s1 = { x: 600 + (fl + 600) / 4, y: 400 + (ft + 1900) / 4 };
    press(`maker-node-${l1}`, s1.x, s1.y);
    move(s1.x - 48, s1.y - 298);
    expect(boxOf(doc, l1)).toMatchObject({ left: fl, top: ft + 400 });
    up(s1.x - 48, s1.y - 298);
    // Layer 2 (local 600, 1800) to local (806, 404): 206 right, 1396 up = 51.5 and 349 screen px.
    const s2 = { x: 600 + (fl + 1400) / 4, y: 400 + (ft + 2050) / 4 };
    press(`maker-node-${l2}`, s2.x, s2.y);
    move(s2.x + 51.5, s2.y - 349);
    expect(boxOf(doc, l2)).toMatchObject({ left: fl + 800, top: ft + 400 });
    expect(boxOf(doc, l2).left + boxOf(doc, l2).width).toBe(fr);
    expect(screen.getAllByTestId("maker-guide").length).toBeGreaterThanOrEqual(3);
    up(s2.x + 51.5, s2.y - 349);
    act(() => {});
  });
});
