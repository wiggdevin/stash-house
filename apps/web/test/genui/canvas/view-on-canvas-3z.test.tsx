import { sharedFixtureStore } from "../../fixture-store";
import { createCanvasDoc, createFrame, listLivePanels, LOCAL } from "@stash/doc";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { PinToCanvasButton } from "@/genui/canvas/PinToCanvasButton";
import { VIEW_ON_CANVAS_EVENT } from "@/genui/canvas/view-event";
import { json, mockFetch } from "../../agent/ui/helpers";
import { renderLayer } from "../../agent/ui/layer";
import { renderCanvasHost } from "../helpers";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); __resetAgentStores(); });
const PALETTE = 'root = Palette("Tidewater", ["#0B3D4F", "#F2E8D5", "#C2563A"])';

describe("View on canvas & Made board copy", () => {
  it("replaces pin button with View on canvas, selects panel and announces event", async () => {
    const doc = createCanvasDoc();
    createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    renderCanvasHost(doc, 0.5);
    render(<PinToCanvasButton panel={{ libraryId: "chat", version: 1, source: PALETTE }} />);
    act(() => (screen.getByTestId("genui-pin-to-canvas") as HTMLButtonElement).click());
    const [panel] = listLivePanels(doc);
    expect(panel).toBeTruthy(); expect(screen.queryByTestId("genui-pin-to-canvas")).toBeNull();
    expect(screen.getByTestId("genui-pinned").textContent).toBe("Pinned");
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

  it("closes chat sheet on phone and keeps desktop dock open; Made board copy matches", async () => {
    const setWidth = (w: number) => act(() => { Object.defineProperty(window, "innerWidth", { configurable: true, value: w }); window.dispatchEvent(new Event("resize")); });
    for (const [w, closes] of [[1440, false], [390, true]] as const) {
      mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
      setWidth(w); renderLayer();
      fireEvent.click(screen.getByTestId("agent-dock-toggle"));
      fireEvent.click(await screen.findByTestId("agent-expand"));
      await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("thread"));
      act(() => void window.dispatchEvent(new CustomEvent(VIEW_ON_CANVAS_EVENT, { detail: { id: "p" } })));
      if (closes) await waitFor(() => expect(screen.queryByTestId("agent-dock")).toBeNull());
      else expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("thread");
      cleanup(); __resetAgentStores();
    }
    setWidth(1024);
    const { madeBoard } = await import("@/library/server/catalog");
    expect(madeBoard(sharedFixtureStore()).description).toBe("Everything you made in Stash House, with its source references.");
  });
});
