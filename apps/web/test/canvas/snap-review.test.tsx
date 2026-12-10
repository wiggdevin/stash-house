/** N5 snapping, review fix batch 1: zoom mid-drag, peer edits, size limits, snap changes while held, Escape, IME, guides. */
import { addLayer, addShape, createCanvasDoc, createFrame, getFrame, LOCAL, ops, setBounds } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { snapResize } from "@/maker-canvas/snap";

const SIZE = { width: 1200, height: 800 };
const host = () => screen.getByTestId("canvas-host");
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const tree = (doc: Y.Doc, vp = { x: 600, y: 400, zoom: 1 }, qc = client()) => (
  <QueryClientProvider client={qc}>
    <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={vp} />
  </QueryClientProvider>
);
function renderHost(doc: Y.Doc, vp = { x: 600, y: 400, zoom: 1 }) {
  const qc = client();
  const utils = render(tree(doc, vp, qc));
  host().getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return { ...utils, again: (d: Y.Doc) => utils.rerender(tree(d, vp, qc)) };
}
const card = (doc: Y.Doc, x: number, y: number, w = 200, h = 200, itemId = `item-${x}-${y}`) =>
  ops.placeItem(doc, { itemId, itemKind: "image", x, y, width: w, height: h, cache: { title: itemId } }, LOCAL);
/** A node's edge-based world box. */
const boxOf = (doc: Y.Doc, id: string) => {
  const n = (doc.getMap("artboards").get(id) as { toJSON(): { left: number; top: number; width: number; height: number } }).toJSON();
  return { left: n.left - n.width / 2, top: n.top - n.height / 2, width: n.width, height: n.height };
};
const press = (testId: string, x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: x, clientY: y, pointerId: 1, ...extra });
const move = (x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerMove(host(), { clientX: x, clientY: y, pointerId: 1, ...extra });
const up = (x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerUp(host(), { clientX: x, clientY: y, pointerId: 1, ...extra });
const guides = () => screen.queryAllByTestId("canvas-guide").map((g) => `${g.dataset.axis}${g.dataset.at}`).sort();
const snapButton = () => screen.getByTestId("canvas-tool-snap");
/** Ctrl+wheel about a screen point: this delta doubles the zoom. */
const zoomTwice = (x: number, y: number) => fireEvent.wheel(host(), { clientX: x, clientY: y, deltaY: -100 * Math.LN2, ctrlKey: true });
/** Every guide must sit on a left, centre or right line (x) or top, middle or bottom line (y) of `box`. */
const touches = (gs: string[], box: { left: number; top: number; width: number; height: number }) =>
  gs.every((g) => {
    const at = Number(g.slice(1));
    const lines = g[0] === "x" ? [box.left, box.left + box.width / 2, box.left + box.width] : [box.top, box.top + box.height / 2, box.top + box.height];
    return lines.some((l) => Math.abs(l - at) < 0.01);
  });
/** Two docs kept in step as two browsers are: each local write reaches the other as a remote one. */
function peerPair() {
  const a = createCanvasDoc();
  const b = createCanvasDoc();
  a.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && Y.applyUpdate(b, u, "peer"));
  b.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && Y.applyUpdate(a, u, "peer"));
  return { a, b };
}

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
describe("a zoom mid-drag does not make the move jump (review BLOCK 2)", () => {
  it("snapping off: after zooming to 2x about the pointer, 2 screen px move the card 1 world px", () => {
    const doc = createCanvasDoc();
    const b = card(doc, 0, 0);
    renderHost(doc);
    fireEvent.click(snapButton());
    press(`canvas-node-${b}`, 600, 400);
    move(700, 400);
    const before = boxOf(doc, b).left;
    zoomTwice(700, 400);
    expect(screen.getByTestId("canvas-tool-zoom").textContent).toBe("200%");
    move(702, 400);
    expect(boxOf(doc, b).left - before).toBeCloseTo(1);
    up(702, 400);
    expect(boxOf(doc, b).left - before).toBeCloseTo(1);
  });

  it("snapping on: the same zoom keeps the card under the pointer, and it still snaps after the zoom", () => {
    const doc = createCanvasDoc();
    const a = card(doc, 0, 0); // right edge 100
    const b = card(doc, 500, 0); // box 400..600
    renderHost(doc);
    press(`canvas-node-${b}`, 1100, 400);
    move(900, 400); // b left 200: nothing near
    expect(boxOf(doc, b).left).toBe(200);
    zoomTwice(900, 400);
    move(902, 400);
    expect(boxOf(doc, b).left).toBeCloseTo(201);
    // 99 world px left (198 screen px at 2x): raw left 102, 2 px off a's right edge (the threshold is 3 at 2x).
    move(902 - 198, 400);
    expect(boxOf(doc, b).left).toBe(100);
    expect(guides()).toContain("x100");
    expect(boxOf(doc, a).left).toBe(-100);
    up(902 - 198, 400);
  });

  it("across a frame edge: a layer dragged inside its frame, zoomed, then out of the frame, follows the pointer without a jump", () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Frame" }, LOCAL);
    const fr = getFrame(doc, f)!;
    // An image layer: it may leave its frame (a shape may not), so the drag crosses into the open-canvas move.
    const l = addLayer(doc, { frameId: f, itemId: FIXTURES.image.id, itemKind: "image", media: FIXTURES.image.payload.media, mediaKind: "image", x: fr.width - 300, y: fr.height / 2 - 100, width: 200, height: 200, name: "Layer" }, LOCAL);
    const vp = { x: 600, y: 400, zoom: 0.25 };
    renderHost(doc, vp);
    fireEvent.click(snapButton());
    const start = boxOf(doc, l);
    const sx = vp.x + (start.left + 100) * vp.zoom;
    const sy = vp.y + (start.top + 100) * vp.zoom;
    press(`maker-node-${l}`, sx, sy);
    move(sx + 4, sy); // +16 world at 0.25
    expect(boxOf(doc, l).left - start.left).toBeCloseTo(16);
    zoomTwice(sx + 4, sy); // 0.5
    move(sx + 8, sy); // +8 world at 0.5, still inside the frame
    expect(boxOf(doc, l).left - start.left).toBeCloseTo(24);
    move(sx + 208, sy); // +200 world more: the pointer is past the frame's right edge
    expect(boxOf(doc, l).left - start.left).toBeCloseTo(424);
    fireEvent.pointerCancel(host(), { pointerId: 1 });
  });
});

