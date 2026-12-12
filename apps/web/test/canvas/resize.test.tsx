/** Canvas audit #4: corner and edge handles, Shift for aspect lock, and group resize (maths and host). */
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { boundsOf, groupLocksRatio, HANDLES, isMediaNode, MIN_EDGE, resizeBox, resizeGroup, scaleInto } from "@/canvas/resize";

const B = { x: 0, y: 0, w: 200, h: 100 };

describe("resizeBox", () => {
  it("keeps the opposite corner or side still", () => {
    expect(resizeBox(B, "se", 50, 30)).toEqual({ x: 0, y: 0, w: 250, h: 130 });
    expect(resizeBox(B, "nw", 50, 30)).toEqual({ x: 50, y: 30, w: 150, h: 70 });
    expect(resizeBox(B, "ne", 20, -10)).toEqual({ x: 0, y: -10, w: 220, h: 110 });
    expect(resizeBox(B, "sw", -20, 10)).toEqual({ x: -20, y: 0, w: 220, h: 110 });
    // Edges change one axis only and ignore the other delta.
    expect(resizeBox(B, "e", 40, 999)).toEqual({ x: 0, y: 0, w: 240, h: 100 });
    expect(resizeBox(B, "w", 40, 999)).toEqual({ x: 40, y: 0, w: 160, h: 100 });
    expect(resizeBox(B, "n", 999, -20)).toEqual({ x: 0, y: -20, w: 200, h: 120 });
    expect(resizeBox(B, "s", 999, 20)).toEqual({ x: 0, y: 0, w: 200, h: 120 });
  });

  it("never goes below the smallest edge, and does not flip", () => {
    expect(resizeBox(B, "se", -500, -500)).toEqual({ x: 0, y: 0, w: MIN_EDGE, h: MIN_EDGE });
    expect(resizeBox(B, "nw", 500, 500)).toEqual({ x: 200 - MIN_EDGE, y: 100 - MIN_EDGE, w: MIN_EDGE, h: MIN_EDGE });
  });

  it("locks the start aspect ratio with Shift", () => {
    // The corner follows the axis that moved more (here x: +50% vs +10%).
    expect(resizeBox(B, "se", 100, 10, { lock: true })).toEqual({ x: 0, y: 0, w: 300, h: 150 });
    expect(resizeBox(B, "se", 10, 100, { lock: true })).toEqual({ x: 0, y: 0, w: 400, h: 200 });
    // A west corner keeps the east side; a north corner keeps the bottom.
    expect(resizeBox(B, "nw", -100, 0, { lock: true })).toEqual({ x: -100, y: -50, w: 300, h: 150 });
    // An edge drives the other axis about the centre.
    expect(resizeBox(B, "e", 200, 0, { lock: true })).toEqual({ x: 0, y: -50, w: 400, h: 200 });
    expect(resizeBox(B, "s", 0, 100, { lock: true })).toEqual({ x: -100, y: 0, w: 400, h: 200 });
    // Shrinking stops at the smallest edge with the ratio kept.
    const tiny = resizeBox(B, "se", -1000, 0, { lock: true });
    expect(tiny.h).toBe(MIN_EDGE);
    expect(tiny.w / tiny.h).toBeCloseTo(2);
  });

  it("scales members inside group bounds about the anchored side", () => {
    const a = { x: 0, y: 0, w: 100, h: 100 };
    const b = { x: 200, y: 100, w: 100, h: 50 };
    const from = boundsOf([a, b])!;
    expect(from).toEqual({ x: 0, y: 0, w: 300, h: 150 });
    const to = resizeBox(from, "se", 300, 150); // double both ways
    expect(scaleInto(from, to, a)).toEqual({ x: 0, y: 0, w: 200, h: 200 });
    expect(scaleInto(from, to, b)).toEqual({ x: 400, y: 200, w: 200, h: 100 });
    const left = resizeBox(from, "w", -300, 0); // double from the west edge: the east side stays
    expect(scaleInto(from, left, b)).toEqual({ x: 100, y: 100, w: 200, h: 50 });
  });
});

