import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({ CanvasAgentLayer: () => null }));

afterEach(() => {
  cleanup();
  delete window.stash;
  vi.unstubAllGlobals();
});

function setup(height = 80) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  const doc = createCanvasDoc();
  const id = ops.placeItem(doc, { itemId: "card", itemKind: "image", x: 0, y: 0, width: 120, height, cache: { title: "Card" } }, LOCAL);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CanvasHost canvasId="fit" doc={doc} viewportSize={{ width: 1440, height: 900 }} />
      <div data-agent-dock-root>
        <aside data-testid="agent-dock" data-dock-view="thread"><div data-testid="agent-panel" /></aside>
      </div>
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => new DOMRect(0, 0, 1440, 900);
  return { host, doc, id, dock: screen.getByTestId("agent-dock"), panelEl: screen.getByTestId("agent-panel") };
}

const nextFrame = () => act(async () => { await new Promise(requestAnimationFrame); });

it("preserves a wheel pan after an uncovered thread settles and grows", async () => {
  const { host, dock, panelEl } = setup();
  panelEl.getBoundingClientRect = () => new DOMRect(1000, 500, 400, 308);
  fireEvent.resize(window);
  await nextFrame();
  fireEvent.transitionEnd(dock);
  await nextFrame();
  const canvas = window.stash!.canvas!;
  // The usable width starts after the 64px left rail. The wheel still moves exactly 480 by 200.
  expect(canvas.viewport()).toEqual({ x: 752, y: 450, zoom: 1 });
  fireEvent.wheel(host, { deltaX: -480, deltaY: -200 });
  const panned = canvas.viewport();
  expect(panned).toEqual({ x: 1232, y: 650, zoom: 1 });
  panelEl.getBoundingClientRect = () => new DOMRect(1000, 300, 400, 508);
  fireEvent.transitionEnd(dock);
  await nextFrame();
  expect(canvas.viewport()).toEqual(panned);
});

it("reveals a card covered at settle but ignores later growth without a user pan", async () => {
  const { dock, panelEl } = setup();
  panelEl.getBoundingClientRect = () => new DOMRect(492, 500, 520, 308);
  fireEvent.resize(window);
  await nextFrame();
  const canvas = window.stash!.canvas!;
  const start = canvas.viewport();
  fireEvent.transitionEnd(dock);
  await nextFrame();
  panelEl.getBoundingClientRect = () => new DOMRect(492, 200, 520, 608);
  fireEvent.transitionEnd(dock);
  await nextFrame();
  expect(canvas.viewport()).toEqual(start);
  dock.dataset.dockView = "focus";
  panelEl.getBoundingClientRect = () => new DOMRect(492, 680, 520, 128);
  fireEvent.transitionEnd(dock);
  await nextFrame();
  dock.dataset.dockView = "thread";
  panelEl.getBoundingClientRect = () => new DOMRect(492, 500, 520, 308);
  fireEvent.resize(window);
  await nextFrame();
  panelEl.getBoundingClientRect = () => new DOMRect(492, 200, 520, 608);
  fireEvent.transitionEnd(dock);
  await nextFrame();
  expect(canvas.viewport()).not.toEqual(start);
});

it("Fit keeps a tall card below the status pill with a floating thread", () => {
  const { panelEl } = setup(1000);
  panelEl.getBoundingClientRect = () => new DOMRect(492, 200, 520, 608);
  fireEvent.click(screen.getByTestId("canvas-tool-fit"));
  const { y, zoom } = window.stash!.canvas!.viewport();
  expect(y - 500 * zoom).toBeCloseTo(54);
});

it.each(["opening the thread", "Fit"])("%s leaves a covered card reachable for a drag", async (action) => {
  const { host, doc, id, panelEl } = setup();
  const panel = new DOMRect(492, 200, 520, 608);
  panelEl.getBoundingClientRect = () => panel;
  if (action === "Fit") fireEvent.click(screen.getByTestId("canvas-tool-fit"));
  else {
    // useChrome measures the portalled dock on the next animation frame.
    fireEvent.resize(window);
    await nextFrame();
  }
  const { x, y, zoom } = window.stash!.canvas!.viewport();
  // jsdom has no layout. Hit-test the world origin in the fitted viewport against the floating panel.
  const hitPanel = x >= panel.left && x <= panel.right && y >= panel.top && y <= panel.bottom;
  expect(hitPanel, `card centre (${x}, ${y}) covered by thread`).toBe(false);
  fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { pointerId: 1, button: 0, clientX: x, clientY: y });
  fireEvent.pointerMove(host, { pointerId: 1, clientX: x + 30, clientY: y });
  fireEvent.pointerUp(host, { pointerId: 1, clientX: x + 30, clientY: y });
  expect(ops.listItemNodes(doc)[0]!.left).toBeCloseTo(30 / zoom);
});
