/**
 * W2-4a fix batch 2: the real CanvasHost with the real agent layer and dock (every route a fetch mock, no chat turn).
 * jsdom has no layout, so the geometry the chrome measure reads is given here, and it follows the dock's own state: the
 * pinned dock is a PIN-wide column at the right edge while it shows, and nothing while a host sheet hides it.
 */
import { getFrame, type createCanvasDoc } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { CanvasHost } from "@/canvas/CanvasHost";

export const PIN = 400;
export const H = 800;
const view = { width: 1440 };
const real = HTMLElement.prototype.getBoundingClientRect;
const rect = (left: number, top: number, right: number, bottom: number) =>
  ({ left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

/** Install the geometry: the host is the window; the dock is a column while pinned and shown, else measured as before. */
export function installGeometry() {
  // Reduced motion: the toolbar moves at once, so a settled read is its target, not a frame of its spring.
  window.matchMedia = ((q: string) => ({ matches: q.includes("reduce"), media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.dataset.testid === "canvas-host") return rect(0, 0, view.width, H);
    if (this.dataset.testid === "agent-dock" && this.hasAttribute("data-pinned"))
      return this.style.visibility === "hidden" ? rect(0, 0, 0, 0) : rect(view.width - PIN, 0, view.width, H);
    return real.call(this);
  };
}
export function removeGeometry() {
  HTMLElement.prototype.getBoundingClientRect = real;
}

export function setWindow(width: number, height = H) {
  view.width = width;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

export function renderHost(width: number, doc: ReturnType<typeof createCanvasDoc>, generation = false) {
  setWindow(width);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (w: number): ReactNode => (
    <QueryClientProvider client={client}>
      <AgentCapabilityProvider capabilities={{ agent: true, generation, authorityKey: null }}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: w, height: H }} initialViewport={{ x: w / 2, y: 400, zoom: 1 }} />
      </AgentCapabilityProvider>
    </QueryClientProvider>
  );
  const utils = render(tree(width));
  const resize = async (w: number) => {
    setWindow(w);
    utils.rerender(tree(w));
    await settle();
  };
  return { ...utils, resize };
}

/** One measure cycle: a resize event, then the frames the chrome measure and the dock's reactions take. */
export async function settle() {
  await act(async () => {
    window.dispatchEvent(new Event("resize"));
    await new Promise((r) => setTimeout(r, 40));
  });
}

export const dock = () => document.querySelector<HTMLElement>("aside[data-dock-view]")!;
export const sidebar = () => screen.queryByTestId("canvas-sidebar");
export const toolbar = () => screen.getByTestId("canvas-toolbar");

export async function pinDock() {
  fireEvent.click(screen.getByTestId("agent-dock-toggle"));
  await waitFor(() => expect(dock().dataset.testid).toBe("agent-dock"));
  // An empty canvas with no thread opens the compact dock: expand it to the panel that holds the pin.
  await waitFor(() => expect(within(dock()).queryByTestId("agent-pin") ?? within(dock()).queryByTestId("agent-expand")).toBeTruthy());
  if (!within(dock()).queryByTestId("agent-pin")) fireEvent.click(within(dock()).getByTestId("agent-expand"));
  fireEvent.click(await within(dock()).findByTestId("agent-pin"));
  await waitFor(() => expect(dock().hasAttribute("data-pinned")).toBe(true));
  await settle();
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
/** A frame layer's screen box from the world transform (frame-local in the DOM, so the frame origin is added). */
export function layerBox(doc: ReturnType<typeof createCanvasDoc>, frameId: string, id: string): Box {
  const f = getFrame(doc, frameId)!;
  const m = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(screen.getByTestId("canvas-world").style.transform)!;
  const [x, y, z] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const n = screen.getByTestId(`maker-node-${id}`);
  const px = (v: string) => parseFloat(v);
  const l = (f.left - f.width / 2 + px(n.style.left)) * z + x;
  const t = (f.top - f.height / 2 + px(n.style.top)) * z + y;
  return { left: l, top: t, right: l + px(n.style.width) * z, bottom: t + px(n.style.height) * z };
}
