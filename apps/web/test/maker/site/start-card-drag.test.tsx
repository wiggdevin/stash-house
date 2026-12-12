import { createCanvasDoc, createFrame, getFrame, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({ CanvasAgentLayer: () => null }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function selectedSite() {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <CanvasHost canvasId="test-site" doc={doc} viewportSize={{ width: 1440, height: 900 }} initialViewport={{ x: 720, y: 450, zoom: 1 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  vi.spyOn(host, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900, x: 0, y: 0, toJSON: () => ({}) });
  const frameEl = screen.getByTestId(`maker-frame-${frameId}`);

  // Click to select the site frame -> StartCard mounts centered inside the frame
  fireEvent.pointerDown(frameEl, { button: 0, pointerId: 1, clientX: 720, clientY: 450, pointerType: "mouse" });
  fireEvent.pointerUp(host, { pointerId: 1, clientX: 720, clientY: 450, pointerType: "mouse" });
  function drag(target: Element) {
    fireEvent.pointerDown(target, { button: 0, pointerId: 1, clientX: 720, clientY: 450, pointerType: "mouse" });
    fireEvent.pointerMove(host, { pointerId: 1, clientX: 840, clientY: 530, pointerType: "mouse" });
    fireEvent.pointerUp(host, { pointerId: 1, clientX: 840, clientY: 530, pointerType: "mouse" });
  }
  return { frameId, drag, frame: () => getFrame(doc, frameId)! };
}

it("drags the selected empty site frame from the start card body", () => {
  const { frameId, drag, frame } = selectedSite();
  drag(screen.getByTestId(`site-start-card-${frameId}`));
  expect(frame().left).toBe(120);
  expect(frame().top).toBe(80);
});

it("keeps starter buttons and the prompt usable without dragging the frame", () => {
  const { frameId, drag, frame } = selectedSite();
  const starter = screen.getByTestId("site-start-starter-0");
  const field = screen.getByTestId(`site-start-field-${frameId}`) as HTMLTextAreaElement;
  drag(starter);
  fireEvent.click(starter);
  expect(field.value).toBe(starter.textContent);
  drag(field);
  fireEvent.change(field, { target: { value: "Test site" } });
  expect(field.value).toBe("Test site");
  drag(screen.getByTestId(`site-start-send-${frameId}`).querySelector("svg")!);
  expect(frame()).toMatchObject({ left: 0, top: 0 });
});
