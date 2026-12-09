/**
 * 3z WARN 6: storyboard, app and motion frames open make-first at 390 and 1440: the make panel comes before the frame
 * fields, the frame geometry waits behind a collapsed "Frame settings", and Save to Made comes after the make's own
 * editing controls. Ad frames keep the frame fields open.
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

const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

function open(makeType: "storyboard" | "app-screen" | "motion" | "ad", view: { width: number; height: number }) {
  const doc = createCanvasDoc();
  const preset = { storyboard: "sb-wide", "app-screen": "app-iphone", motion: "motion-wide", ad: "ad-square" }[makeType];
  const frame = createFrame(doc, { makeType, presetId: preset, x: 0, y: 0, name: "F" }, LOCAL);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={view} initialViewport={{ x: view.width / 2, y: view.height / 2, zoom: 0.2 }} />
    </QueryClientProvider>,
  );
  fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
  if (view.width < 640) fireEvent.click(screen.getByTestId("maker-inspector-open"));
}

describe("3z WARN 6: make-first inspector", () => {
  for (const view of [{ width: 390, height: 844 }, { width: 1440, height: 900 }])
    for (const [makeType, panel] of [["storyboard", "maker-panel-storyboard"], ["app-screen", "maker-panel-app-screen"], ["motion", "motion-transport"]] as const)
      it(`${makeType} at ${view.width}: the make panel first, frame settings collapsed, Save to Made after the editing controls`, async () => {
        open(makeType, view);
        const edit = await waitFor(() => screen.getByTestId(panel));
        const settings = screen.getByTestId("maker-frame-settings");
        expect(before(edit, settings)).toBe(true);
        expect(screen.queryByLabelText("Name")).toBeNull();
        const toggle = screen.getByTestId("maker-frame-settings-toggle");
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(before(edit, screen.getByTestId("make-save"))).toBe(true);
        fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-expanded")).toBe("true");
        expect(screen.getByTestId("maker-inspector-frame")).toBeTruthy();
      });

  it("an ad frame keeps its frame fields open", async () => {
    open("ad", { width: 1440, height: 900 });
    await waitFor(() => expect(screen.getByTestId("maker-inspector-frame")).toBeTruthy());
    expect(screen.queryByTestId("maker-frame-settings")).toBeNull();
  });
});