describe("resizeGroup (review 1z W11)", () => {
  const thin = { x: 0, y: 0, w: 20, h: 100 };
  const wide = { x: 100, y: 0, w: 200, h: 100 };
  const sameScale = (out: { w: number; h: number }[], ins: { w: number; h: number }[]) => {
    const sx = out[0]!.w / ins[0]!.w;
    const sy = out[0]!.h / ins[0]!.h;
    out.forEach((b, i) => {
      expect(b.w / ins[i]!.w).toBeCloseTo(sx);
      expect(b.h / ins[i]!.h).toBeCloseTo(sy);
    });
  };
  it("stops at the scale where the smallest member reaches the smallest edge, so no member distorts", () => {
    for (const handle of ["se", "nw", "e", "w"] as const) {
      const out = resizeGroup([thin, wide], handle, handle.includes("w") ? 5000 : -5000, handle.includes("n") ? 5000 : -5000);
      for (const b of out) {
        expect(b.w).toBeGreaterThanOrEqual(MIN_EDGE - 1e-9);
        expect(b.h).toBeGreaterThanOrEqual(MIN_EDGE - 1e-9);
      }
      expect(out[0]!.w).toBeCloseTo(MIN_EDGE); // the thin one sets the floor
      sameScale(out, [thin, wide]);
    }
  });
  it("keeps the floor with Shift too, and leaves normal resizes alone", () => {
    const locked = resizeGroup([thin, wide], "se", -5000, -5000, { lock: true });
    expect(locked[0]!.w).toBeCloseTo(MIN_EDGE);
    sameScale(locked, [thin, wide]);
    const from = boundsOf([thin, wide])!;
    expect(locked[1]!.w / locked[1]!.h).toBeCloseTo(2);
    const grown = resizeGroup([thin, wide], "se", 300, 100);
    const to = resizeBox(from, "se", 300, 100);
    expect(grown).toEqual([scaleInto(from, to, thin), scaleInto(from, to, wide)]);
  });
});

describe("groupLocksRatio (design/1d WARN 12)", () => {
  it("corners on media-only groups lock unless Shift; edges and mixed groups lock only with Shift", () => {
    expect(groupLocksRatio("se", true, false)).toBe(true);
    expect(groupLocksRatio("se", true, true)).toBe(false);
    expect(groupLocksRatio("e", true, false)).toBe(false);
    expect(groupLocksRatio("nw", false, false)).toBe(false);
    expect(groupLocksRatio("nw", false, true)).toBe(true);
    expect(isMediaNode({ type: "item", itemKind: "design-kit", part: "assets[2]" })).toBe(true);
    expect(isMediaNode({ type: "item", itemKind: "design-kit", part: "palette" })).toBe(false);
    expect(isMediaNode({ type: "frame" })).toBe(false);
  });
});

