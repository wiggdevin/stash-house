/**
 * W2-4a fix batch 1, W6: placement clears the left sidebar column. A remix lands right of its source while that is in
 * the free band, else at the nearest free point; the agent's send-time `visible` band starts right of the sidebar;
 * generation centres in the band left of a pinned dock or beside a floating dock panel.
 */
import type { AgentContext } from "@stash/schema";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BAND_MARGIN } from "@/agent-ui/dock/visibleBand";
import { __resetAgentStores } from "@/agent-ui/store";
import { estimateOf, json, mockFetch } from "../../agent/ui/helpers";
import { node, openMake, renderLayer } from "../../agent/ui/layer";

const reader: { current: (() => AgentContext) | null } = { current: null };
vi.mock("@/maker/site/start", async (orig) => ({
  ...(await orig<typeof import("@/maker/site/start")>()),
  registerCanvasChat: (_id: string, read: () => AgentContext) => {
    reader.current = read;
    return () => {};
  },
}));

const TRAY = 360;
/** jsdom's window. */
const W = 1024;
const H = 768;

beforeEach(() => {
  __resetAgentStores();
  reader.current = null;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function remixAt(viewport: { x: number; y: number; zoom: number }, left: number) {
  const f = mockFetch({ "POST /api/generate/estimate": () => json({ estimate: estimateOf({ sendsMedia: [] }) }) });
  renderLayer({ nodes: [node("img", { left, top: 0 })], selectedNodeIds: ["img"], viewport, trayWidth: TRAY });
  openMake();
  fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "at dusk" } });
  fireEvent.click(screen.getByTestId("remix-button"));
  await screen.findByTestId("estimate-confirm");
  return (f.find("POST", "/api/generate/estimate")[0]!.body as { canvas: { x: number; y: number } }).canvas;
}

async function generateAt() {
  const f = mockFetch({ "POST /api/generate/estimate": () => json({ estimate: estimateOf() }) });
  fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a chair" } });
  fireEvent.click(screen.getByTestId("prompt-generate"));
  await screen.findByTestId("estimate-confirm");
  return (f.find("POST", "/api/generate/estimate")[0]!.body as { canvas: { x: number; y: number } }).canvas;
}

describe("W6: remix placement uses the free band", () => {
  it("a source under the left sidebar: the target moves into the band right of it", async () => {
    // Zoom .2: the card (centre x 300, 200 wide) ends at world 400; +200 is world 600, screen 120, under the sidebar.
    const vp = { x: 0, y: 400, zoom: 0.2 };
    const at = await remixAt(vp, 300);
    const sx = at.x * vp.zoom + vp.x;
    expect(sx).toBeGreaterThanOrEqual(TRAY + BAND_MARGIN - 1);
    expect(sx).toBeLessThanOrEqual(W);
    expect(at.y).toBe(0);
  });

  it("right of the source stays where it already shows in the band", async () => {
    const at = await remixAt({ x: 640, y: 400, zoom: 1 }, 0);
    expect(at).toMatchObject({ x: 100 + 200, y: 0 });
  });
});

describe("W6: generation and the agent's visible band clear the sidebar", () => {
  it("the send-time visible band starts right of the sidebar column", () => {
    mockFetch({});
    const vp = { x: 10, y: 20, zoom: 0.5 };
    renderLayer({ viewport: vp, trayWidth: TRAY });
    const visible = reader.current!().visible!;
    expect(visible.x * vp.zoom + vp.x).toBe(TRAY + BAND_MARGIN);
    expect((visible.x + visible.width) * vp.zoom + vp.x).toBe(W - BAND_MARGIN);
  });

  it("pinned dock: generation centres between the sidebar and the pinned column", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    const vp = { x: 0, y: 0, zoom: 1 };
    renderLayer({ viewport: vp, trayWidth: TRAY });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-expand"));
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    const at = await generateAt();
    // 1024 less the 400 pin column: the band is 360..624.
    expect(at.x).toBe(Math.round(TRAY + (W - 400 - TRAY) / 2));
    const visible = reader.current!().visible!;
    expect(visible.x).toBe(TRAY + BAND_MARGIN);
    expect(visible.x + visible.width).toBe(W - 400 - BAND_MARGIN);
  });

  it("floating dock panel over the band's middle: generation and the visible band avoid it and the sidebar", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    const vp = { x: 0, y: 0, zoom: 1 };
    renderLayer({ viewport: vp, trayWidth: TRAY });
    openMake();
    const panel = await screen.findByTestId("agent-panel");
    // The floating panel sits over the middle bottom of the screen (the dock's thread view).
    const r = { left: 500, right: 900, top: 200, bottom: H - 20 };
    panel.getBoundingClientRect = () => ({ ...r, width: r.right - r.left, height: r.bottom - r.top, x: r.left, y: r.top, toJSON: () => ({}) }) as DOMRect;
    const at = await generateAt();
    // Not under the sidebar and not under the panel.
    expect(at.x).toBeGreaterThanOrEqual(TRAY);
    expect(at.x < r.left || at.x > r.right || at.y < r.top).toBe(true);
    const visible = await act(async () => reader.current!().visible!);
    const box = { left: visible.x, right: visible.x + visible.width, top: visible.y, bottom: visible.y + visible.height };
    expect(box.left).toBeGreaterThanOrEqual(TRAY);
    const overlaps = box.left < r.right && r.left < box.right && box.top < r.bottom && r.top < box.bottom;
    expect(overlaps).toBe(false);
  });
});
