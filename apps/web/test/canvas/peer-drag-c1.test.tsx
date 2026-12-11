/**
 * Canvas audit B03: a drag must keep geometry a peer wrote while it was held. A resize, a group resize and a lone frame
 * layer's move write whole boxes from the press; when a peer moves or resizes what they drag, the gesture ends where it
 * last wrote, and further pointer motion writes nothing until a fresh press.
 */
import { addCard, addLayer, createCanvasDoc, createFrame, getFrame, LOCAL, ops, setCardFields } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";

const SIZE = { width: 1200, height: 800 };
const host = () => screen.getByTestId("canvas-host");
function renderHost(doc: Y.Doc, vp = { x: 600, y: 400, zoom: 1 }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={vp} />
    </QueryClientProvider>,
  );
  host().getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
}
const card = (doc: Y.Doc, x: number, y: number) =>
  ops.placeItem(doc, { itemId: `item-${x}-${y}`, itemKind: "image", x, y, width: 200, height: 200, cache: { title: "card" } }, LOCAL);
const boxOf = (doc: Y.Doc, id: string) => {
  const n = (doc.getMap("artboards").get(id) as { toJSON(): { left: number; top: number; width: number; height: number } }).toJSON();
  return { left: n.left - n.width / 2, top: n.top - n.height / 2, width: n.width, height: n.height };
};
const press = (testId: string, x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: x, clientY: y, pointerId: 1, ...extra });
const move = (x: number, y: number) => fireEvent.pointerMove(host(), { clientX: x, clientY: y, pointerId: 1 });
const up = (x: number, y: number) => fireEvent.pointerUp(host(), { clientX: x, clientY: y, pointerId: 1 });

/** Two docs kept in step as two browsers are: each local write reaches the other as a remote (non-local) one. */
function peerPair() {
  const a = createCanvasDoc();
  const b = createCanvasDoc();
  a.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && Y.applyUpdate(b, u, "peer"));
  b.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && Y.applyUpdate(a, u, "peer"));
  return { a, b };
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