describe("CanvasHost resize", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete window.stash;
  });
  const setup = () => {
    const doc = createCanvasDoc();
    const place = (x: number, y: number, w: number, h: number) =>
      ops.placeItem(doc, { itemId: `i-${x}-${y}`, itemKind: "image", x, y, width: w, height: h, cache: { title: `At ${x}` } }, LOCAL);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = () =>
      render(
        <QueryClientProvider client={client}>
          <CanvasHost canvasId="t" doc={doc} viewportSize={{ width: 1000, height: 800 }} initialViewport={{ x: 500, y: 400, zoom: 1 }} />
        </QueryClientProvider>,
      );
    const box = (id: string) => {
      const n = ops.listItemNodes(doc).find((x) => x.id === id)!;
      return [n.left - n.width / 2, n.top - n.height / 2, n.width, n.height] as const;
    };
    return { doc, place, view, box };
  };
  const drag = (handle: HTMLElement, from: [number, number], to: [number, number], init: { shiftKey?: boolean } = {}) => {
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(handle, { button: 0, clientX: from[0], clientY: from[1], pointerId: 7 });
    fireEvent.pointerMove(host, { clientX: to[0], clientY: to[1], pointerId: 7, ...init });
    fireEvent.pointerUp(host, { clientX: to[0], clientY: to[1], pointerId: 7, ...init });
  };

  it("resizes from the focused SE handle with arrows and Shift, one undo per press", () => {
    const { place, view, box } = setup();
    const id = place(0, 0, 300, 200);
    view();
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    const handle = screen.getByTestId(`canvas-node-resize-${id}`);
    handle.focus();
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(box(id)).toEqual([-150, -100, 310, 200]);
    fireEvent.keyDown(handle, { key: "ArrowDown", shiftKey: true });
    expect(box(id)).toEqual([-150, -100, 310, 250]);
    fireEvent.keyDown(handle, { key: "z", metaKey: true });
    expect(box(id)).toEqual([-150, -100, 310, 200]);
  });

  it("uses the final pointerup coordinates even when Alt stays held", () => {
    const { place, view, box } = setup();
    const id = place(0, 0, 300, 200);
    view();
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    const handle = screen.getByTestId(`canvas-node-resize-${id}`);
    fireEvent.pointerDown(handle, { button: 0, pointerId: 2, clientX: 650, clientY: 500 });
    fireEvent.pointerMove(host, { pointerId: 2, clientX: 680, clientY: 500, altKey: true });
    fireEvent.pointerUp(host, { pointerId: 2, clientX: 760, clientY: 500, altKey: true });
    expect(box(id)[2]).toBe(410);
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(box(id)[2]).toBe(300);
  });

  it("shows eight handles on a selected node and resizes from a corner, an edge and with Shift", () => {
    const { place, view, box } = setup();
    const id = place(0, 0, 200, 100);
    view();
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    expect(screen.getByTestId(`canvas-node-resize-${id}`).dataset.handle).toBe("se");
    for (const h of HANDLES.filter((x) => x !== "se")) expect(screen.getByTestId(`canvas-node-resize-${id}-${h}`)).toBeTruthy();

    drag(screen.getByTestId(`canvas-node-resize-${id}-nw`), [400, 350], [380, 340]);
    expect(box(id)).toEqual([-120, -60, 220, 110]);
    drag(screen.getByTestId(`canvas-node-resize-${id}-e`), [600, 400], [640, 450]);
    expect(box(id)).toEqual([-120, -60, 260, 110]);
    drag(screen.getByTestId(`canvas-node-resize-${id}`), [640, 450], [900, 460], { shiftKey: true });
    const [, , w, h] = box(id);
    expect(w / h).toBeCloseTo(260 / 110);
    expect(w).toBe(520);
    // Each drag was one undo step.
    const host = screen.getByTestId("canvas-host");
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(box(id)).toEqual([-120, -60, 260, 110]);
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(box(id)).toEqual([-100, -50, 200, 100]);
  });

  it("resizes a multi-selection as one group box, in one undo step", () => {
    const { place, view, box } = setup();
    const a = place(50, 50, 100, 100); // box 0..100
    const b = place(250, 125, 100, 50); // box 200..300, 100..150
    view();
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 550, clientY: 450, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${b}`), { button: 0, shiftKey: true, clientX: 750, clientY: 525, pointerId: 2 });
    fireEvent.pointerUp(host, { pointerId: 2 });
    // One box for the group; the nodes' own handles step aside.
    const g = screen.getByTestId("canvas-group-bounds");
    expect([g.style.left, g.style.top, g.style.width, g.style.height]).toEqual(["0px", "0px", "300px", "150px"]);
    expect(screen.queryByTestId(`canvas-node-resize-${a}`)).toBeNull();

    // Drag the group's south-east corner by (+300, +150) in two moves: both members double, from the top-left.
    fireEvent.pointerDown(screen.getByTestId("canvas-group-resize"), { button: 0, clientX: 800, clientY: 550, pointerId: 3 });
    fireEvent.pointerMove(host, { clientX: 950, clientY: 620, pointerId: 3 });
    fireEvent.pointerMove(host, { clientX: 1100, clientY: 700, pointerId: 3 });
    fireEvent.pointerUp(host, { pointerId: 3 });
    expect(box(a)).toEqual([0, 0, 200, 200]);
    expect(box(b)).toEqual([400, 200, 200, 100]);

    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(box(a)).toEqual([0, 0, 100, 100]);
    expect(box(b)).toEqual([200, 100, 100, 50]);
  });

  it("a hard group shrink keeps every member at or above the smallest edge, at one shared scale (W11)", () => {
    const { place, view, box } = setup();
    const a = place(10, 50, 20, 100); // box 0..20
    const b = place(200, 50, 200, 100); // box 100..300
    view();
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 510, clientY: 450, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${b}`), { button: 0, shiftKey: true, clientX: 700, clientY: 450, pointerId: 2 });
    fireEvent.pointerUp(host, { pointerId: 2 });
    fireEvent.pointerDown(screen.getByTestId("canvas-group-resize"), { button: 0, clientX: 800, clientY: 500, pointerId: 3 });
    fireEvent.pointerMove(host, { clientX: -4000, clientY: -4000, pointerId: 3 });
    fireEvent.pointerUp(host, { pointerId: 3 });
    const [, , aw, ah] = box(a);
    const [, , bw, bh] = box(b);
    expect(aw).toBeCloseTo(MIN_EDGE);
    expect(bw / aw).toBeCloseTo(10); // 200 : 20 kept
    expect(bh / ah).toBeCloseTo(1);
    expect(ah).toBeGreaterThanOrEqual(MIN_EDGE);
  });

  it("a corner drag on a group of media keeps its ratio by default; Shift frees it; other groups stay free (design/1d WARN 12)", () => {
    const { doc, place, view, box } = setup();
    const a = place(50, 50, 100, 100); // image, box 0..100
    const b = place(250, 125, 100, 50); // image, box 200..300, 100..150
    const k = ops.placeItem(doc, { itemId: "kit", itemKind: "design-kit", x: 50, y: 400, width: 100, height: 100, cache: { title: "Kit" } }, LOCAL);
    view();
    const host = screen.getByTestId("canvas-host");
    const select = (ids: string[]) =>
      ids.forEach((id, i) => {
        const [x, y, w, h] = box(id);
        fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, shiftKey: i > 0, clientX: 500 + x + w / 2, clientY: 400 + y + h / 2, pointerId: 10 + i });
        fireEvent.pointerUp(host, { pointerId: 10 + i });
      });
    select([a, b]);
    // Only sideways on the south-east corner: the height follows, so the square image stays square.
    drag(screen.getByTestId("canvas-group-resize"), [800, 550], [1100, 550]);
    expect(box(a)).toEqual([0, 0, 200, 200]);
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(box(a)).toEqual([0, 0, 100, 100]);
    // Shift frees the ratio.
    drag(screen.getByTestId("canvas-group-resize"), [800, 550], [1100, 550], { shiftKey: true });
    expect(box(a)).toEqual([0, 0, 200, 100]);
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    // A group with a non-media member keeps the old rule: free without Shift.
    select([a, k]);
    const g = screen.getByTestId("canvas-group-bounds").style;
    const px = (v: string) => Number.parseFloat(v);
    const corner: [number, number] = [500 + px(g.left) + px(g.width), 400 + px(g.top) + px(g.height)];
    drag(screen.getByTestId("canvas-group-resize"), corner, [corner[0] + 100, corner[1]]);
    expect(box(a)[2]).toBeCloseTo(200);
    expect(box(a)[3]).toBeCloseTo(100);
  });

  it("a gesture belongs to its pointer: other pointers neither steer nor end it, lost capture ends it in one undo step (W13)", () => {
    const { place, view, box } = setup();
    const id = place(0, 0, 200, 100); // box -100..100, -50..50; screen 400..600, 350..450
    const other = place(300, 0, 100, 100);
    view();
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    const start = box(id);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-resize-${id}`), { button: 0, clientX: 600, clientY: 450, pointerId: 7 });
    // A second pointer: its moves and its release are ignored, and it cannot start a gesture of its own.
    fireEvent.pointerMove(host, { clientX: 900, clientY: 900, pointerId: 8 });
    expect(box(id)).toEqual(start);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${other}`), { button: 0, clientX: 800, clientY: 400, pointerId: 8 });
    fireEvent.pointerMove(host, { clientX: 850, clientY: 400, pointerId: 8 });
    expect(box(other)).toEqual([250, -50, 100, 100]);
    fireEvent.pointerUp(host, { pointerId: 8 });
    // Capture moving off a node onto the host (touch starts with implicit capture on the node) bubbles a
    // lostpointercapture from the node: that is not the end of the gesture.
    fireEvent.lostPointerCapture(screen.getByTestId(`canvas-node-${id}`), { pointerId: 7 });
    // The owner still steers.
    fireEvent.pointerMove(host, { clientX: 640, clientY: 450, pointerId: 7 });
    expect(box(id)).toEqual([-100, -50, 240, 100]);
    // Capture lost (no pointerup): the gesture ends; later moves of that pointer do nothing.
    fireEvent.lostPointerCapture(host, { pointerId: 7 });
    fireEvent.pointerMove(host, { clientX: 700, clientY: 450, pointerId: 7 });
    expect(box(id)).toEqual([-100, -50, 240, 100]);
    // The undo bracket closed: one undo reverts the gesture, and a later edit is its own step.
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(box(id)).toEqual(start);
    drag(screen.getByTestId(`canvas-node-resize-${id}`), [600, 450], [620, 450]);
    expect(box(id)).toEqual([-100, -50, 220, 100]);
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(box(id)).toEqual(start);
  });
});
