/**
 * 3z BLOCK 3: a make panel's render or export bar draws in the Inspector footer, outside the body's bottom fade mask,
 * so its buttons and status line are never faded. Before the fix the bar was sticky inside the masked scroller.
 */
import { createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({ CanvasAgentLayer: () => null }));
beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }))));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open(view: { width: number; height: number }) {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, name: "Promo" }, LOCAL);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={view} initialViewport={{ x: view.width / 2, y: view.height / 2, zoom: 0.2 }} />
    </QueryClientProvider>,
  );
  fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
  if (view.width < 640) fireEvent.click(screen.getByTestId("maker-inspector-open"));
}

describe("3z BLOCK 3: the render bar sits outside the Inspector's faded scroller", () => {
  for (const view of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    it(`at ${view.width}: the motion render bar is in the footer, not in the masked body`, async () => {
      open(view);
      const bar = await waitFor(() => screen.getByTestId("motion-render"));
      expect(screen.getByTestId("maker-inspector-foot").contains(bar)).toBe(true);
      expect(screen.getByTestId("maker-inspector-body").contains(bar)).toBe(false);
      expect(bar.className).not.toContain("sticky");
    });
  }
});