describe("a peer's edit to the moving selection (review BLOCK 1)", () => {
  it("the peer moves and widens the dragged card: the next move adds to it and no guide misses the card", () => {
    const { a, b: peer } = peerPair();
    card(a, 0, 0); // right edge 100
    const b = card(a, 400, 300);
    renderHost(a);
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    expect(boxOf(a, b).left).toBe(100);
    expect(guides()).toEqual(["x100"]);
    act(() => {
      ops.moveNodes(peer, [b], 50, 0, LOCAL);
      setBounds(peer, b, { width: 240 }, LOCAL);
    });
    const after = boxOf(a, b);
    move(805, 700);
    const now = boxOf(a, b);
    expect(now.left).toBeCloseTo(after.left + 5);
    expect(now.width).toBe(240);
    expect(touches(guides(), now)).toBe(true);
    up(805, 700);
    expect(boxOf(peer, b)).toEqual(boxOf(a, b));
  });

  it("the peer moves another selected card: the guides touch the selection as it is now", () => {
    const { a, b: peer } = peerPair();
    card(a, 0, 0);
    const b = card(a, 400, 300);
    const c = card(a, 700, 300);
    renderHost(a);
    press(`canvas-node-${b}`, 1000, 700);
    up(1000, 700);
    press(`canvas-node-${c}`, 1300, 700, { shiftKey: true });
    up(1300, 700);
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    expect(guides()).toEqual(["x100"]);
    act(() => ops.moveNodes(peer, [c], -370, 0, LOCAL));
    move(805, 700);
    const bb = boxOf(a, b);
    const cb = boxOf(a, c);
    const left = Math.min(bb.left, cb.left);
    const right = Math.max(bb.left + bb.width, cb.left + cb.width);
    expect(touches(guides(), { left, top: bb.top, width: right - left, height: bb.height })).toBe(true);
    up(805, 700);
  });

  it("the peer deletes the dragged card: the guides go and the drag goes on without it", () => {
    const { a, b: peer } = peerPair();
    card(a, 0, 0);
    const b = card(a, 400, 300);
    renderHost(a);
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    expect(guides()).toEqual(["x100"]);
    act(() => ops.deleteNodes(peer, [b], LOCAL));
    move(805, 700);
    expect(guides()).toEqual([]);
    up(805, 700);
    expect(a.getMap("artboards").has(b)).toBe(false);
  });
});

