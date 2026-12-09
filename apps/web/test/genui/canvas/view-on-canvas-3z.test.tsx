import { sharedFixtureStore } from "../../fixture-store";
/**
 * 3z NIT 17 and WARN 7 (phones): after a pin the chat shows a check and "View on canvas", not a second, disabled pin
 * button. View on canvas selects the pinned panel and pans to it; on a phone it also closes the chat sheet in front of
 * it. 3z NIT 18: the Made board names everything made, not four kinds.
 */
import { createCanvasDoc, createFrame, listLivePanels, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { VIEW_ON_CANVAS_EVENT } from "@/genui/canvas/view-event";
import { PinToCanvasButton } from "@/genui/canvas/PinToCanvasButton";
import { __resetAgentStores } from "@/agent-ui/store";
import { renderLayer } from "../../agent/ui/layer";
import { json, mockFetch } from "../../agent/ui/helpers";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __resetAgentStores();
});

const PALETTE = 'root = Palette("Tidewater", ["#0B3D4F", "#F2E8D5", "#C2563A"])';

describe("3z NIT 17: View on canvas after a pin", () => {
  it("replaces the pin button with a check and View on canvas, which selects the panel and announces it", async () => {
    const doc = createCanvasDoc();
    createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CanvasHost canvasId="t" doc={doc} viewportSize={{ width: 1200, height: 800 }} initialViewport={{ x: 600, y: 400, zoom: 0.5 }} />
      </QueryClientProvider>,
    );
    render(<PinToCanvasButton panel={{ libraryId: "chat", version: 1, source: PALETTE }} />);
    act(() => (screen.getByTestId("genui-pin-to-canvas") as HTMLButtonElement).click());
    const [panel] = listLivePanels(doc);
    expect(panel).toBeTruthy();
    expect(screen.queryByTestId("genui-pin-to-canvas")).toBeNull();
    expect(screen.getByTestId("genui-pinned").textContent).toBe("Pinned");
    // Select something else, then View on canvas selects the panel again.
    fireEvent.pointerDown(screen.getByTestId("canvas-host"), { button: 0, clientX: 5, clientY: 5, pointerId: 2 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 2 });
    await waitFor(() => expect(screen.getByTestId(`canvas-live-panel-${panel!.id}`).dataset.selected).not.toBe("true"));
    const heard = vi.fn();
    window.addEventListener(VIEW_ON_CANVAS_EVENT, heard);
    fireEvent.click(screen.getByTestId("genui-view-on-canvas"));
    window.removeEventListener(VIEW_ON_CANVAS_EVENT, heard);
    await waitFor(() => expect(screen.getByTestId(`canvas-live-panel-${panel!.id}`).dataset.selected).toBe("true"));
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("on a phone, View on canvas closes the chat sheet; on a desktop the dock stays open", async () => {
    const setWidth = (w: number) =>
      act(() => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: w });
        window.dispatchEvent(new Event("resize"));
      });
    for (const [w, closes] of [[1440, false], [390, true]] as const) {
      mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
      setWidth(w);
      renderLayer();
      fireEvent.click(screen.getByTestId("agent-dock-toggle"));
      fireEvent.click(await screen.findByTestId("agent-expand"));
      await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("thread"));
      act(() => void window.dispatchEvent(new CustomEvent(VIEW_ON_CANVAS_EVENT, { detail: { id: "p" } })));
      if (closes) await waitFor(() => expect(screen.queryByTestId("agent-dock")).toBeNull());
      else expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("thread");
      cleanup();
      __resetAgentStores();
    }
    setWidth(1024);
  });
});

describe("3z NIT 18: Made board copy", () => {
  it("names everything made, with its source references", async () => {
    const { madeBoard } = await import("@/library/server/catalog");
    expect(madeBoard(sharedFixtureStore()).description).toBe("Everything you made in Stash House, with its source references.");
  });
});
