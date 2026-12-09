/**
 * 3z WARN 7: the open dock's scrim leaves the interactive chrome clear (the Inspector and pinned panels), so enabled
 * controls there never look disabled; the canvas keeps the depth cue. A panel pinned while the chat is open is framed
 * above the chat panel, not behind it.
 */
import { createCanvasDoc, getLivePanel, LOCAL, createFrame } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { CanvasHost } from "@/canvas/CanvasHost";
import { pinGeneratedPanel } from "@/genui/canvas/pin";
import { renderLayer } from "./layer";
import { json, mockFetch } from "./helpers";

const rect = (left: number, top: number, width: number, height: number) => () =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.querySelectorAll("[data-fake]").forEach((e) => e.remove());
});

describe("3z WARN 7: the scrim never dims the Inspector or a pinned panel", () => {
  it("cuts a hole for each, at their screen rects", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    for (const [testid, r] of [["maker-inspector", rect(1100, 12, 320, 700)], ["canvas-live-panel-p1", rect(200, 500, 360, 300)]] as const) {
      const el = document.createElement("div");
      el.dataset.testid = testid;
      el.dataset.fake = "";
      el.getBoundingClientRect = r;
      document.body.appendChild(el);
    }
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const scrim = await screen.findByTestId("agent-scrim");
    await waitFor(() => expect(scrim.querySelectorAll("rect[data-hole]")).toHaveLength(2));
    const holes = [...scrim.querySelectorAll("rect[data-hole]")].map((h) => ["x", "y", "width", "height"].map((a) => Number(h.getAttribute(a))));
    expect(holes).toEqual([
      [1100, 12, 320, 700],
      [200, 500, 360, 300],
    ]);
    // The gradient itself is the masked rect: no full-surface div paints over the chrome.
    expect(scrim.tagName.toLowerCase()).toBe("svg");
    expect(scrim.querySelector("rect[mask]")).toBeTruthy();
  });
});

describe("3z WARN 7: a pin frames the panel clear of the open chat panel", () => {
  it("the pinned panel's bottom sits above the chat panel's top", async () => {
    const panelEl = document.createElement("aside");
    panelEl.dataset.testid = "agent-dock";
    panelEl.dataset.fake = "";
    const inner = document.createElement("div");
    inner.dataset.testid = "agent-panel";
    inner.getBoundingClientRect = rect(460, 420, 520, 460);
    panelEl.appendChild(inner);
    document.body.appendChild(panelEl);
    const doc = createCanvasDoc();
    createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CanvasHost canvasId="t" doc={doc} viewportSize={{ width: 1440, height: 900 }} initialViewport={{ x: 720, y: 100, zoom: 1 }} />
      </QueryClientProvider>,
    );
    let r: ReturnType<typeof pinGeneratedPanel> | undefined;
    act(() => void (r = pinGeneratedPanel({ libraryId: "chat", version: 1, source: 'root = Palette("Tidewater", ["#0B3D4F", "#F2E8D5", "#C2563A"])' })));
    expect(r).toMatchObject({ ok: true });
    const p = getLivePanel(doc, (r as { id: string }).id)!;
    const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)/.exec(screen.getByTestId("canvas-world").style.transform)!;
    const [y, zoom] = [Number(m[2]), Number(m[3])];
    const bottomOnScreen = (p.top + p.height / 2) * zoom + y;
    expect(bottomOnScreen).toBeLessThanOrEqual(420);
  });
});