describe("a snap the size limits cannot reach is dropped (review BLOCK 4)", () => {
  it("a frame just under the largest edge: the east edge stays at the raw resize, the west edge does not move, no guide", () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Frame" }, LOCAL);
    setBounds(doc, f, { width: 8180 }, LOCAL); // -4090..4090
    card(doc, 4204, 1200); // left edge 4104
    renderHost(doc, { x: 600, y: 400, zoom: 0.1 });
    press(`maker-frame-${f}`, 600, 400);
    up(600, 400);
    press(`maker-resize-${f}-e`, 1009, 400);
    move(1010, 400); // +10 world: width 8190 (legal); the line at 4104 needs 8194
    const b = boxOf(doc, f);
    expect(b.left).toBeCloseTo(-4090);
    expect(b.left + b.width).toBeCloseTo(4100);
    expect(guides()).toEqual([]);
    up(1010, 400);
  });

  it("pure: a line past the largest edge keeps the raw resize", () => {
    const r = snapResize({ left: 0, top: 0, width: 8180, height: 100 }, "e", 10, 0, [{ left: 8194, top: 0, width: 100, height: 100 }], 1, false, 8192);
    expect(r.box.width).toBe(8190);
    expect(r.guides).toEqual([]);
  });

  it("pure: a line under the smallest edge keeps the raw resize", () => {
    // Raw width 17 (right edge 17); the line at 13 is 4 px away but would need width 13 < 16.
    const r = snapResize({ left: 0, top: 500, width: 100, height: 100 }, "e", -83, 0, [{ left: -87, top: 0, width: 100, height: 100 }], 1);
    expect(r.box.width).toBe(17);
    expect(r.guides).toEqual([]);
  });
});

describe("an aspect-locked corner snaps its other edge too (review BLOCK 3)", () => {
  it("south-east, width drives: the bottom edge 4 px from a line snaps to it at the same ratio", () => {
    const r = snapResize({ left: 0, top: 0, width: 200, height: 100 }, "se", 100, 0, [{ left: 500, top: 154, width: 100, height: 100 }], 1, true);
    expect(r.box).toEqual({ left: 0, top: 0, width: 308, height: 154 });
    expect(r.guides.map((g) => `${g.axis}${g.at}`)).toEqual(["y154"]);
  });

  it("north-west, width drives: the top edge snaps, the south-east corner stays", () => {
    const r = snapResize({ left: 0, top: 0, width: 200, height: 100 }, "nw", -100, 0, [{ left: -600, top: -154, width: 100, height: 100 }], 1, true);
    expect(r.box.left).toBeCloseTo(-108);
    expect(r.box.top).toBeCloseTo(-54);
    expect(r.box.left + r.box.width).toBeCloseTo(200);
    expect(r.box.top + r.box.height).toBeCloseTo(100);
    expect(r.guides.map((g) => `${g.axis}${g.at}`)).toEqual(["y-54"]);
  });

  it("south-east, height drives: the right edge snaps", () => {
    const r = snapResize({ left: 0, top: 0, width: 200, height: 100 }, "se", 0, 50, [{ left: 304, top: 500, width: 100, height: 100 }], 1, true);
    expect(r.box).toEqual({ left: 0, top: 0, width: 304, height: 152 });
    expect(r.guides.map((g) => `${g.axis}${g.at}`)).toEqual(["x304"]);
  });
});

describe("snapping changed while a drag is held (review BLOCK 5)", () => {
  const snapped = () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 400, 300);
    renderHost(doc);
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700); // raw left 104, snapped to 100
    expect(boxOf(doc, b).left).toBe(100);
    expect(guides()).toEqual(["x100"]);
    return { doc, b };
  };

  it("the toolbar toggle turns it off at once: the guide goes and the card goes to its raw place", () => {
    const { doc, b } = snapped();
    fireEvent.click(snapButton());
    expect(guides()).toEqual([]);
    expect(boxOf(doc, b).left).toBe(104);
    fireEvent.click(snapButton());
    expect(guides()).toEqual(["x100"]);
    expect(boxOf(doc, b).left).toBe(100);
    up(804, 700);
  });

  it("S on the canvas turns it off at once", () => {
    const { doc, b } = snapped();
    fireEvent.keyDown(host(), { key: "s" });
    expect(snapButton().getAttribute("aria-pressed")).toBe("false");
    expect(guides()).toEqual([]);
    expect(boxOf(doc, b).left).toBe(104);
    up(804, 700);
    expect(boxOf(doc, b).left).toBe(104);
  });

  it("Alt pressed and let go with the pointer still: off, then on again", () => {
    const { doc, b } = snapped();
    fireEvent.keyDown(window, { key: "Alt", altKey: true });
    expect(guides()).toEqual([]);
    expect(boxOf(doc, b).left).toBe(104);
    fireEvent.keyUp(window, { key: "Alt" });
    expect(guides()).toEqual(["x100"]);
    expect(boxOf(doc, b).left).toBe(100);
    up(804, 700);
  });

  it("Alt on a still pointer move and on the release: the card lands at its raw place", () => {
    const { doc, b } = snapped();
    move(804, 700, { altKey: true });
    expect(guides()).toEqual([]);
    up(804, 700, { altKey: true });
    expect(boxOf(doc, b).left).toBe(104);
  });

  it("window blur drops the guides", () => {
    snapped();
    fireEvent(window, new Event("blur"));
    expect(guides()).toEqual([]);
    up(804, 700);
  });

  it("the release drops the guides before the moved card's item is read", async () => {
    let resume = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) => {
        if (String(url).includes(`/api/items/${FIXTURES.image.id}`)) {
          await new Promise<void>((r) => (resume = r));
          return Response.json({ item: FIXTURES.image });
        }
        return new Response("{}", { status: 404 });
      }),
    );
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Frame" }, LOCAL);
    addShape(doc, { frameId: f, shape: "rect", x: 0, y: 0, width: 2400, height: 400, name: "Shape" }, LOCAL);
    const b = card(doc, -2000, 0, 800, 600, FIXTURES.image.id);
    renderHost(doc, { x: 600, y: 400, zoom: 0.25 });
    press(`canvas-node-${b}`, 100, 400);
    move(402, 277);
    expect(screen.queryAllByTestId("maker-guide").length + guides().length).toBeGreaterThan(0);
    up(402, 277);
    expect(screen.queryAllByTestId("maker-guide").length + guides().length).toBe(0);
    resume();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  });

  it("guard: a click (no move) with S and Alt pressed meanwhile writes nothing", () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 104, 0); // left 4: 4 px from a's right edge, so a re-snap would move it
    renderHost(doc);
    let writes = 0;
    doc.on("afterTransaction", () => writes++);
    press(`canvas-node-${b}`, 704, 400);
    fireEvent.keyDown(host(), { key: "s" });
    fireEvent.keyDown(window, { key: "Alt", altKey: true });
    fireEvent.keyUp(window, { key: "Alt" });
    up(704, 400);
    expect(writes).toBe(0);
    expect(boxOf(doc, b).left).toBe(4);
  });
});

