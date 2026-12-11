/**
 * W2-4a fix batch 1, W1: focusNodes on one native frame layer (a Layers row, a panel's shot chip) fits it clear of its
 * parent frame's Inspector, as it already did for a frame: docked at 1440, the bottom sheet at 390.
 */
import { addText, createCanvasDoc, createFrame, getFrame, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasAgentLayerProps } from "@/agent-ui/CanvasAgentLayer";
import { CanvasHost } from "@/canvas/CanvasHost";

const seams: { current: CanvasAgentLayerProps | null } = { current: null };
vi.mock("@/agent-ui/CanvasAgentLayer", () => ({
  CanvasAgentLayer: (p: CanvasAgentLayerProps) => {
    seams.current = p;
    return null;
  },
}));

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
const intersects = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** A board with one text layer along its right edge (frame-local x 1000); a tall one would fill a phone's height. */
function scene(height = 120) {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const text = addText(doc, { frameId: frame, x: 1000, y: 40, width: 600, height, text: "Edge" }, LOCAL);
  return { doc, frame, text };
}

function renderHost(doc: ReturnType<typeof createCanvasDoc>, view: { width: number; height: number }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={view} initialViewport={{ x: 0, y: 0, zoom: 0.1 }} />
    </QueryClientProvider>,
  );
}

/** The text layer's screen box from the world transform and its box (frame-local in the DOM, so add the frame origin). */
function screenBox(doc: ReturnType<typeof createCanvasDoc>, frameId: string, id: string): Box {
  const f = getFrame(doc, frameId)!;
  const m = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(screen.getByTestId("canvas-world").style.transform)!;
  const [x, y, z] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const n = screen.getByTestId(`maker-node-${id}`);
  const px = (v: string) => parseFloat(v);
  const l = (f.left - f.width / 2 + px(n.style.left)) * z + x;
  const t = (f.top - f.height / 2 + px(n.style.top)) * z + y;
  return { left: l, top: t, right: l + px(n.style.width) * z, bottom: t + px(n.style.height) * z };
}

beforeEach(() => {
  localStorage.clear();
  seams.current = null;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], boards: [] }), { status: 200 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("W1: a frame layer focuses clear of its frame's Inspector", () => {
  it("1440: a Layers row pick on a text layer keeps it out of the docked Inspector slot", () => {
    localStorage.setItem("stash.canvas.sidebar", JSON.stringify({ open: true, tab: "layers", pinned: true }));
    const { doc, frame, text } = scene();
    const W = 1440;
    const H = 900;
    renderHost(doc, { width: W, height: H });
    fireEvent.click(screen.getByTestId(`canvas-layer-row-${text}`));
    const insp = screen.getByTestId("maker-inspector");
    const right = parseFloat(insp.style.right);
    const slot = { left: W - right - parseFloat(insp.style.width), right: W - right, top: 0, bottom: H };
    const box = screenBox(doc, frame, text);
    // On screen, right of the sidebar column, and clear of the Inspector.
    expect(box.left).toBeGreaterThanOrEqual(360);
    expect(box.right).toBeLessThanOrEqual(W);
    expect(intersects(box, slot)).toBe(false);
  });

  it("390: focusNodes on a text layer with the Inspector sheet open keeps it above the sheet", () => {
    const { doc, frame, text } = scene(900);
    const W = 390;
    const H = 844;
    renderHost(doc, { width: W, height: H });
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    fireEvent.click(screen.getByTestId("maker-inspector-open"));
    expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(true);
    act(() => seams.current!.focusNodes!([text]));
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    // The sheet: inset-x-2 bottom-2 max-h-[46dvh].
    const slot = { left: 8, right: W - 8, top: H - 8 - H * 0.46, bottom: H - 8 };
    expect(intersects(screenBox(doc, frame, text), slot)).toBe(false);
  });
});
