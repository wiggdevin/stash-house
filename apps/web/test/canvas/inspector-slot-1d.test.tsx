/** Review BLOCK 3 and WARN 9 (docs/qa/design-companion/wave1-neon-review.md): one right slot for the Inspector. */
import { createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasAgentLayerProps } from "@/agent-ui/CanvasAgentLayer";
import { CanvasHost } from "@/canvas/CanvasHost";
import { DOCK_GAP, dockLayout, INSPECT_CHIP_WIDTH, INSPECTOR_MIN_H, inspectorYields } from "@/canvas/layout";

const seams: { current: CanvasAgentLayerProps | null } = { current: null };
vi.mock("@/agent-ui/CanvasAgentLayer", () => ({
  CanvasAgentLayer: (p: CanvasAgentLayerProps) => {
    seams.current = p;
    return null;
  },
}));

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
  seams.current = null;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function hostWithFrame(view = { width: 1440, height: 900 }) {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={view} initialViewport={{ x: view.width / 2, y: view.height / 2, zoom: 1 }} />
    </QueryClientProvider>,
  );
  fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
}

describe("BLOCK 3: the pinned dock and the Inspector share one right slot", () => {
  it("pinning hides the docked Inspector (its make-panel slot stays mounted); Inspect unpins and closes the dock", () => {
    hostWithFrame();
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    act(() => seams.current!.onPinnedChange!(true));
    expect(screen.queryByTestId("maker-inspector")).toBeNull();
    expect(screen.getByTestId("maker-panel-slot")).toBeTruthy();
    const chip = screen.getByTestId("maker-inspector-open");
    const before = seams.current!.closeRequest ?? 0;
    fireEvent.click(chip);
    expect(seams.current!.closeRequest).toBe(before + 1);
    // The dock reports the unpin (and close); the Inspector is back.
    act(() => {
      seams.current!.onPinnedChange!(false);
      seams.current!.onOpenChange!(false);
    });
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    // Pinning again swaps back.
    act(() => seams.current!.onPinnedChange!(true));
    expect(screen.queryByTestId("maker-inspector")).toBeNull();
  });
  it("keeps the status pill left of the Inspect chip, so the chip is never covered", async () => {
    hostWithFrame();
    act(() => seams.current!.onPinnedChange!(true));
    const chipRight = parseFloat(screen.getByTestId("maker-inspector-open").style.right);
    // The status column slides there on the chrome clock.
    await waitFor(() => expect(parseFloat((screen.getByTestId("canvas-status").parentElement as HTMLElement).style.right)).toBeGreaterThanOrEqual(chipRight + INSPECT_CHIP_WIDTH + DOCK_GAP), { timeout: 2000 });
  });
});

describe("WARN 9: the Inspector yields instead of squashing", () => {
  const size = { width: 1100, height: 800 };
  const docked = (chromeTop: number) => dockLayout(size, { docked: true, panel: false, chatWidth: 0, chrome: { left: 290, right: 810, top: chromeTop } });
  it("yields when less than INSPECTOR_MIN_H is left above the bottom chrome, and only on wide screens", () => {
    const tall = docked(800 - 64);
    const squashed = docked(200);
    expect(size.height - squashed.bottom - DOCK_GAP).toBeLessThan(INSPECTOR_MIN_H);
    expect(inspectorYields(size, tall, { narrow: false, pinned: false, inspectWins: false })).toBe(false);
    expect(inspectorYields(size, squashed, { narrow: false, pinned: false, inspectWins: false })).toBe(true);
    expect(inspectorYields(size, squashed, { narrow: true, pinned: false, inspectWins: false })).toBe(false);
    // The Inspect chip wins until the dock opens or pins again.
    expect(inspectorYields(size, squashed, { narrow: false, pinned: false, inspectWins: true })).toBe(false);
    expect(inspectorYields(size, tall, { narrow: false, pinned: true, inspectWins: false })).toBe(true);
  });
  it("opening the dock again after Inspect lets the rule apply again", () => {
    hostWithFrame();
    act(() => seams.current!.onPinnedChange!(true));
    fireEvent.click(screen.getByTestId("maker-inspector-open"));
    act(() => seams.current!.onPinnedChange!(false));
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    act(() => {
      seams.current!.onOpenChange!(true);
      seams.current!.onPinnedChange!(true);
    });
    expect(screen.queryByTestId("maker-inspector")).toBeNull();
  });
});