describe("Escape on a doc that went before the swap reached the host (review BLOCK 6)", () => {
  it("ends the move and clears its chrome without a write to either doc", () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 400, 300);
    const { again } = renderHost(doc);
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    expect(boxOf(doc, b).left).toBe(100);
    let oldWrites = 0;
    doc.destroy();
    doc.on("afterTransaction", () => oldWrites++);
    fireEvent.keyDown(host(), { key: "Escape" });
    expect(oldWrites).toBe(0);
    expect(boxOf(doc, b).left).toBe(100);
    expect(guides()).toEqual([]);
    const fresh = createCanvasDoc();
    let freshWrites = 0;
    fresh.on("afterTransaction", () => freshWrites++);
    again(fresh);
    move(805, 700);
    up(805, 700);
    expect(freshWrites).toBe(0);
    expect(oldWrites).toBe(0);
  });
});

describe("S during IME composition does nothing (review BLOCK 7)", () => {
  it("on the canvas and on the page body, by isComposing and by keyCode 229", () => {
    renderHost(createCanvasDoc());
    expect(snapButton().getAttribute("aria-pressed")).toBe("true");
    for (const [target, init] of [
      [host(), { isComposing: true }],
      [host(), { keyCode: 229 }],
      [document.body, { isComposing: true }],
      [document.body, { keyCode: 229 }],
    ] as const) {
      fireEvent.keyDown(target, { key: "s", ...init });
      expect(snapButton().getAttribute("aria-pressed")).toBe("true");
    }
    fireEvent.keyDown(host(), { key: "s" });
    expect(snapButton().getAttribute("aria-pressed")).toBe("false");
  });
});

describe("a held snap does not re-render the host (review WARN 1)", () => {
  it("pointer jitter that keeps the same snap commits nothing", () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 400, 300);
    let commits = 0;
    render(
      <QueryClientProvider client={client()}>
        <Profiler id="host" onRender={() => commits++}>
          <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 600, y: 400, zoom: 1 }} />
        </Profiler>
      </QueryClientProvider>,
    );
    host().getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    expect(guides()).toEqual(["x100"]);
    commits = 0;
    for (let i = 0; i < 10; i++) move(804 + (i % 2) * 0.5, 700);
    // React may render once more before it bails out on an unchanged state; not once per move.
    expect(commits).toBeLessThanOrEqual(1);
    expect(guides()).toEqual(["x100"]);
    up(804, 700);
  });
});

describe("the toggle shows off at a glance (review NIT 1)", () => {
  it("off strikes the magnet through; the name and pressed state stay", () => {
    renderHost(createCanvasDoc());
    expect(screen.queryByTestId("canvas-snap-off-mark")).toBeNull();
    fireEvent.click(snapButton());
    expect(screen.getByTestId("canvas-snap-off-mark")).toBeTruthy();
    expect(snapButton().getAttribute("aria-pressed")).toBe("false");
    expect(snapButton().getAttribute("aria-label")).toMatch(/^Snapping off/);
  });
});