describe("B03 a peer's move or resize during a held drag stays", () => {
  it("resize: the peer's move of the card stays", () => {
    const { a: A, b: B } = peerPair();
    const c = card(A, 0, 0); // box -100..100, screen 500..700
    renderHost(A);
    press(`canvas-node-${c}`, 600, 500);
    up(600, 500);
    press(`canvas-node-resize-${c}`, 700, 600);
    move(720, 600);
    expect(boxOf(A, c)).toEqual({ left: -100, top: -100, width: 220, height: 200 });
    act(() => ops.moveNodes(B, [c], 100, 0, LOCAL));
    expect(boxOf(A, c).left).toBe(0);
    move(730, 600);
    up(730, 600);
    expect(boxOf(A, c)).toEqual({ left: 0, top: -100, width: 220, height: 200 });
    expect(boxOf(B, c)).toEqual(boxOf(A, c));
  });

  it("group resize: the peer's move of a member stays", () => {
    const { a: A, b: B } = peerPair();
    const c = card(A, 0, 0); // box -100..100
    const d = card(A, 300, 0); // box 200..400
    renderHost(A);
    press(`canvas-node-${c}`, 600, 400);
    up(600, 400);
    press(`canvas-node-${d}`, 900, 400, { shiftKey: true });
    up(900, 400);
    press("canvas-group-resize", 1000, 500);
    move(1010, 500);
    const before = boxOf(A, c);
    act(() => ops.moveNodes(B, [c], 0, 150, LOCAL));
    expect(boxOf(A, c).top).toBe(before.top + 150);
    move(1050, 500);
    up(1050, 500);
    expect(boxOf(A, c).top).toBe(before.top + 150);
    expect(boxOf(B, c)).toEqual(boxOf(A, c));
  });

  it("a lone layer moving in its frame: the peer's move of the layer stays", () => {
    const { a: A, b: B } = peerPair();
    const frame = createFrame(A, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const f = getFrame(A, frame)!;
    const fl = f.left - f.width / 2;
    const ft = f.top - f.height / 2;
    const media = { root: "store" as const, path: "uploads/a.jpg" };
    const l = addLayer(A, { frameId: frame, itemId: "fx-image", itemKind: "image", media, mediaKind: "image", x: 200, y: 400, width: 800, height: 600, name: "One" }, LOCAL);
    // Zoom 0.25 with the view at (600, 400): world (x, y) is screen (600 + x/4, 400 + y/4).
    renderHost(A, { x: 600, y: 400, zoom: 0.25 });
    const s = { x: 600 + (fl + 600) / 4, y: 400 + (ft + 700) / 4 };
    press(`maker-node-${l}`, s.x, s.y);
    move(s.x + 30, s.y);
    const moved = boxOf(A, l);
    act(() => ops.moveNodes(B, [l], 0, 200, LOCAL));
    expect(boxOf(A, l).top).toBe(moved.top + 200);
    move(s.x + 60, s.y);
    up(s.x + 60, s.y);
    expect(boxOf(A, l).top).toBe(moved.top + 200);
    expect(boxOf(B, l)).toEqual(boxOf(A, l));
  });

  it("resize: Alt after the peer's move, with the pointer still, writes nothing", () => {
    const { a: A, b: B } = peerPair();
    const c = card(A, 0, 0);
    renderHost(A);
    press(`canvas-node-${c}`, 600, 500);
    up(600, 500);
    press(`canvas-node-resize-${c}`, 700, 600);
    move(720, 600);
    act(() => ops.moveNodes(B, [c], 100, 0, LOCAL));
    fireEvent.keyDown(window, { key: "Alt" });
    fireEvent.keyUp(window, { key: "Alt" });
    up(720, 600);
    expect(boxOf(A, c)).toEqual({ left: 0, top: -100, width: 220, height: 200 });
  });

  it("a note card's resize: the peer's move stays", () => {
    const { a: A, b: B } = peerPair();
    const c = addCard(A, { cardKind: "note", title: "Plan", x: 0, y: 0 }, LOCAL); // box -140..140, -100..100
    renderHost(A);
    press(`canvas-card-${c}`, 600, 400);
    up(600, 400);
    press(`canvas-card-resize-${c}`, 740, 500);
    move(760, 500);
    expect(boxOf(A, c)).toEqual({ left: -140, top: -100, width: 300, height: 200 });
    act(() => ops.moveNodes(B, [c], 100, 0, LOCAL));
    move(780, 500);
    up(780, 500);
    expect(boxOf(A, c)).toEqual({ left: -40, top: -100, width: 300, height: 200 });
    expect(boxOf(B, c)).toEqual(boxOf(A, c));
  });

  it("a peer's edit that leaves the box alone does not stop the resize", () => {
    const { a: A, b: B } = peerPair();
    const c = addCard(A, { cardKind: "note", title: "Plan", x: 0, y: 0 }, LOCAL);
    renderHost(A);
    press(`canvas-card-${c}`, 600, 400);
    up(600, 400);
    press(`canvas-card-resize-${c}`, 740, 500);
    move(760, 500);
    act(() => void setCardFields(B, c, { title: "Plan B" }, LOCAL));
    move(780, 500);
    up(780, 500);
    expect(boxOf(A, c)).toEqual({ left: -140, top: -100, width: 320, height: 200 });
  });
});

describe("B03 a resize gone stale says so (review WARN)", () => {
  const STALE = "Resize: someone else moved or resized this. Release and try again.";

  it("a resize shows one notice when a peer moves the card, and it stays while the pointer moves", () => {
    const { a: A, b: B } = peerPair();
    const c = card(A, 0, 0);
    renderHost(A);
    press(`canvas-node-${c}`, 600, 500);
    up(600, 500);
    press(`canvas-node-resize-${c}`, 700, 600);
    move(720, 600);
    expect(screen.queryByTestId("canvas-error")).toBeNull();
    act(() => ops.moveNodes(B, [c], 100, 0, LOCAL));
    expect(screen.getByTestId("canvas-error").textContent).toBe(STALE);
    move(730, 600);
    expect(screen.getByTestId("canvas-error").textContent).toBe(STALE);
    up(730, 600);
  });

  it("a group resize shows the notice when a peer moves a member", () => {
    const { a: A, b: B } = peerPair();
    const c = card(A, 0, 0);
    const d = card(A, 300, 0);
    renderHost(A);
    press(`canvas-node-${c}`, 600, 400);
    up(600, 400);
    press(`canvas-node-${d}`, 900, 400, { shiftKey: true });
    up(900, 400);
    press("canvas-group-resize", 1000, 500);
    move(1010, 500);
    act(() => ops.moveNodes(B, [d], 0, 50, LOCAL));
    expect(screen.getByTestId("canvas-error").textContent).toBe(STALE);
    up(1010, 500);
  });

  it("a peer's edit of another field does not show it", () => {
    const { a: A, b: B } = peerPair();
    const c = card(A, 0, 0);
    renderHost(A);
    press(`canvas-node-${c}`, 600, 500);
    up(600, 500);
    press(`canvas-node-resize-${c}`, 700, 600);
    move(720, 600);
    act(() => B.getMap("artboards").get(c) && (B.getMap("artboards").get(c) as Y.Map<unknown>).set("name", "Renamed"));
    move(730, 600);
    expect(screen.queryByTestId("canvas-error")).toBeNull();
    up(730, 600);
  });
});
