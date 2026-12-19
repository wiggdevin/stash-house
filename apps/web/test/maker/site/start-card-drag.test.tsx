import { createCanvasDoc, createFrame, getFrame, LOCAL } from "@stash/doc";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { makeQc, resetSiteUi } from "./ui-helpers";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({ CanvasAgentLayer: () => null }));
afterEach(() => { localStorage.clear(); resetSiteUi(); });

function selectedSite() {
  const doc = createCanvasDoc(), frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  render(<QueryClientProvider client={makeQc()}><CanvasHost canvasId="test-site" doc={doc} viewportSize={{ width: 1440, height: 900 }} initialViewport={{ x: 720, y: 450, zoom: 1 }} /></QueryClientProvider>);
  const host = screen.getByTestId("canvas-host");
  vi.spyOn(host, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900, x: 0, y: 0, toJSON: () => ({}) });
  fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frameId}`), { button: 0, pointerId: 1, clientX: 720, clientY: 450, pointerType: "mouse" });
  fireEvent.pointerUp(host, { pointerId: 1, clientX: 720, clientY: 450, pointerType: "mouse" });
  const drag = (target: Element) => {
    fireEvent.pointerDown(target, { button: 0, pointerId: 1, clientX: 720, clientY: 450, pointerType: "mouse" });
    fireEvent.pointerMove(host, { pointerId: 1, clientX: 840, clientY: 530, pointerType: "mouse" });
    fireEvent.pointerUp(host, { pointerId: 1, clientX: 840, clientY: 530, pointerType: "mouse" });
  };
  return { frameId, drag, frame: () => getFrame(doc, frameId)! };
}

it("drags selected empty frame from card body, while starter buttons and prompt stay usable without dragging", () => {
  const { frameId, drag, frame } = selectedSite();
  const starter = screen.getByTestId("site-start-starter-0"), field = screen.getByTestId(`site-start-field-${frameId}`) as HTMLTextAreaElement;
  drag(starter); fireEvent.click(starter); expect(field.value).toBe(starter.textContent);
  drag(field); fireEvent.change(field, { target: { value: "Test site" } }); expect(field.value).toBe("Test site");
  drag(screen.getByTestId(`site-start-send-${frameId}`).querySelector("svg")!);
  expect(frame()).toMatchObject({ left: 0, top: 0 });
  drag(screen.getByTestId(`site-start-card-${frameId}`));
  expect(frame()).toMatchObject({ left: 120, top: 80 });
});
